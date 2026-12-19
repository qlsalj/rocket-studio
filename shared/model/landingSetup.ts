import { matchNodesByFilter } from '../compile/filters';
import {
  DEFAULT_INFO_EXCLUDE_KEYWORDS,
  inferRegionFromNodeName,
  isInfoNodeName,
} from '../shadowrocket-spec';
import { generateUuid } from './defaults';
import {
  addChain,
  addPolicy,
  addRoute,
  setFinalExit,
  setRouteExits,
  updatePolicy,
  upsertRuleSetEntry,
} from './ops';
import { validateProject } from './validate';
import type {
  ExitRef,
  NodeFilter,
  PolicyMember,
  NodeRef,
  PolicyType,
  Project,
  RouteMatch,
  RuleSetEntry,
} from './types';

export interface RegionFilterPreset {
  code: string;
  label: string;
  keywords: readonly string[];
}

export const LANDING_FRONT_REGIONS: readonly RegionFilterPreset[] = [
  { code: 'HK', label: '香港', keywords: ['香港', 'HK', 'Hong Kong', '🇭🇰'] },
  { code: 'TW', label: '台湾', keywords: ['台湾', '台灣', 'TW', 'Taiwan', '🇹🇼'] },
  { code: 'JP', label: '日本', keywords: ['日本', 'JP', 'Japan', 'Tokyo', 'Osaka', '🇯🇵'] },
  { code: 'SG', label: '新加坡', keywords: ['新加坡', '狮城', 'SG', 'Singapore', '🇸🇬'] },
  { code: 'US', label: '美国', keywords: ['美国', '美國', 'US', 'United States', '🇺🇸'] },
  { code: 'KR', label: '韩国', keywords: ['韩国', '韓國', 'KR', 'Korea', '🇰🇷'] },
  { code: 'UK', label: '英国', keywords: ['英国', '英國', 'UK', 'United Kingdom', '🇬🇧'] },
  { code: 'DE', label: '德国', keywords: ['德国', '德國', 'DE', 'Germany', '🇩🇪'] },
  { code: 'CA', label: '加拿大', keywords: ['加拿大', 'CA', 'Canada', '🇨🇦'] },
  { code: 'AU', label: '澳大利亚', keywords: ['澳大利亚', '澳洲', 'AU', 'Australia', '🇦🇺'] },
] as const;

const REGION_BY_CODE = new Map(LANDING_FRONT_REGIONS.map((r) => [r.code, r]));

/** An explicit relay in the name wins over the flag of the final exit. */
export function suggestedRelay(name: string): string | undefined {
  const words = name.replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '');
  const explicit = LANDING_FRONT_REGIONS.filter((r) =>
    r.keywords.some((kw) =>
      new RegExp('(?:^|[^a-z])' + kw + '\\s*(?:中转|中轉|前置|转发|轉發|relay)', 'i').test(words),
    ),
  );
  if (explicit.length) return explicit.length === 1 ? explicit[0].code : undefined;
  if (/中转|中轉|前置|relay/i.test(words)) return undefined;
  const region = inferRegionFromNodeName(words);
  const fallback = region === 'OTHER' ? inferRegionFromNodeName(name) : region;
  return REGION_BY_CODE.has(fallback) ? fallback : undefined;
}

export function buildFrontFilterForRegions(
  subscriptionIds: string[],
  regionCodes: string[],
  excludeInfoNodes = true,
): NodeFilter {
  const keywords: string[] = [];
  for (const code of regionCodes) {
    const preset = REGION_BY_CODE.get(code);
    if (!preset) continue;
    for (const kw of preset.keywords) {
      if (!keywords.includes(kw)) keywords.push(kw);
    }
  }
  return {
    subscriptionIds: [...subscriptionIds],
    keywordGroups: keywords.length > 0 ? [keywords] : [],
    excludeKeywords: excludeInfoNodes ? [...DEFAULT_INFO_EXCLUDE_KEYWORDS] : [],
  };
}

export function suggestFrontPolicyName(regionCodes: string[]): string {
  const labels = regionCodes
    .map((code) => REGION_BY_CODE.get(code)?.label)
    .filter((x): x is string => Boolean(x));
  if (labels.length === 0) return '机场前置';
  if (labels.length <= 2) return `${labels.join('')}前置`;
  return `${labels.slice(0, 2).join('')}等前置`;
}

