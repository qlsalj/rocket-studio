// What the rule tester shows, as pure functions: the compiled rule stack with each line traced back to
// the route it came from, and how an exit resolves. Used by the 测试器 panel and by the agent tools.

import { POLICY_TYPE_LABEL } from '../model/policyLabels';
import { matchNodesByFilter } from '../compile/filters';
import { resolveExitRefName, resolveNodeRefName } from '../compile/names';
import { CN_ACL4SSR_URL, LAN_CIDRS } from '../compile/presets';
import { compileShadowrocket } from '../compile/shadowrocket';
import type { CompileTarget, ExitRef, Project, Route, RuleSetEntry } from '../model/types';
import { parseShadowrocketConf } from '../parser';
import type { MatchTraceResult, NodePoolItem } from '../types';
import { isMrsUrl, parseRuleSet } from './ruleset-parse';

/** Downloaded rule-set texts keyed by URL (or rule-set id), as the app caches them. */
export type TextCache = Record<string, { text?: string; error?: string } | undefined>;

export interface CompiledRuleMeta {
  routeId?: string;
  routeName: string;
  isFinal?: boolean;
  ruleSetId?: string;
  ruleSetName?: string;
  missingDownload?: { url: string; name: string; route: string };
}

const MIHOMO_ONLY_RULE_TYPES = new Set(['GEOSITE', 'PROCESS-NAME', 'DOMAIN-REGEX']);
/** Rule types the Mihomo compiler skips (mirrors shared/compile/mihomo.ts). */
const SHADOWROCKET_ONLY_RULE_TYPES = new Set(['USER-AGENT', 'URL-REGEX']);
/** Raw Mihomo lines the local matcher can evaluate exactly as written. */
const MIHOMO_RAW_LOCAL_TYPES =
  /^(?:DOMAIN|DOMAIN-SUFFIX|DOMAIN-KEYWORD|DOMAIN-WILDCARD|DOMAIN-REGEX|IP-CIDR|IP-CIDR6|GEOIP|DST-PORT|AND|OR|NOT|MATCH),/i;

/**
 * The project as the Mihomo compiler sees it, rewritten so the Shadowrocket compiler
 * produces the same rule stack: Shadowrocket-only rules and raw lines drop out, DOMAIN-REGEX
 * and evaluable raw Mihomo lines stay in, `preset: 'cn'` expands to GEOSITE,CN + GEOIP,CN,
 * and every rule set uses its Mihomo URL when configured.
 * The tester runs on that stack, so its answer follows the selected target.
 */
function projectAsMihomoSees(project: Project): {
  project: Project;
  regexTokens: Map<string, string>;
} {
  const regexTokens = new Map<string, string>();
  let regexSeq = 0;

  const rewritten: Project = {
    ...project,
    settings: {
      ...project.settings,
      ruleSets: project.settings.ruleSets.map((rs) =>
        rs.mihomo?.url?.trim() ? { ...rs, shadowrocketUrl: rs.mihomo.url } : rs,
      ),
    },
    routes: project.routes.map((route) => {
      const exitName = resolveExitRefName(project, route.target);
      return {
        ...route,
        matches: route.matches.flatMap((m): Route['matches'] => {
          if (m.kind === 'preset' && m.preset === 'cn') {
            return [
              { kind: 'rule', type: 'GEOSITE', value: 'CN' },
              { kind: 'rule', type: 'GEOIP', value: 'CN', noResolve: true },
            ];
          }
          if (m.kind === 'rule') {
            const typeUpper = m.type.toUpperCase();
            if (SHADOWROCKET_ONLY_RULE_TYPES.has(typeUpper)) return [];
            if (typeUpper === 'DOMAIN-REGEX' && exitName) {
              const token = `__DOMAIN_REGEX_${regexSeq++}__`;
              regexTokens.set(token, m.value);
              return [{ kind: 'raw', target: 'shadowrocket', line: `DOMAIN-REGEX,${token},${exitName}` }];
            }
            return [m];
          }
          if (m.kind === 'raw') {
            if (m.target === 'shadowrocket') return [];
            if (MIHOMO_RAW_LOCAL_TYPES.test(m.line.trim())) return [{ ...m, target: 'shadowrocket' }];
          }
          return [m];
        }),
      };
    }),
  };

  return { project: rewritten, regexTokens };
}

