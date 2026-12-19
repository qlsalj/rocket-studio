import {
  compileNodeFilter,
  compileShadowrocketFilterRegex,
  isRe2Compatible,
  matchNodesByFilter,
} from '../compile/filters';
import { defaultExitResolver, sameExitRef } from './defaultExit';
import { hasInvalidNameChars } from '../compile/names';
import { ruleValueKey } from './ruleInput';
import { BUILTIN_POLICY_SET, compileShadowrocketRegex } from '../shadowrocket-spec';
import type {
  CachedNode,
  Chain,
  CompileTarget,
  ExitRef,
  ModelIssue,
  ModelRef,
  NodeRef,
  Policy,
  Project,
  RouteMatch,
  RuleType,
} from './types';

const MIHOMO_ONLY_RULES = new Set<RuleType>(['GEOSITE', 'PROCESS-NAME', 'DOMAIN-REGEX']);
const SHADOWROCKET_ONLY_RULES = new Set<RuleType>(['USER-AGENT', 'URL-REGEX']);

function canonicalMatchKey(m: RouteMatch): string {
  switch (m.kind) {
    case 'ruleset':
      return `ruleset:${m.ruleSetId}`;
    case 'rule':
      return `rule:${m.type.toUpperCase()}:${ruleValueKey(m.type, m.value)}`;
    case 'preset':
      return `preset:${m.preset}`;
    case 'raw':
      return `raw:${m.target}:${m.line.trim()}`;
  }
}

function isAlwaysMatchingRouteMatch(m: RouteMatch): boolean {
  if (m.kind === 'raw') {
    const upper = m.line.trim().toUpperCase();
    return upper.startsWith('FINAL,') || upper.startsWith('MATCH,');
  }
  return false;
}

function sameNodeRef(a: NodeRef, b: NodeRef): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'sub' && b.kind === 'sub') {
    return a.subscriptionId === b.subscriptionId && a.nodeName === b.nodeName;
  }
  if (a.kind === 'manual' && b.kind === 'manual') {
    return a.manualNodeId === b.manualNodeId;
  }
  return false;
}

/**
 * Validate the intent model and return all ModelIssues per docs/DESIGN.md Section 10.
 * Diagnostic codes:
 * NAME_DUPLICATE, NAME_COLLIDES_NODE, NAME_INVALID_CHARS, FILTER_EMPTY, FILTER_FEW,
 * REGEX_INVALID, REGEX_NOT_RE2, REGEX_HAS_COMMA, CHAIN_LANDING_MISSING, CHAIN_CYCLE,
 * REF_DANGLING, RULESET_NO_TARGET_URL, RULE_TARGET_ONLY,
 * ROUTE_UNREACHABLE, SUB_NO_SECRET, POLICY_EMPTY, UNUSED_POLICY, UNUSED_CHAIN.
 */