export function suggestLandingExitName(nodeName: string): string {
  const cleaned = nodeName
    .replace(/\s*\bVPS\b\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleaned || nodeName.trim() || 'VPS 落地';
  return base.endsWith('出口') ? base : `${base} 出口`;
}

export function countFilterMatchedNodes(project: Project, filter: NodeFilter): number {
  const cached = project.subscriptions
    .filter((sub) => filter.subscriptionIds.includes(sub.id))
    .flatMap((sub) => sub.cache?.nodes ?? []);
  return matchNodesByFilter(cached, filter).length;
}

export function getAvailableFrontRegions(
  project: Project,
  subscriptionIds: string[],
): { code: string; label: string; count: number }[] {
  const subSet = new Set(subscriptionIds);
  const realNodes = project.subscriptions
    .filter((sub) => subSet.has(sub.id))
    .flatMap((sub) => sub.cache?.nodes ?? [])
    .filter((n) => !isInfoNodeName(n.name));

  const out: { code: string; label: string; count: number }[] = [];
  for (const preset of LANDING_FRONT_REGIONS) {
    const filter = buildFrontFilterForRegions(subscriptionIds, [preset.code], true);
    const count = matchNodesByFilter(realNodes, filter).length;
    if (count > 0) {
      out.push({ code: preset.code, label: preset.label, count });
    }
  }
  return out;
}

export type LandingFrontConfig =
  | {
      mode: 'new-filter';
      name: string;
      policyType: Extract<PolicyType, 'fallback' | 'url-test' | 'select'>;
      subscriptionIds: string[];
      regionCodes: string[];
    }
  | {
      mode: 'new-nodes';
      name: string;
      policyType: Extract<PolicyType, 'fallback' | 'url-test' | 'select'>;
      nodes: NodeRef[];
    }
  | {
      mode: 'existing';
      via: ExitRef;
    };

export interface LandingQuickNewRoute {
  name: string;
  matches: RouteMatch[];
  ensureRuleSet?: RuleSetEntry;
}

export interface ApplyLandingSetupInput {
  landing: NodeRef;
  connectionMode: 'chain' | 'direct';
  /** Exit name used when `connectionMode === 'chain'`. */
  exitName?: string;
  /** Front transit config used when `connectionMode === 'chain'`. */
  front?: LandingFrontConfig;
  /** Existing route IDs (may include `'__FINAL__'`) to point at the new landing exit. */
  routeIds?: string[];
  /**
   * Existing policy groups that should offer the new exit. It is put first in each group, so a
   * `select` group defaults to it, while every route that uses the group keeps going through it.
   */
  policyIds?: string[];
  /** Optional brand-new routes to create pointing at the new landing exit. */
  newRoutes?: LandingQuickNewRoute[];
}

export interface ApplyLandingSetupResult {
  project: Project;
  exitRef: ExitRef;
  createdFrontPolicyId?: string;
  createdChainId?: string;
  updatedRouteIds: string[];
  /** Groups the new exit was added to (first member). */
  updatedPolicyIds: string[];
  /** Groups left unchanged because adding the exit would make it depend on itself. */
  skippedPolicyIds: string[];
  createdRouteIds: string[];
  addedRuleSetIds: string[];
}

/**
 * Atomically configures a VPS landing exit (either chained through a new/existing front
 * policy or used directly as a node exit) and wires any selected existing or newly entered
 * routes to it in a single undoable project transition.
 */
export function applyLandingSetup(
  project: Project,
  input: ApplyLandingSetupInput,
): ApplyLandingSetupResult {
  let next = project;
  let createdFrontPolicyId: string | undefined;
  let createdChainId: string | undefined;
  let exitRef: ExitRef;

  if (input.connectionMode === 'direct') {
    exitRef = { kind: 'node', node: input.landing };
  } else {
    let via: ExitRef;
    const front = input.front;
    if (front?.mode === 'existing') {
      via = front.via;
    } else {
      const filterConfig = front?.mode === 'new-filter' ? front : undefined;
      const airportIds =
        filterConfig && filterConfig.subscriptionIds.length > 0
          ? filterConfig.subscriptionIds
          : next.subscriptions.filter((s) => s.kind === 'airport').map((s) => s.id);
      const regionCodes = filterConfig?.regionCodes ?? [];
      const frontId = generateUuid();
      const frontName = (front?.name ?? '').trim() || suggestFrontPolicyName(regionCodes);
      const policyType = front?.policyType ?? 'fallback';
      const filter = buildFrontFilterForRegions(airportIds, regionCodes, true);
      if (front?.mode === 'new-nodes' && !front.nodes.length) throw new Error('请至少选择一个前置节点');
      next = addPolicy(next, {
        id: frontId,
        name: frontName,
        type: policyType,
        role: 'front',
        members:
          front?.mode === 'new-nodes'
            ? front.nodes.map((node) => ({ kind: 'node' as const, node }))
            : airportIds.length > 0
              ? [{ kind: 'filter', filter }]
              : [{ kind: 'builtin', name: 'DIRECT' }],
      });
      createdFrontPolicyId = frontId;
      via = { kind: 'policy', policyId: frontId };
    }

    const landingName =
      input.landing.kind === 'sub'
        ? input.landing.nodeName
        : (next.manualNodes.find((m) => m.id === (input.landing as { manualNodeId: string }).manualNodeId)
            ?.name ?? 'VPS 落地');
    const chainId = generateUuid();
    const chainName = (input.exitName ?? '').trim() || suggestLandingExitName(landingName);
    next = addChain(next, {
      id: chainId,
      name: chainName,
      landing: input.landing,
      via,
    });
    createdChainId = chainId;
    exitRef = { kind: 'chain', chainId };
  }

  const updatedRouteIds: string[] = [];
  for (const rid of input.routeIds ?? []) {
    if (rid === '__FINAL__') {
      next = setFinalExit(next, exitRef);
      updatedRouteIds.push('__FINAL__');
    } else if (next.routes.some((r) => r.id === rid)) {
      next = setRouteExits(next, rid, [exitRef]);
      updatedRouteIds.push(rid);
    }
  }

  const updatedPolicyIds: string[] = [];
  const skippedPolicyIds: string[] = [];
  if (input.policyIds?.length) {
    const exitMember: PolicyMember =
      exitRef.kind === 'chain'
        ? { kind: 'chain', chainId: exitRef.chainId }
        : { kind: 'node', node: (exitRef as { kind: 'node'; node: NodeRef }).node };
    const countCycles = (p: Project) => validateProject(p).filter((i) => i.code === 'CHAIN_CYCLE').length;
    const baseCycles = countCycles(next);
    for (const pid of new Set(input.policyIds)) {
      const pol = next.policies.find((p) => p.id === pid);
      if (!pol) continue;
      const rest = pol.members.filter((m) => !samePolicyMember(m, exitMember));
      const candidate = updatePolicy(next, pid, { members: [exitMember, ...rest] });
      if (countCycles(candidate) > baseCycles) {
        skippedPolicyIds.push(pid);
        continue;
      }
      next = candidate;
      updatedPolicyIds.push(pid);
    }
  }

  const createdRouteIds: string[] = [];
  const addedRuleSetIds: string[] = [];
  for (const nr of input.newRoutes ?? []) {
    if (nr.matches.length === 0) continue;
    if (nr.ensureRuleSet && !next.settings.ruleSets.some((rs) => rs.id === nr.ensureRuleSet!.id)) {
      next = upsertRuleSetEntry(next, nr.ensureRuleSet);
      addedRuleSetIds.push(nr.ensureRuleSet.id);
    }
    const rid = generateUuid();
    next = addRoute(next, {
      id: rid,
      name: nr.name.trim() || '新建分流',
      matches: nr.matches,
      target: exitRef,
      enabled: true,
    });
    createdRouteIds.push(rid);
  }

  return {
    project: next,
    exitRef,
    createdFrontPolicyId,
    createdChainId,
    updatedRouteIds,
    updatedPolicyIds,
    skippedPolicyIds,
    createdRouteIds,
    addedRuleSetIds,
  };
}

function samePolicyMember(a: PolicyMember, b: PolicyMember): boolean {
  if (a.kind === 'chain' && b.kind === 'chain') return a.chainId === b.chainId;
  if (a.kind === 'node' && b.kind === 'node') {
    const x = a.node;
    const y = b.node;
    if (x.kind === 'sub' && y.kind === 'sub') {
      return x.subscriptionId === y.subscriptionId && x.nodeName === y.nodeName;
    }
    if (x.kind === 'manual' && y.kind === 'manual') return x.manualNodeId === y.manualNodeId;
  }
  return false;
}

/** Evaluate the entire selection before the store receives a single undoable change. */
export function applyLandingBatch(project: Project, inputs: ApplyLandingSetupInput[]) {
  if (!inputs.length) throw new Error('请勾选落地节点');
  const claimed = new Set<string>();
  const createdChainIds: string[] = [];
  const results: ApplyLandingSetupResult[] = [];
  let next = project;
  for (const input of inputs) {
    for (const key of [
      ...(input.routeIds ?? []).map((id) => 'route:' + id),
      ...(input.policyIds ?? []).map((id) => 'group:' + id),
      ...(input.newRoutes ?? []).map((route) => 'new:' + JSON.stringify(route.matches)),
    ]) {
      if (claimed.has(key)) throw new Error('同一分流或策略组选了多个落地节点。请在「分流与策略组」中只保留一个。');
      claimed.add(key);
    }
    const result = applyLandingSetup(next, input);
    next = result.project;
    results.push(result);
    if (result.createdChainId) createdChainIds.push(result.createdChainId);
  }
  const errors = (p: Project) => validateProject(p).filter((i) => i.severity === 'error');
  const prior = new Set(errors(project).map((i) => JSON.stringify(i)));
  const issue = errors(next).find((i) => !prior.has(JSON.stringify(i)));
  if (issue) throw new Error(issue.message);
  return {
    project: next,
    createdChainIds,
    updatedRouteIds: results.flatMap((r) => r.updatedRouteIds),
    createdRouteIds: results.flatMap((r) => r.createdRouteIds),
    updatedPolicyIds: results.flatMap((r) => r.updatedPolicyIds),
    skippedPolicyIds: results.flatMap((r) => r.skippedPolicyIds),
    addedRuleSetIds: results.flatMap((r) => r.addedRuleSetIds),
  };
}