function applyPinUrl(url: string, pinRef?: string): string {
  const trimmed = url.trim();
  const ref = pinRef?.trim();
  if (!ref) return trimmed;
  const rawMatch = trimmed.match(
    /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)(?:refs\/heads\/)?[^/]+(\/.+)$/,
  );
  if (rawMatch) return `${rawMatch[1]}${ref}${rawMatch[2]}`;
  const jsdMatch = trimmed.match(
    /^(https:\/\/(?:cdn|fastly)\.jsdelivr\.net\/gh\/[^/]+\/[^/@]+)@[^/]+(\/.+)$/,
  );
  if (jsdMatch) return `${jsdMatch[1]}@${ref}${jsdMatch[2]}`;
  return trimmed;
}

// Presets are part of the effective rule stack, without adding rows to the saved project.
export function projectRuleSets(project: Project, target: CompileTarget): RuleSetEntry[] {
  const entries = project.settings.ruleSets;
  if (target !== 'shadowrocket' ||
      !project.routes.some(r => r.enabled && r.matches.some(m => m.kind === 'preset' && m.preset === 'cn')) ||
      entries.some(r => r.shadowrocketUrl?.trim() === CN_ACL4SSR_URL)) return entries;
  return [...entries, { id: 'preset:cn', name: 'ChinaDomain', shadowrocketUrl: CN_ACL4SSR_URL }];
}

export function ruleSetDownloadUrl(rs: RuleSetEntry, target: CompileTarget): string | undefined {
  const raw = target === 'mihomo' ? rs.mihomo?.url?.trim() || rs.shadowrocketUrl?.trim() : rs.shadowrocketUrl?.trim();
  if (!raw || (target === 'mihomo' && rs.mihomo?.format === 'mrs') || isMrsUrl(raw)) return undefined;
  return raw;
}

export function lookupCacheText(
  rs: RuleSetEntry,
  target: CompileTarget,
  cache: TextCache,
): string | undefined {
  const usesMihomoUrl = target === 'mihomo' && Boolean(rs.mihomo?.url?.trim());
  const targetUrl = usesMihomoUrl ? rs.mihomo!.url : rs.shadowrocketUrl;
  const candidates = [
    rs.id,
    targetUrl ? applyPinUrl(targetUrl, rs.pin?.ref) : undefined,
    targetUrl,
    usesMihomoUrl ? rs.pin?.originalMihomoUrl : rs.pin?.originalShadowrocketUrl,
  ];
  for (const key of candidates) {
    if (!key) continue;
    const hit = cache[key];
    if (hit && !hit.error && hit.text !== undefined) {
      return hit.text;
    }
  }
  return undefined;
}