export function validateProject(
  project: Project,
  secrets?: Record<string, string>,
): ModelIssue[] {
  const issues: ModelIssue[] = [];

  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const manualById = new Map(project.manualNodes.map((m) => [m.id, m]));
  const policyById = new Map(project.policies.map((p) => [p.id, p]));
  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const ruleSetById = new Map(project.settings.ruleSets.map((r) => [r.id, r]));

  // Collect all cached & manual node names (uppercased) for NAME_COLLIDES_NODE
  const allNodeNamesUpper = new Set<string>();
  for (const sub of project.subscriptions) {
    for (const n of sub.cache?.nodes ?? []) {
      allNodeNamesUpper.add(n.name.trim().toUpperCase());
    }
  }
  for (const m of project.manualNodes) {
    allNodeNamesUpper.add(m.name.trim().toUpperCase());
  }

  // ---------- 1. Names: NAME_INVALID_CHARS, NAME_DUPLICATE, NAME_COLLIDES_NODE ----------
  const seenNames = new Map<string, { label: string; ref: ModelRef }>();

  const checkGlobalName = (
    name: string,
    ref: ModelRef,
    kindLabel: string,
    checkNodeCollision: boolean,
  ) => {
    const trimmed = name.trim();
    if (!trimmed) {
      issues.push({
        severity: 'error',
        code: 'NAME_INVALID_CHARS',
        message: `${kindLabel}名称不能为空`,
        ref,
      });
      return;
    }

    if (hasInvalidNameChars(name)) {
      issues.push({
        severity: 'error',
        code: 'NAME_INVALID_CHARS',
        message: `${kindLabel}「${name}」名称包含非法字符（, = [ ] 换行或控制字符）`,
        ref,
      });
    }

    const norm = trimmed.toUpperCase();

    if (BUILTIN_POLICY_SET.has(norm)) {
      issues.push({
        severity: 'error',
        code: 'NAME_DUPLICATE',
        message: `${kindLabel}「${name}」与内置策略名冲突`,
        ref,
      });
    } else if (seenNames.has(norm)) {
      const prev = seenNames.get(norm)!;
      issues.push({
        severity: 'error',
        code: 'NAME_DUPLICATE',
        message: `${kindLabel}「${name}」与${prev.label}重名`,
        ref,
      });
    } else {
      seenNames.set(norm, { label: `${kindLabel}「${name}」`, ref });
    }

    if (checkNodeCollision && allNodeNamesUpper.has(norm)) {
      issues.push({
        severity: 'error',
        code: 'NAME_COLLIDES_NODE',
        message: `${kindLabel}「${name}」与节点重名，请修改名称，避免选错出口`,
        ref,
      });
    }
  };

  for (const sub of project.subscriptions) {
    checkGlobalName(sub.name, { kind: 'subscription', id: sub.id }, '订阅', false);
  }
  for (const pol of project.policies) {
    checkGlobalName(pol.name, { kind: 'policy', id: pol.id }, '策略组', true);
  }
  for (const chain of project.chains) {
    checkGlobalName(chain.name, { kind: 'chain', id: chain.id }, '链路', true);
  }
  for (const manual of project.manualNodes) {
    if (!manual.name.trim()) {
      issues.push({
        severity: 'error',
        code: 'NAME_INVALID_CHARS',
        message: '手动节点名称不能为空',
        ref: { kind: 'manualNode', id: manual.id },
      });
    } else if (hasInvalidNameChars(manual.name)) {
      issues.push({
        severity: 'error',
        code: 'NAME_INVALID_CHARS',
        message: `手动节点「${manual.name}」名称包含非法字符（, = [ ] 换行或控制字符）`,
        ref: { kind: 'manualNode', id: manual.id },
      });
    }
  }

  // ---------- 2. Secrets: SUB_NO_SECRET ----------
  for (const sub of project.subscriptions) {
    const missing =
      secrets !== undefined
        ? !sub.urlSecretRef || !secrets[sub.urlSecretRef]?.trim()
        : !sub.urlSecretRef?.trim();
    if (missing) {
      // Shadowrocket resolves Home subscriptions by name. Keep the existing
      // Mihomo severity for imported placeholders and link-backed providers.
      issues.push({
        severity: sub.shadowrocketMode === 'app' ? 'warning' : 'error',
        code: 'SUB_NO_SECRET',
        message: `导出 Mihomo 配置时，请在「${sub.name}」的属性中填写订阅链接。`,
        ref: { kind: 'subscription', id: sub.id },
        target: 'mihomo',
      });
    }
  }
  for (const manual of project.manualNodes) {
    const missing =
      secrets !== undefined
        ? !manual.uriSecretRef || !secrets[manual.uriSecretRef]?.trim()
        : !manual.uriSecretRef?.trim();
    if (missing) {
      issues.push({
        severity: 'error',
        code: 'SUB_NO_SECRET',
        message: `手动节点「${manual.name}」缺少节点链接（URI），请重新添加`,
        ref: { kind: 'manualNode', id: manual.id },
      });
    }
  }

  // Helper to check NodeRef & ExitRef for REF_DANGLING
  const checkNodeRefDangling = (nodeRef: NodeRef, ownerRef: ModelRef, context: string) => {
    if (nodeRef.kind === 'sub') {
      if (!subById.has(nodeRef.subscriptionId)) {
        issues.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `${context}引用了不存在的订阅（${nodeRef.subscriptionId}）`,
          ref: ownerRef,
        });
      }
    } else if (!manualById.has(nodeRef.manualNodeId)) {
      issues.push({
        severity: 'error',
        code: 'REF_DANGLING',
        message: `${context}引用了不存在的手动节点（${nodeRef.manualNodeId}）`,
        ref: ownerRef,
      });
    }
  };

  const checkExitRefDangling = (
    exitRef: ExitRef,
    ownerRef: ModelRef,
    context: string,
    isFinal = false,
  ) => {
    const finalFix = isFinal
      ? {
          label: '将默认出口改为直连',
          action: 'SET_FINAL_DIRECT' as const,
          targetId: project.id,
        }
      : undefined;

    if (exitRef.kind === 'policy') {
      if (!policyById.has(exitRef.policyId)) {
        issues.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `${context}引用了不存在的策略组（${exitRef.policyId}）`,
          ref: ownerRef,
          ...(finalFix ? { fix: finalFix } : {}),
        });
      }
    } else if (exitRef.kind === 'chain') {
      if (!chainById.has(exitRef.chainId)) {
        issues.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `${context}引用了不存在的链路（${exitRef.chainId}）`,
          ref: ownerRef,
          ...(finalFix ? { fix: finalFix } : {}),
        });
      }
    } else if (exitRef.kind === 'node') {
      if (exitRef.node.kind === 'sub' && !subById.has(exitRef.node.subscriptionId)) {
        issues.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `${context}引用了不存在的订阅（${exitRef.node.subscriptionId}）`,
          ref: ownerRef,
          ...(finalFix ? { fix: finalFix } : {}),
        });
      } else if (exitRef.node.kind === 'manual' && !manualById.has(exitRef.node.manualNodeId)) {
        issues.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `${context}引用了不存在的手动节点（${exitRef.node.manualNodeId}）`,
          ref: ownerRef,
          ...(finalFix ? { fix: finalFix } : {}),
        });
      }
    }
  };

  // ---------- 3. Policies: POLICY_EMPTY, REF_DANGLING, REGEX_*, FILTER_* ----------
  for (const policy of project.policies) {
    const ref: ModelRef = { kind: 'policy', id: policy.id };

    if (policy.members.length === 0) {
      issues.push({
        severity: 'error',
        code: 'POLICY_EMPTY',
        message: `策略组「${policy.name}」没有成员，请添加节点、链路或其他策略组`,
        ref,
        fix: {
          label: '删除空策略组',
          action: 'REMOVE_POLICY',
          targetId: policy.id,
        },
      });
      continue;
    }

    let hasFilterMember = false;
    let totalCandidates = 0;
    let anyFilterCacheNonEmpty = false;
    let anyFilterRegexInvalid = false;

    for (const member of policy.members) {
      if (member.kind === 'policy') {
        if (!policyById.has(member.policyId)) {
          issues.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的策略组（${member.policyId}）`,
            ref,
          });
        } else {
          totalCandidates += 1;
        }
      } else if (member.kind === 'chain') {
        if (!chainById.has(member.chainId)) {
          issues.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的链路（${member.chainId}）`,
            ref,
          });
        } else {
          totalCandidates += 1;
        }
      } else if (member.kind === 'node') {
        const validNode =
          member.node.kind === 'sub'
            ? subById.has(member.node.subscriptionId)
            : manualById.has(member.node.manualNodeId);
        checkNodeRefDangling(member.node, ref, `策略组「${policy.name}」`);
        if (validNode) {
          totalCandidates += 1;
        }
      } else if (member.kind === 'builtin') {
        totalCandidates += 1;
      } else if (member.kind === 'filter') {
        hasFilterMember = true;
        const { filter } = member;

        // Check referenced subscriptions
        const cachedNodes: CachedNode[] = [];
        for (const subId of filter.subscriptionIds) {
          const sub = subById.get(subId);
          if (!sub) {
            issues.push({
              severity: 'error',
              code: 'REF_DANGLING',
              message: `策略组「${policy.name}」的筛选引用了不存在的订阅（${subId}）`,
              ref,
            });
          } else if (sub.cache?.nodes) {
            cachedNodes.push(...sub.cache.nodes);
          }
        }

        const compiled = compileNodeFilter(filter);

        // REGEX_INVALID
        let regexValid = true;
        if (filter.includeRegex !== undefined && filter.includeRegex.trim() !== '') {
          try {
            compileShadowrocketRegex(filter.includeRegex.trim());
          } catch {
            regexValid = false;
            anyFilterRegexInvalid = true;
            issues.push({
              severity: 'error',
              code: 'REGEX_INVALID',
              message: `策略组「${policy.name}」的包含正则语法无效`,
              ref,
            });
          }
        }
        if (filter.excludeRegex !== undefined && filter.excludeRegex.trim() !== '') {
          try {
            compileShadowrocketRegex(filter.excludeRegex.trim());
          } catch {
            regexValid = false;
            anyFilterRegexInvalid = true;
            issues.push({
              severity: 'error',
              code: 'REGEX_INVALID',
              message: `策略组「${policy.name}」的排除正则语法无效`,
              ref,
            });
          }
        }

        // REGEX_NOT_RE2 (target: mihomo)
        const re2Invalid =
          !isRe2Compatible(compiled.include) ||
          (compiled.exclude !== undefined && !isRe2Compatible(compiled.exclude));
        if (re2Invalid) {
          issues.push({
            severity: 'error',
            code: 'REGEX_NOT_RE2',
            message: `策略组「${policy.name}」的筛选表达式不兼容 Mihomo（RE2）。请改用关键词，或移除前瞻、后顾等不支持的语法。`,
            ref,
            target: 'mihomo',
          });
        }

        // REGEX_HAS_COMMA (target: shadowrocket)
        const srRegex = compileShadowrocketFilterRegex(compiled.include, compiled.exclude);
        if (
          compiled.include.includes(',') ||
          (compiled.exclude !== undefined && compiled.exclude.includes(',')) ||
          srRegex.includes(',')
        ) {
          issues.push({
            severity: 'error',
            code: 'REGEX_HAS_COMMA',
            message: `策略组「${policy.name}」的筛选表达式含英文逗号，请移除后再导出小火箭配置。`,
            ref,
            target: 'shadowrocket',
          });
        }

        // FILTER_EMPTY
        if (regexValid) {
          if (cachedNodes.length === 0) {
            issues.push({
              severity: 'warning',
              code: 'FILTER_EMPTY',
              message: `策略组「${policy.name}」还没有可供筛选的节点列表，请先刷新订阅。`,
              ref,
            });
          } else {
            anyFilterCacheNonEmpty = true;
            const matched = matchNodesByFilter(cachedNodes, filter);
            totalCandidates += matched.length;
            if (matched.length === 0) {
              issues.push({
                severity: 'error',
                code: 'FILTER_EMPTY',
                message: `策略组「${policy.name}」没有匹配的节点，请放宽筛选条件或检查订阅。`,
                ref,
              });
            }
          }
        }
      }
    }

    // FILTER_FEW: fallback or url-test matching only 1 node
    if (
      hasFilterMember &&
      anyFilterCacheNonEmpty &&
      !anyFilterRegexInvalid &&
      (policy.type === 'fallback' || policy.type === 'url-test') &&
      totalCandidates === 1
    ) {
      issues.push({
        severity: 'warning',
        code: 'FILTER_FEW',
        message: `策略组「${policy.name}」只有 1 个匹配节点。请再添加节点，才能比较延迟或切换到备用节点。`,
        ref,
      });
    }
  }

  // ---------- 4. Chains: REF_DANGLING, CHAIN_LANDING_MISSING ----------
  for (const chain of project.chains) {
    const ref: ModelRef = { kind: 'chain', id: chain.id };
    checkNodeRefDangling(chain.landing, ref, `链路「${chain.name}」落地`);
    checkExitRefDangling(chain.via, ref, `链路「${chain.name}」前置`);

    if (chain.landing.kind === 'sub') {
      const landingSub = chain.landing;
      const sub = subById.get(landingSub.subscriptionId);
      if (sub) {
        const hasNode = sub.cache?.nodes.some((n) => n.name === landingSub.nodeName) ?? false;
        if (!hasNode) {
          issues.push({
            severity: 'warning',
            code: 'CHAIN_LANDING_MISSING',
            message: `链路「${chain.name}」的落地节点「${landingSub.nodeName}」未出现在「${sub.name}」的节点列表中。请刷新订阅或重新选择节点。`,
            ref,
          });
        }
      }
    }
  }

  // ---------- 5. Cycles: CHAIN_CYCLE (chains & policy graphs) ----------
  const checkChainCycle = (chain: Chain) => {
    const visitedPolicies = new Set<string>();
    const visitedChains = new Set<string>([chain.id]);

    const visitNodeRef = (nodeRef: NodeRef): boolean => {
      return sameNodeRef(nodeRef, chain.landing);
    };

    const visitPolicy = (policy: Policy): boolean => {
      if (visitedPolicies.has(policy.id)) return false;
      visitedPolicies.add(policy.id);

      for (const m of policy.members) {
        if (m.kind === 'chain') {
          if (m.chainId === chain.id) return true;
          if (!visitedChains.has(m.chainId)) {
            visitedChains.add(m.chainId);
            const nextChain = chainById.get(m.chainId);
            if (nextChain) {
              if (visitNodeRef(nextChain.landing)) return true;
              if (visitExit(nextChain.via)) return true;
            }
          }
        } else if (m.kind === 'policy') {
          const nextPol = policyById.get(m.policyId);
          if (nextPol && visitPolicy(nextPol)) return true;
        } else if (m.kind === 'node') {
          if (visitNodeRef(m.node)) return true;
        } else if (m.kind === 'builtin' && m.name === 'PROXY') {
          if (
            chain.landing.kind === 'sub' &&
            subById.get(chain.landing.subscriptionId)?.kind === 'airport'
          ) {
            return true;
          }
        } else if (m.kind === 'filter') {
          if (chain.landing.kind === 'sub') {
            const landingSub = chain.landing;
            if (m.filter.subscriptionIds.includes(landingSub.subscriptionId)) {
              const sub = subById.get(landingSub.subscriptionId);
              const candidateNodes: CachedNode[] = sub?.cache?.nodes?.length
                ? sub.cache.nodes
                : [{ name: landingSub.nodeName, type: 'unknown' }];
              const matched = matchNodesByFilter(candidateNodes, m.filter);
              if (matched.some((n) => n.name === landingSub.nodeName)) {
                return true;
              }
            }
          }
        }
      }
      return false;
    };

    const visitExit = (exitRef: ExitRef): boolean => {
      if (exitRef.kind === 'chain') {
        if (exitRef.chainId === chain.id) return true;
        if (visitedChains.has(exitRef.chainId)) return false;
        visitedChains.add(exitRef.chainId);
        const nextChain = chainById.get(exitRef.chainId);
        if (!nextChain) return false;
        if (visitNodeRef(nextChain.landing)) return true;
        return visitExit(nextChain.via);
      }
      if (exitRef.kind === 'policy') {
        const pol = policyById.get(exitRef.policyId);
        return pol ? visitPolicy(pol) : false;
      }
      if (exitRef.kind === 'node') {
        return visitNodeRef(exitRef.node);
      }
      if (exitRef.kind === 'builtin' && exitRef.name === 'PROXY') {
        return (
          chain.landing.kind === 'sub' &&
          subById.get(chain.landing.subscriptionId)?.kind === 'airport'
        );
      }
      return false;
    };

    if (visitExit(chain.via)) {
      issues.push({
        severity: 'error',
        code: 'CHAIN_CYCLE',
        message: `链路「${chain.name}」的中转路径会绕回自身或落地节点，形成循环。请换一个前置节点或策略组。`,
        ref: { kind: 'chain', id: chain.id },
      });
    }
  };

  for (const chain of project.chains) {
    checkChainCycle(chain);
  }

  // Policy-to-policy cycle detection
  const policyColor = new Map<string, 'visiting' | 'done'>();
  const reportedPolicyCycles = new Set<string>();

  const dfsPolicyCycle = (policyId: string, stack: string[]) => {
    policyColor.set(policyId, 'visiting');
    stack.push(policyId);
    const pol = policyById.get(policyId);
    if (pol) {
      for (const m of pol.members) {
        if (m.kind === 'policy' && policyById.has(m.policyId)) {
          const state = policyColor.get(m.policyId);
          if (state === 'visiting') {
            const cycleStart = stack.indexOf(m.policyId);
            const cycleMembers = cycleStart >= 0 ? stack.slice(cycleStart) : [policyId];
            for (const cid of cycleMembers) {
              if (!reportedPolicyCycles.has(cid)) {
                reportedPolicyCycles.add(cid);
                const cPol = policyById.get(cid)!;
                issues.push({
                  severity: 'error',
                  code: 'CHAIN_CYCLE',
                  message: `策略组「${cPol.name}」存在循环引用。请移除会绕回本组的成员。`,
                  ref: { kind: 'policy', id: cid },
                });
              }
            }
          } else if (!state) {
            dfsPolicyCycle(m.policyId, stack);
          }
        }
      }
    }
    stack.pop();
    policyColor.set(policyId, 'done');
  };

  for (const pol of project.policies) {
    if (!policyColor.has(pol.id)) {
      dfsPolicyCycle(pol.id, []);
    }
  }

  // ---------- 6. RuleSets: RULESET_NO_TARGET_URL ----------
  for (const rs of project.settings.ruleSets) {
    const ref: ModelRef = { kind: 'ruleset', id: rs.id };
    if (!rs.shadowrocketUrl?.trim()) {
      issues.push({
        severity: 'error',
        code: 'RULESET_NO_TARGET_URL',
        message: `规则集「${rs.name}」缺少小火箭（Shadowrocket）规则集 URL`,
        ref,
        target: 'shadowrocket',
      });
    }
    if (!rs.mihomo?.url?.trim()) {
      issues.push({
        severity: 'info',
        code: 'RULESET_NO_TARGET_URL',
        message: `规则集「${rs.name}」没有 Mihomo 专用链接。导出时将使用小火箭的 .list 文件，部分规则可能不兼容。`,
        ref,
        target: 'mihomo',
      });
    }
  }

  // ---------- 7. Routes: REF_DANGLING, RULE_TARGET_ONLY, ROUTE_UNREACHABLE ----------
  const routeById = new Map(project.routes.map((r) => [r.id, r]));
  const defaultExit = defaultExitResolver(project);
  const seenMatchKeys = new Map<string, ExitRef>();
  const seenAlwaysMatch: Partial<Record<CompileTarget, Project['routes'][number]>> = {};

  const routeAppliesToTarget = (route: Project['routes'][number], target: CompileTarget): boolean => {
    if (route.matches.length === 0) return true;
    return route.matches.some((m) => {
      if (m.kind === 'raw') return m.target === target;
      if (m.kind === 'rule') {
        return target === 'shadowrocket'
          ? !MIHOMO_ONLY_RULES.has(m.type)
          : !SHADOWROCKET_ONLY_RULES.has(m.type);
      }
      return true;
    });
  };

  for (const route of project.routes) {
    const ref: ModelRef = { kind: 'route', id: route.id };
    checkExitRefDangling(route.target, ref, `分流「${route.name}」`);

    if (route.exceptionOf && !routeById.has(route.exceptionOf)) {
      issues.push({
        severity: 'error',
        code: 'REF_DANGLING',
        message: `例外分流「${route.name}」找不到原分流，请将它转为独立分流。`,
        ref,
      });
    }

    for (const m of route.matches) {
      if (m.kind === 'ruleset' && !ruleSetById.has(m.ruleSetId)) {
        issues.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `分流「${route.name}」引用了不存在的规则集（${m.ruleSetId}）`,
          ref,
        });
      }

      if (!route.enabled) continue;

      if (m.kind === 'rule') {
        if (MIHOMO_ONLY_RULES.has(m.type)) {
          issues.push({
            severity: 'info',
            code: 'RULE_TARGET_ONLY',
            message: `分流「${route.name}」中的 ${m.type} 规则仅在 Mihomo 生效，小火箭将跳过`,
            ref,
            target: 'shadowrocket',
          });
        } else if (SHADOWROCKET_ONLY_RULES.has(m.type)) {
          issues.push({
            severity: 'info',
            code: 'RULE_TARGET_ONLY',
            message: `分流「${route.name}」中的 ${m.type} 规则仅在小火箭生效，Mihomo 将跳过`,
            ref,
            target: 'mihomo',
          });
        }
      } else if (m.kind === 'raw') {
        issues.push({
          severity: 'info',
          code: 'RULE_TARGET_ONLY',
          message: `分流「${route.name}」包含原始规则，仅在 ${m.target === 'mihomo' ? 'Mihomo' : '小火箭'} 生效`,
          ref,
          target: m.target === 'mihomo' ? 'shadowrocket' : 'mihomo',
        });
      }
    }

    if (!route.enabled) continue;

    const intended = defaultExit(route.target);
    const blockedBy = (target: CompileTarget) => {
      const earlier = seenAlwaysMatch[target];
      return earlier && routeAppliesToTarget(route, target) && !sameExitRef(defaultExit(earlier.target), intended);
    };
    const blockedOnSr = blockedBy('shadowrocket');
    const blockedOnMh = blockedBy('mihomo');

    if (blockedOnSr && blockedOnMh && seenAlwaysMatch.shadowrocket === seenAlwaysMatch.mihomo) {
      issues.push({
        severity: 'warning',
        code: 'ROUTE_UNREACHABLE',
        message: `分流「${route.name}」位于必定命中的分流「${seenAlwaysMatch.shadowrocket?.name}」之后，永远不会生效`,
        ref,
      });
    } else if (blockedOnSr || blockedOnMh) {
      if (blockedOnSr) {
        issues.push({
          severity: 'warning',
          code: 'ROUTE_UNREACHABLE',
          message: `分流「${route.name}」位于必定命中的分流「${seenAlwaysMatch.shadowrocket?.name}」之后，在小火箭中永远不会生效`,
          ref,
          target: 'shadowrocket',
        });
      }
      if (blockedOnMh) {
        issues.push({
          severity: 'warning',
          code: 'ROUTE_UNREACHABLE',
          message: `分流「${route.name}」位于必定命中的分流「${seenAlwaysMatch.mihomo?.name}」之后，在 Mihomo 中永远不会生效`,
          ref,
          target: 'mihomo',
        });
      }
    } else if (route.matches.length > 0) {
      const keys = route.matches.map(canonicalMatchKey);
      if (keys.every(k => seenMatchKeys.has(k)) && keys.some(k => !sameExitRef(seenMatchKeys.get(k)!, intended))) {
        issues.push({
          severity: 'warning',
          code: 'ROUTE_UNREACHABLE',
          message: `分流「${route.name}」的规则都会先匹配上方分流。要让它生效，请将它上移。`,
          ref,
        });
      }
      for (const k of keys) if (!seenMatchKeys.has(k)) seenMatchKeys.set(k, intended);
    }

    for (const m of route.matches) {
      if (m.kind === 'raw' && isAlwaysMatchingRouteMatch(m) && !seenAlwaysMatch[m.target]) {
        seenAlwaysMatch[m.target] = route;
      }
    }
  }

  // ---------- 8. Final: REF_DANGLING ----------
  checkExitRefDangling(project.final, { kind: 'project', id: project.id }, 'Final 默认出口', true);

  // ---------- 9. Half-done: UNUSED_POLICY, UNUSED_CHAIN ----------
  // Not wrong, but usually a change stopped halfway (a group made for something, a chain built for a
  // VPS node, that nothing uses yet). Only what nothing points at at all is reported, so the 前置 of
  // an unused chain is not reported too.
  const used = new Set<string>();
  const markRef = (ref: ExitRef) => {
    if (ref.kind === 'policy') used.add(`policy:${ref.policyId}`);
    else if (ref.kind === 'chain') used.add(`chain:${ref.chainId}`);
  };
  for (const r of project.routes) markRef(r.target);
  markRef(project.final);
  for (const pol of project.policies) {
    for (const m of pol.members) {
      if (m.kind === 'policy' && m.policyId !== pol.id) used.add(`policy:${m.policyId}`);
      else if (m.kind === 'chain') used.add(`chain:${m.chainId}`);
    }
  }
  for (const ch of project.chains) markRef(ch.via);
  for (const pol of project.policies) {
    if (used.has(`policy:${pol.id}`) || pol.autoForRouteId) continue;
    issues.push({
      severity: 'warning',
      code: 'UNUSED_POLICY',
      message: `策略组「${pol.name}」暂未使用。可将分流拖到这个组，或将它加入其他策略组。`,
      ref: { kind: 'policy', id: pol.id },
    });
  }
  for (const ch of project.chains) {
    if (used.has(`chain:${ch.id}`)) continue;
    issues.push({
      severity: 'warning',
      code: 'UNUSED_CHAIN',
      message: `链路「${ch.name}」暂未使用。可将它加入策略组，或把分流拖到这条链路。`,
      ref: { kind: 'chain', id: ch.id },
    });
  }

  return issues;
}