export function buildExitPathDescription(
  project: Project,
  ref: ExitRef,
  visited = new Set<string>(),
): {
  summary: string;
  segments: { label: string; kind: 'builtin' | 'chain' | 'policy' | 'node' | 'detail'; refId?: string }[];
} {
  if (ref.kind === 'builtin') {
    return {
      summary: ref.name,
      segments: [{ label: ref.name, kind: 'builtin' }],
    };
  }

  if (ref.kind === 'node') {
    const name = resolveNodeRefName(project, ref.node) ?? '未知节点';
    return {
      summary: name,
      segments: [{ label: name, kind: 'node' }],
    };
  }

  if (ref.kind === 'chain') {
    const chain = project.chains.find((c) => c.id === ref.chainId);
    if (!chain) {
      return { summary: '未知链路', segments: [{ label: '未知链路', kind: 'detail' }] };
    }
    const landingName = resolveNodeRefName(project, chain.landing) ?? '未知落地';
    const viaKey = `chain:${chain.id}`;
    if (visited.has(viaKey)) {
      return {
        summary: `链路「${chain.name}」（路径出现循环）`,
        segments: [{ label: `链路「${chain.name}」（路径出现循环）`, kind: 'chain', refId: chain.id }],
      };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(viaKey);
    const viaDesc = buildExitPathDescription(project, chain.via, nextVisited);
    return {
      summary: `链路「${chain.name}」 · 前置 ${viaDesc.summary} → 落地 ${landingName}`,
      segments: [
        { label: `链路「${chain.name}」`, kind: 'chain', refId: chain.id },
        { label: `前置 ${viaDesc.summary}`, kind: 'detail' },
        { label: `落地 ${landingName}`, kind: 'node' },
      ],
    };
  }

  // Policy
  const policy = project.policies.find((p) => p.id === ref.policyId);
  if (!policy) {
    return { summary: '未知策略组', segments: [{ label: '未知策略组', kind: 'detail' }] };
  }
  const polKey = `policy:${policy.id}`;
  if (visited.has(polKey)) {
    return {
      summary: `${policy.name}（路径出现循环）`,
      segments: [{ label: policy.name, kind: 'policy', refId: policy.id }],
    };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(polKey);

  // Count candidate nodes from filter members and explicit members
  let candidateNodes = 0;
  let hasFilter = false;
  const memberLabels: string[] = [];

  for (const m of policy.members) {
    if (m.kind === 'filter') {
      hasFilter = true;
      const pool = project.subscriptions
        .filter((s) => m.filter.subscriptionIds.includes(s.id))
        .flatMap((s) => s.cache?.nodes ?? []);
      candidateNodes += matchNodesByFilter(pool, m.filter).length;
    } else if (m.kind === 'chain') {
      const c = project.chains.find((x) => x.id === m.chainId);
      if (c) memberLabels.push(c.name);
      candidateNodes += 1;
    } else if (m.kind === 'policy') {
      const subP = project.policies.find((x) => x.id === m.policyId);
      if (subP) memberLabels.push(subP.name);
      candidateNodes += 1;
    } else if (m.kind === 'node') {
      const nName = resolveNodeRefName(project, m.node);
      if (nName) memberLabels.push(nName);
      candidateNodes += 1;
    } else {
      memberLabels.push(m.name);
      candidateNodes += 1;
    }
  }

  const candidateText = hasFilter
    ? `候选 ${candidateNodes} 个节点`
    : memberLabels.length > 0
      ? `${memberLabels.slice(0, 3).join(' / ')}${memberLabels.length > 3 ? '…' : ''}`
      : '无成员';

  const summary = `${policy.name}（${candidateText}）`;
  const segments: {
    label: string;
    kind: 'builtin' | 'chain' | 'policy' | 'node' | 'detail';
    refId?: string;
  }[] = [{ label: `${policy.name}（${POLICY_TYPE_LABEL[policy.type]}）`, kind: 'policy', refId: policy.id }];

  // If policy points directly to chains/policies as primary member, show primary chain detail
  const firstMember = policy.members[0];
  if (!hasFilter && firstMember?.kind === 'chain') {
    const child = buildExitPathDescription(
      project,
      { kind: 'chain', chainId: firstMember.chainId },
      nextVisited,
    );
    segments.push({ label: `首选项：${child.summary}`, kind: 'detail' });
  } else {
    segments.push({ label: candidateText, kind: 'detail' });
  }

  return { summary, segments };
}

export function buildTesterContext(
  project: Project,
  secrets: Record<string, string>,
  previewTarget: CompileTarget,
  ruleSetCache: TextCache,
) {
  let regexTokens: Map<string, string> | undefined;
  if (previewTarget === 'mihomo') {
    const mihomoView = projectAsMihomoSees(project);
    project = mihomoView.project;
    regexTokens = mihomoView.regexTokens;
  }
  // Matching needs stable rule indices even in a read-only MCP session without credentials.
  const placeholders = Object.fromEntries(project.subscriptions.map(s =>
    [s.urlSecretRef, 'https://redacted.invalid/' + encodeURIComponent(s.id)]));
  const compiled = compileShadowrocket(project, { ...secrets, ...placeholders });
  const parsedConfig = parseShadowrocketConf(compiled.conf, project.name);
  if (regexTokens && regexTokens.size > 0) {
    for (const rule of parsedConfig.rules) {
      if (rule.type.toUpperCase() === 'DOMAIN-REGEX') {
        const real = regexTokens.get(rule.value);
        if (real !== undefined) rule.value = real;
      }
    }
  }

  // Populate nodePool from cached subscription nodes & manual nodes so estimatePolicyExit works
  const nodePool: NodePoolItem[] = [];
  for (const sub of project.subscriptions) {
    for (const n of sub.cache?.nodes ?? []) {
      nodePool.push({
        id: `sub:${sub.id}:${n.name}`,
        name: n.name,
        protocol: n.type,
        server: n.server,
        port: n.port,
        region: n.region,
        source: 'subscription',
        subscriptionGroup: sub.name,
      });
    }
  }
  for (const m of project.manualNodes) {
    nodePool.push({
      id: `manual:${m.id}`,
      name: m.name,
      protocol: m.meta.type,
      server: m.meta.server,
      port: m.meta.port,
      region: m.meta.region,
      source: 'manual',
    });
  }
  parsedConfig.nodePool = nodePool;

  // Build ruleSetLineCache and line-number lookup per ruleset
  const lineCache: Record<string, string[]> = {};
  const ruleSetLineLookup = new Map<
    string,
    { ruleSetId: string; name: string; lineByRaw: Map<string, number> }
  >();

  const entries = projectRuleSets(project, previewTarget);
  for (const rs of entries) {
    const targetUrl =
      previewTarget === 'mihomo' ? rs.mihomo?.url ?? rs.shadowrocketUrl : rs.shadowrocketUrl;
    if ((previewTarget === 'mihomo' && rs.mihomo?.format === 'mrs') || isMrsUrl(targetUrl)) {
      continue;
    }
    const text = lookupCacheText(rs, previewTarget, ruleSetCache);
    if (text === undefined) continue;
    const parsed = parseRuleSet(text, {
      format: previewTarget === 'mihomo' && rs.mihomo ? rs.mihomo.format : 'auto',
      behavior: previewTarget === 'mihomo' && rs.mihomo ? rs.mihomo.behavior : undefined,
      target: previewTarget,
      url: targetUrl,
    });
    if (parsed.opaque) continue;

    const normalizedLines: string[] = [];
    const lineByRaw = new Map<string, number>();

    for (const entry of parsed.entries) {
      if (!entry.supported) continue;
      const normalizedLine = `${entry.type},${entry.value}${entry.options.length > 0 ? `,${entry.options.join(',')}` : ''}`;
      normalizedLines.push(normalizedLine);
      if (!lineByRaw.has(normalizedLine)) {
        lineByRaw.set(normalizedLine, entry.lineNumber);
      }
      if (!lineByRaw.has(entry.raw.trim())) {
        lineByRaw.set(entry.raw.trim(), entry.lineNumber);
      }
    }

    const urls = new Set<string>();
    if (rs.shadowrocketUrl) {
      urls.add(rs.shadowrocketUrl.trim());
      urls.add(applyPinUrl(rs.shadowrocketUrl, rs.pin?.ref));
    }
    if (rs.mihomo?.url) {
      urls.add(rs.mihomo.url.trim());
      urls.add(applyPinUrl(rs.mihomo.url, rs.pin?.ref));
    }

    for (const u of urls) {
      if (!u) continue;
      lineCache[u] = normalizedLines;
      ruleSetLineLookup.set(u, { ruleSetId: rs.id, name: rs.name, lineByRaw });
    }
  }

  // Build parallel metadata matching compileShadowrocket rule emission order
  const ruleSetById = new Map(entries.map((r) => [r.id, r]));
  const ruleMetas: CompiledRuleMeta[] = [];
  const mihomoExtraUncertain: { routeIndex: number; route: Route; summary: string; reason: string }[] = [];

  for (let rIdx = 0; rIdx < project.routes.length; rIdx += 1) {
    const route = project.routes[rIdx];
    if (!route.enabled) continue;
    const exitName = resolveExitRefName(project, route.target);
    if (!exitName) continue;

    for (const m of route.matches) {
      if (m.kind === 'preset') {
        if (m.preset === 'lan') {
          for (let i = 0; i < LAN_CIDRS.length; i += 1) {
            ruleMetas.push({ routeId: route.id, routeName: route.name });
          }
        } else {
          // Shadowrocket cn preset: RULE-SET ChinaDomain.list + GEOIP,CN
          const cn = entries.find(r => r.shadowrocketUrl?.trim() === CN_ACL4SSR_URL);
          ruleMetas.push({ routeId: route.id, routeName: route.name, ruleSetId: cn?.id, ruleSetName: cn?.name });
          ruleMetas.push({ routeId: route.id, routeName: route.name });
        }
      } else if (m.kind === 'ruleset') {
        const rs = ruleSetById.get(m.ruleSetId);
        if (rs && rs.shadowrocketUrl?.trim()) {
          ruleMetas.push({
            routeId: route.id,
            routeName: route.name,
            ruleSetId: rs.id,
            ruleSetName: rs.name,
          });
        }
      } else if (m.kind === 'rule') {
        const typeUpper = m.type.toUpperCase();
        if (MIHOMO_ONLY_RULE_TYPES.has(typeUpper)) {
          if (previewTarget === 'mihomo' && (typeUpper === 'GEOSITE' || typeUpper === 'PROCESS-NAME')) {
            mihomoExtraUncertain.push({
              routeIndex: ruleMetas.length + 1,
              route,
              summary: `${typeUpper},${m.value},${exitName}`,
              reason:
                typeUpper === 'GEOSITE'
                  ? '本地测试无法查询 Mihomo 的域名库，无法判断此规则是否匹配。'
                  : '需要知道发起连接的应用才能判断此规则是否匹配。',
            });
          }
        } else {
          ruleMetas.push({ routeId: route.id, routeName: route.name });
        }
      } else if (m.kind === 'raw') {
        const trimmedLine = m.line.trim();
        if (m.target === 'shadowrocket') {
          if (
            trimmedLine &&
            !trimmedLine.startsWith('#') &&
            !trimmedLine.startsWith(';') &&
            !trimmedLine.startsWith('//')
          ) {
            ruleMetas.push({ routeId: route.id, routeName: route.name });
          }
        } else if (previewTarget === 'mihomo' && trimmedLine) {
          // Evaluable raw lines were turned into stack lines above; the rest can't be judged here.
          mihomoExtraUncertain.push({
            routeIndex: ruleMetas.length + 1,
            route,
            summary: trimmedLine,
            reason: /^(?:GEOSITE|PROCESS-NAME),/i.test(trimmedLine)
              ? 'Mihomo 原始 GEOSITE / PROCESS-NAME 规则无法在本地判定'
              : 'Mihomo 原始规则无法在本地判定',
          });
        }
      }
    }
  }

  // FINAL rule
  ruleMetas.push({ routeName: '默认出口（FINAL）', isFinal: true });

  const enabled = parsedConfig.rules.filter(r => r.enabled);
  for (const [i, meta] of ruleMetas.entries()) {
    const rule = enabled[i];
    if (!rule || !['RULE-SET', 'DOMAIN-SET'].includes(rule.type.toUpperCase()) || lineCache[rule.value.trim()]) continue;
    const entry = meta.ruleSetId ? ruleSetById.get(meta.ruleSetId) : undefined;
    const url = entry ? ruleSetDownloadUrl(entry, previewTarget)
      : rule.value.trim() === CN_ACL4SSR_URL ? CN_ACL4SSR_URL : undefined;
    if (url) meta.missingDownload = { url, name: meta.ruleSetName ?? '中国大陆域名', route: meta.routeName };
  }

  return {
    parsedConfig,
    lineCache,
    ruleSetLineLookup,
    ruleMetas,
    mihomoExtraUncertain,
  };
}

export type TesterContext = ReturnType<typeof buildTesterContext>;

// Only replace a tentative FINAL, and only when the matcher actually encountered
// an undecidable direct rule. A domain skipped by no-resolve is not uncertain.
export function possibleCnDirect(ctx: TesterContext, hit?: MatchTraceResult | null) {
  if (!hit?.matchedRuleIndex || !ctx.ruleMetas[hit.matchedRuleIndex - 1]?.isFinal ||
      !hit.uncertainRules?.length) return;
  const rules = ctx.parsedConfig.rules.filter(r => r.enabled);
  for (const note of hit.uncertainRules) {
    const rule = rules[note.index - 1];
    if (rule?.type.toUpperCase() === 'GEOIP' && rule.value.toUpperCase() === 'CN' &&
        rule.policy.toUpperCase() === 'DIRECT') {
      return { label: '可能直连（GEOIP CN）', route: ctx.ruleMetas[note.index - 1]?.routeName };
    }
  }
}

/** Only unresolved rules above the first match can change its outcome. */
export function missingForTest(metas: CompiledRuleMeta[], notes?: { index: number }[]) {
  const files = new Map<string, NonNullable<CompiledRuleMeta['missingDownload']>>();
  for (const note of notes ?? []) {
    const missing = metas[note.index - 1]?.missingDownload;
    if (missing && !files.has(missing.url)) files.set(missing.url, missing);
  }
  return [...files.values()];
}
