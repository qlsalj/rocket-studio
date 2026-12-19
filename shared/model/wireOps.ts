import { POLICY_TYPE_LABEL } from './policyLabels';
import { matchNodesByFilter } from '../compile/filters';
import { MANUAL_KEY } from '../analysis/overview';
import { DEFAULT_INFO_EXCLUDE_KEYWORDS } from '../shadowrocket-spec';
import { generateUuid } from './defaults';
import {
  buildFrontFilterForRegions,
  suggestFrontPolicyName,
  suggestLandingExitName,
} from './landingSetup';
import { findBoard, setBoardLocalEntryTargets } from './layout';
import { addChain, addPolicy, updateChain, updatePolicy } from './ops';
import type {
  BuiltinExitName,
  CachedNode,
  Chain,
  ExitRef,
  NodeFilter,
  NodeRef,
  Policy,
  PolicyMember,
  PolicyType,
  Project,
} from './types';

const LOCAL_DEVICE_CARD_KEY = 'local:device';

export interface StrategyMechanismDoc {
  label: string;
  short: string;
  detail: string;
  recommendedForFront?: boolean;
}

export const STRATEGY_MECHANISM_DOCS: Record<PolicyType, StrategyMechanismDoc> = {
  fallback: {
    label: POLICY_TYPE_LABEL['fallback'],
    short: '优先使用第一项，连接失败时按顺序切换',
    detail:
      '优先使用列表中第一个可用节点。连接失败或超时才切换，适合希望少换 IP 的服务。',
    recommendedForFront: true,
  },
  'url-test': {
    label: POLICY_TYPE_LABEL['url-test'],
    short: '定期测速自动切延迟最低节点',
    detail:
      '定期比较延迟，优先使用延迟最低的节点。网络波动时可能更换出口 IP。',
  },
  select: {
    label: POLICY_TYPE_LABEL['select'],
    short: '客户端手动指定，不自动切换',
    detail:
      '在客户端选择节点或策略组。连接失败时也需要手动切换。',
  },
  'load-balance': {
    label: POLICY_TYPE_LABEL['load-balance'],
    short: '让多个节点分担连接',
    detail:
      '让多个节点分担连接。导出到小火箭时，不会保留 Mihomo 专用的分配策略。',
  },
  random: {
    label: POLICY_TYPE_LABEL['random'],
    short: '随机挑选组内节点',
    detail:
      '每次连接都可能使用不同的出口。需要固定 IP 时，请选手动选择或故障转移。',
  },
};

export interface ConnectLandingOptions {
  landingNodeName: string;
  frontRegions?: string[];
  frontKeywordGroups?: string[][];
  frontStrategy: PolicyType;
  frontPolicyName?: string;
  chainName?: string;
  /** Reuse an existing matching front policy instead of creating a duplicate one. */
  reuseFrontPolicyId?: string;
}

export interface ConnectFrontOptions {
  frontRegions?: string[];
  frontKeywordGroups?: string[][];
  frontStrategy?: PolicyType;
  frontPolicyName?: string;
  /** Reuse an existing matching front policy instead of creating a duplicate one. */
  reuseFrontPolicyId?: string;
}

export interface MultiChainFallbackOptions {
  mode: 'switch-to-fallback' | 'create-fallback-group' | 'append';
  orderedChainIds: string[];
  fallbackGroupName?: string;
}

export interface ConnectWireOptions {
  /** Used for `sub:<airportId>` -> `sub:<landingId>`. */
  landing?: ConnectLandingOptions;
  /**
   * Used for `policy:<frontId>` -> `sub:<landingId>`,
   * `local:device` -> `sub:<landingId>` (direct landing mode), or
   * `sub:<landingId>` -> `policy:<targetId>` (creates direct landing chain first).
   */
  landingNodeName?: string;
  chainName?: string;
  /** Used for `sub:<landingId>` -> `policy:<targetId>` when selecting an existing landing Chain instead of raw sub. */
  useChainId?: string;
  /** Optional explicit `via` when creating a chain during `sub:<landingId>` -> `policy:<targetId>` (defaults to DIRECT). */
  chainVia?: ExitRef;
  /** Explicitly opt in to adding a raw filter member from a landing subscription (default false to prevent bypassing relay). */
  allowRawLandingSubFilter?: boolean;
  /** Used for `sub:<id>` -> `policy:<id>`. */
  filter?: NodeFilter;
  /** Used for `sub:<airportId>` -> `chain:<targetId>` (and optionally `sub:<id>` -> `policy:<id>`). */
  front?: ConnectFrontOptions;
  /** Prepend member into target policy (default true for policy/chain/node/builtin; false for filter). */
  prepend?: boolean;
  /** Optional boardId when connecting `local:device` via `connectOverviewCards`. */
  boardId?: string | null;
}

export interface ConnectWireResult {
  project: Project;
  changed: boolean;
  createdCardKeys: string[];
  summary: string;
  error?: string;
}

export interface DisconnectWireResult {
  project: Project;
  changed: boolean;
  summary: string;
}

type ParsedCardKey =
  | { kind: 'local' }
  | { kind: 'manual' }
  | { kind: 'sub'; subscriptionId: string }
  | { kind: 'policy'; policyId: string }
  | { kind: 'chain'; chainId: string }
  | { kind: 'builtin'; name: BuiltinExitName }
  | { kind: 'node'; node: NodeRef };

function parseCardKey(key: string): ParsedCardKey | null {
  if (key === LOCAL_DEVICE_CARD_KEY) return { kind: 'local' };
  if (key === MANUAL_KEY) return { kind: 'manual' };
  if (key.startsWith('sub:')) {
    const subscriptionId = key.slice('sub:'.length);
    return subscriptionId ? { kind: 'sub', subscriptionId } : null;
  }
  if (key.startsWith('policy:')) {
    const policyId = key.slice('policy:'.length);
    return policyId ? { kind: 'policy', policyId } : null;
  }
  if (key.startsWith('chain:')) {
    const chainId = key.slice('chain:'.length);
    return chainId ? { kind: 'chain', chainId } : null;
  }
  if (key === 'builtin:DIRECT') return { kind: 'builtin', name: 'DIRECT' };
  if (key === 'builtin:PROXY') return { kind: 'builtin', name: 'PROXY' };
  if (key === 'builtin:REJECT') return { kind: 'builtin', name: 'REJECT' };
  if (key.startsWith('node:manual:')) {
    const manualNodeId = key.slice('node:manual:'.length);
    return manualNodeId ? { kind: 'node', node: { kind: 'manual', manualNodeId } } : null;
  }
  if (key.startsWith('node:sub:')) {
    const rest = key.slice('node:sub:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const subscriptionId = rest.slice(0, sep);
    const nodeName = rest.slice(sep + 1);
    return { kind: 'node', node: { kind: 'sub', subscriptionId, nodeName } };
  }
  return null;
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

function sameExitRef(a: ExitRef, b: ExitRef): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'builtin' && b.kind === 'builtin') return a.name === b.name;
  if (a.kind === 'policy' && b.kind === 'policy') return a.policyId === b.policyId;
  if (a.kind === 'chain' && b.kind === 'chain') return a.chainId === b.chainId;
  if (a.kind === 'node' && b.kind === 'node') return sameNodeRef(a.node, b.node);
  return false;
}

function normalizeFilterForCompare(f: NodeFilter): string {
  return JSON.stringify({
    subscriptionIds: [...f.subscriptionIds].sort(),
    keywordGroups: f.keywordGroups.map((g) => g.map((k) => k.trim()).filter(Boolean)),
    excludeKeywords: f.excludeKeywords.map((k) => k.trim()).filter(Boolean),
    includeRegex: f.includeRegex?.trim() || '',
    excludeRegex: f.excludeRegex?.trim() || '',
  });
}

function samePolicyMember(a: PolicyMember, b: PolicyMember): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'policy' && b.kind === 'policy') return a.policyId === b.policyId;
  if (a.kind === 'chain' && b.kind === 'chain') return a.chainId === b.chainId;
  if (a.kind === 'builtin' && b.kind === 'builtin') return a.name === b.name;
  if (a.kind === 'node' && b.kind === 'node') return sameNodeRef(a.node, b.node);
  if (a.kind === 'filter' && b.kind === 'filter') {
    return normalizeFilterForCompare(a.filter) === normalizeFilterForCompare(b.filter);
  }
  return false;
}

function cardLabel(project: Project, key: string): string {
  const parsed = parseCardKey(key);
  if (!parsed) return key;
  switch (parsed.kind) {
    case 'local':
      return '本机';
    case 'manual':
      return '手动节点';
    case 'sub':
      return project.subscriptions.find((s) => s.id === parsed.subscriptionId)?.name ?? parsed.subscriptionId;
    case 'policy':
      return project.policies.find((p) => p.id === parsed.policyId)?.name ?? parsed.policyId;
    case 'chain':
      return project.chains.find((c) => c.id === parsed.chainId)?.name ?? parsed.chainId;
    case 'builtin':
      return parsed.name;
    case 'node':
      return parsed.node.kind === 'sub'
        ? parsed.node.nodeName
        : (project.manualNodes.find((m) => m.id === (parsed.node as { manualNodeId: string }).manualNodeId)?.name ??
            parsed.node.manualNodeId);
  }
}

/**
 * Parse a free-form keyword string (comma/space/slash separated) into a NodeFilter keyword group.
 */
export function parseCustomKeywordsInput(raw?: string): string[][] {
  if (!raw) return [];
  const tokens = [
    ...new Set(
      raw
        .split(/[\s,，、/|;；]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  return tokens.length > 0 ? [tokens] : [];
}

function buildFrontFilter(
  subscriptionId: string,
  regions?: string[],
  keywordGroups?: string[][],
): NodeFilter {
  const base = buildFrontFilterForRegions([subscriptionId], regions ?? [], true);
  const extraGroups = (keywordGroups ?? [])
    .map((group) => [...new Set(group.map((k) => k.trim()).filter(Boolean))])
    .filter((group) => group.length > 0);
  const mergedGroups = [...base.keywordGroups, ...extraGroups].slice(0, 3);
  return {
    subscriptionIds: [subscriptionId],
    keywordGroups: mergedGroups,
    excludeKeywords: [...base.excludeKeywords],
  };
}

/**
 * Checks whether starting from `startRef` (via policies/chains) can reach `targetPolicyId`.
 */
function exitRefReachesPolicy(
  project: Project,
  startRef: ExitRef,
  targetPolicyId: string,
): boolean {
  const policyById = new Map(project.policies.map((p) => [p.id, p]));
  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const visitedPolicies = new Set<string>();
  const visitedChains = new Set<string>();

  const visitPolicy = (policyId: string): boolean => {
    if (policyId === targetPolicyId) return true;
    if (visitedPolicies.has(policyId)) return false;
    visitedPolicies.add(policyId);
    const pol = policyById.get(policyId);
    if (!pol) return false;
    for (const m of pol.members) {
      if (m.kind === 'policy' && visitPolicy(m.policyId)) return true;
      if (m.kind === 'chain' && visitChain(m.chainId)) return true;
    }
    return false;
  };

  const visitChain = (chainId: string): boolean => {
    if (visitedChains.has(chainId)) return false;
    visitedChains.add(chainId);
    const ch = chainById.get(chainId);
    if (!ch) return false;
    return visitExit(ch.via);
  };

  const visitExit = (ref: ExitRef): boolean => {
    if (ref.kind === 'policy') return visitPolicy(ref.policyId);
    if (ref.kind === 'chain') return visitChain(ref.chainId);
    return false;
  };

  return visitExit(startRef);
}

/**
 * Mirrors `validateProject` CHAIN_CYCLE detection: returns true if `via` expands to `chainId`
 * itself or to the chain's `landing` node.
 */
export function wouldChainCreateCycle(
  project: Project,
  chainId: string | null,
  landing: NodeRef,
  via: ExitRef,
): boolean {
  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const policyById = new Map(project.policies.map((p) => [p.id, p]));
  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const visitedPolicies = new Set<string>();
  const visitedChains = new Set<string>(chainId ? [chainId] : []);

  const visitNodeRef = (nodeRef: NodeRef): boolean => sameNodeRef(nodeRef, landing);

  const visitPolicy = (policy: Policy): boolean => {
    if (visitedPolicies.has(policy.id)) return false;
    visitedPolicies.add(policy.id);

    for (const m of policy.members) {
      if (m.kind === 'chain') {
        if (chainId && m.chainId === chainId) return true;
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
          landing.kind === 'sub' &&
          subById.get(landing.subscriptionId)?.kind === 'airport'
        ) {
          return true;
        }
      } else if (m.kind === 'filter') {
        if (landing.kind === 'sub' && m.filter.subscriptionIds.includes(landing.subscriptionId)) {
          const sub = subById.get(landing.subscriptionId);
          const candidateNodes: CachedNode[] = sub?.cache?.nodes?.length
            ? sub.cache.nodes
            : [{ name: landing.nodeName, type: 'unknown' }];
          const matched = matchNodesByFilter(candidateNodes, m.filter);
          if (matched.some((n) => n.name === landing.nodeName)) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const visitExit = (exitRef: ExitRef): boolean => {
    if (exitRef.kind === 'chain') {
      if (chainId && exitRef.chainId === chainId) return true;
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
        landing.kind === 'sub' &&
        subById.get(landing.subscriptionId)?.kind === 'airport'
      );
    }
    return false;
  };

  return visitExit(via);
}

function hasAnyChainCycle(project: Project): boolean {
  return project.chains.some((c) => wouldChainCreateCycle(project, c.id, c.landing, c.via));
}

function reject(project: Project, error: string): ConnectWireResult {
  return { project, changed: false, createdCardKeys: [], summary: '', error };
}

function sourceExists(project: Project, parsed: ParsedCardKey): boolean {
  switch (parsed.kind) {
    case 'local':
      return true;
    case 'manual':
      return project.manualNodes.length > 0;
    case 'sub':
      return project.subscriptions.some((s) => s.id === parsed.subscriptionId);
    case 'policy':
      return project.policies.some((p) => p.id === parsed.policyId);
    case 'chain':
      return project.chains.some((c) => c.id === parsed.chainId);
    case 'builtin':
      return true;
    case 'node':
      return parsed.node.kind === 'sub'
        ? project.subscriptions.some((s) => s.id === (parsed.node as { subscriptionId: string }).subscriptionId)
        : project.manualNodes.some((m) => m.id === (parsed.node as { manualNodeId: string }).manualNodeId);
  }
}

/**
 * List all existing landing Chains whose landing node belongs to `landingSubId`.
 */
export function findChainsForLandingSub(project: Project, landingSubId: string): Chain[] {
  return project.chains.filter(
    (c) => c.landing.kind === 'sub' && c.landing.subscriptionId === landingSubId,
  );
}

function normalizedFilterSignatureForReuse(f: NodeFilter): string {
  const subs = [...new Set(f.subscriptionIds)].sort();
  const groups = f.keywordGroups
    .map((g) => [...new Set(g.map((k) => k.trim().toLowerCase()).filter(Boolean))].sort())
    .filter((g) => g.length > 0)
    .map((g) => g.join('\0'))
    .sort();
  return JSON.stringify({
    subs,
    groups,
    includeRegex: f.includeRegex?.trim() || '',
    excludeRegex: f.excludeRegex?.trim() || '',
  });
}

/**
 * Find existing policies whose single `filter` member matches `filter`'s `subscriptionIds` (set-equal)
 * and equivalent normalized `keywordGroups` (e.g. same airport + same region), prioritizing front/fallback groups.
 */
export function findMatchingFrontPolicies(project: Project, filter: NodeFilter): Policy[] {
  if (filter.subscriptionIds.length === 0) return [];
  const targetSig = normalizedFilterSignatureForReuse(filter);
  const matches = project.policies.filter((p) => {
    if (p.members.length !== 1 || p.members[0].kind !== 'filter') return false;
    return normalizedFilterSignatureForReuse(p.members[0].filter) === targetSig;
  });
  return matches.sort((a, b) => {
    const score = (p: Policy) =>
      (p.role === 'front' ? 2 : 0) + (p.type === 'fallback' ? 1 : 0);
    return score(b) - score(a);
  });
}

/**
 * Return the resolved `Chain` members referenced by `policyId`, in the policy's member order.
 */
export function getPolicyChainMembers(project: Project, policyId: string): Chain[] {
  const policy = project.policies.find((p) => p.id === policyId);
  if (!policy) return [];
  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: Chain[] = [];
  for (const m of policy.members) {
    if (m.kind !== 'chain' || seen.has(m.chainId)) continue;
    const ch = chainById.get(m.chainId);
    if (!ch) continue;
    seen.add(m.chainId);
    out.push(ch);
  }
  return out;
}

/**
 * Wire/reorder multiple landing Chains into a target Policy with explicit failover handling:
 * - `'switch-to-fallback'`: sets `targetPolicy.type = 'fallback'` and places `orderedChainIds` first
 *   (主用, 备用 1, 备用 2…) while preserving other non-chain members.
 * - `'create-fallback-group'`: creates a dedicated `fallback` policy group containing `orderedChainIds`
 *   and replaces those individual chain members in `targetPolicy` with that group.
 * - `'append'`: keeps `targetPolicy.type` unchanged and updates chain members in `orderedChainIds` order.
 */
export function applyMultiChainFallback(
  project: Project,
  targetPolicyId: string,
  opts: MultiChainFallbackOptions,
): ConnectWireResult {
  const targetPolicy = project.policies.find((p) => p.id === targetPolicyId);
  if (!targetPolicy) return reject(project, '目标策略组不存在');

  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const uniqueChainIds = [...new Set(opts.orderedChainIds)].filter((id) => chainById.has(id));
  if (uniqueChainIds.length === 0) return reject(project, '未提供有效的落地链路');

  for (const chainId of uniqueChainIds) {
    if (exitRefReachesPolicy(project, { kind: 'chain', chainId }, targetPolicy.id)) {
      return reject(project, '链路和策略组会形成循环。请选择未使用这条链路的策略组。');
    }
  }

  const chainIdSet = new Set(uniqueChainIds);
  const orderedChainMembers: PolicyMember[] = uniqueChainIds.map((chainId) => ({
    kind: 'chain',
    chainId,
  }));

  if (opts.mode === 'create-fallback-group') {
    const groupId = generateUuid();
    const groupName = opts.fallbackGroupName?.trim() || '落地故障转移';
    let candidate = addPolicy(project, {
      id: groupId,
      name: groupName,
      type: 'fallback',
      role: 'exit',
      members: orderedChainMembers,
    });

    const firstChainIdx = targetPolicy.members.findIndex(
      (m) => m.kind === 'chain' && chainIdSet.has(m.chainId),
    );
    const remainingMembers = targetPolicy.members.filter(
      (m) => !(m.kind === 'chain' && chainIdSet.has(m.chainId)),
    );
    const insertIdx = firstChainIdx >= 0 ? Math.min(firstChainIdx, remainingMembers.length) : 0;
    const nextTargetMembers = [
      ...remainingMembers.slice(0, insertIdx),
      { kind: 'policy', policyId: groupId } as PolicyMember,
      ...remainingMembers.slice(insertIdx),
    ];

    candidate = updatePolicy(candidate, targetPolicy.id, { members: nextTargetMembers });
    if (hasAnyChainCycle(candidate)) {
      return reject(project, '该连线会造成链路循环依赖');
    }
    const createdGroup = candidate.policies.find((p) => p.id === groupId)!;
    return {
      project: candidate,
      changed: true,
      createdCardKeys: [`policy:${groupId}`],
      summary: `已创建故障转移组「${createdGroup.name}」（${uniqueChainIds.length} 条链路）并接入「${targetPolicy.name}」`,
    };
  }

  const remainingMembers = targetPolicy.members.filter(
    (m) => !(m.kind === 'chain' && chainIdSet.has(m.chainId)),
  );

  if (opts.mode === 'switch-to-fallback') {
    const nextMembers: PolicyMember[] = [...orderedChainMembers, ...remainingMembers];
    const candidate = updatePolicy(project, targetPolicy.id, {
      type: 'fallback',
      members: nextMembers,
    });
    if (hasAnyChainCycle(candidate)) {
      return reject(project, '该连线会造成链路循环依赖');
    }
    return {
      project: candidate,
      changed: true,
      createdCardKeys: [],
      summary: `已将「${targetPolicy.name}」设为故障转移（fallback），按主备顺序接入 ${uniqueChainIds.length} 条落地链路`,
    };
  }

  // mode === 'append': preserve targetPolicy.type, update chain members in orderedChainIds order
  const firstChainIdx = targetPolicy.members.findIndex(
    (m) => m.kind === 'chain' && chainIdSet.has(m.chainId),
  );
  const insertIdx = firstChainIdx >= 0 ? Math.min(firstChainIdx, remainingMembers.length) : 0;
  const nextMembers: PolicyMember[] = [
    ...remainingMembers.slice(0, insertIdx),
    ...orderedChainMembers,
    ...remainingMembers.slice(insertIdx),
  ];
  const candidate = updatePolicy(project, targetPolicy.id, { members: nextMembers });
  if (hasAnyChainCycle(candidate)) {
    return reject(project, '该连线会造成链路循环依赖');
  }
  return {
    project: candidate,
    changed: true,
    createdCardKeys: [],
    summary: `已更新「${targetPolicy.name}」中的 ${uniqueChainIds.length} 条落地链路成员`,
  };
}

/**
 * Connect `local:device` directly to a landing VPS subscription: creates a real `Chain`
 * with `via: { kind: 'builtin', name: 'DIRECT' }` (落地直连) and links `local:device` to that chain on `boardId`.
 */
export function connectLocalDirectLanding(
  project: Project,
  boardId: string | null,
  landingSubId: string,
  options: { landingNodeName: string; chainName?: string },
): ConnectWireResult {
  const landingSub = project.subscriptions.find((s) => s.id === landingSubId);
  if (!landingSub) return reject(project, '目标落地订阅不存在');

  const landingNodeName = options.landingNodeName.trim();
  if (!landingNodeName) return reject(project, '请先选择落地节点');

  const chainId = generateUuid();
  const chainName = options.chainName?.trim() || suggestLandingExitName(landingNodeName);
  let next = addChain(project, {
    id: chainId,
    name: chainName,
    landing: { kind: 'sub', subscriptionId: landingSub.id, nodeName: landingNodeName },
    via: { kind: 'builtin', name: 'DIRECT' },
  });

  if (boardId) {
    next = connectLocalEntry(next, boardId, `chain:${chainId}`).project;
  }

  const createdChain = next.chains.find((c) => c.id === chainId)!;
  return {
    project: next,
    changed: true,
    createdCardKeys: [`chain:${chainId}`],
    summary: `已建立直连落地链路「${createdChain.name}」（本机直连）`,
  };
}

/**
 * Connect the visual-only local-device anchor (`local:device`) to a target card on a board.
 */
export function connectLocalEntry(
  project: Project,
  boardId: string | null,
  targetKey: string,
): { project: Project; changed: boolean; summary: string } {
  if (!boardId) return { project, changed: false, summary: '' };
  const board = findBoard(project, boardId);
  if (!board) return { project, changed: false, summary: '' };
  const parsed = parseCardKey(targetKey);
  if (
    !parsed ||
    (parsed.kind !== 'sub' &&
      parsed.kind !== 'manual' &&
      parsed.kind !== 'policy' &&
      parsed.kind !== 'chain')
  ) {
    return { project, changed: false, summary: '' };
  }
  const current = board.localEntryTargets ?? [];
  if (current.includes(targetKey)) {
    return { project, changed: false, summary: `本机已连接「${cardLabel(project, targetKey)}」` };
  }
  const next = setBoardLocalEntryTargets(project, boardId, [...current, targetKey]);
  return {
    project: next,
    changed: true,
    summary: `已连接「本机 → ${cardLabel(project, targetKey)}」`,
  };
}

/**
 * Disconnect a visual-only local-device anchor connection on a board.
 */
export function disconnectLocalEntry(
  project: Project,
  boardId: string | null,
  targetKey: string,
): { project: Project; changed: boolean; summary: string } {
  if (!boardId) return { project, changed: false, summary: '' };
  const board = findBoard(project, boardId);
  const current = board?.localEntryTargets ?? [];
  if (!board || !current.includes(targetKey)) {
    return { project, changed: false, summary: '' };
  }
  const next = setBoardLocalEntryTargets(
    project,
    boardId,
    current.filter((k) => k !== targetKey),
  );
  return {
    project: next,
    changed: true,
    summary: `已断开「本机 → ${cardLabel(project, targetKey)}」`,
  };
}

/**
 * Connect two overview cards Left -> Right (provider `sourceKey` -> consumer `targetKey`).
 */
export function connectOverviewCards(
  project: Project,
  sourceKey: string,
  targetKey: string,
  options?: ConnectWireOptions,
): ConnectWireResult {
  const source = parseCardKey(sourceKey);
  const target = parseCardKey(targetKey);
  if (!source || !target) return reject(project, '不支持的连线端点');
  if (sourceKey === targetKey) return reject(project, '不能将卡片连接到自身');

  // local:device -> sub:<landingId> (direct landing mode when landingNodeName provided)
  // or local:device -> sub | policy | chain (visual entry anchor when boardId supplied)
  if (source.kind === 'local') {
    const directLandingNode =
      options?.landingNodeName?.trim() || options?.landing?.landingNodeName?.trim();
    if (target.kind === 'sub' && directLandingNode) {
      return connectLocalDirectLanding(project, options?.boardId ?? null, target.subscriptionId, {
        landingNodeName: directLandingNode,
        chainName: options?.chainName ?? options?.landing?.chainName,
      });
    }
    if (!options?.boardId) {
      return reject(project, '本地入口连线需要通过 connectLocalEntry 指定目标图层');
    }
    const res = connectLocalEntry(project, options.boardId, targetKey);
    return {
      project: res.project,
      changed: res.changed,
      createdCardKeys: [],
      summary: res.summary,
      ...(!res.changed && !res.summary ? { error: '不支持的本地入口目标' } : {}),
    };
  }

  if (!sourceExists(project, source)) return reject(project, '来源对象不存在');

  // 1. sub:<airportId> -> sub:<landingId>
  if (source.kind === 'sub' && target.kind === 'sub') {
    if (source.subscriptionId === target.subscriptionId) {
      return reject(project, '不能将订阅连接到自身');
    }
    const landingSub = project.subscriptions.find((s) => s.id === target.subscriptionId);
    if (!landingSub) return reject(project, '目标落地订阅不存在');

    const landingOpts = options?.landing;
    const landingNodeName = landingOpts?.landingNodeName?.trim();
    if (!landingOpts || !landingNodeName) {
      return reject(project, '请先选择落地节点并配置前置筛选');
    }

    const landingRef: NodeRef = {
      kind: 'sub',
      subscriptionId: landingSub.id,
      nodeName: landingNodeName,
    };

    const reusePolicy = landingOpts.reuseFrontPolicyId
      ? project.policies.find((p) => p.id === landingOpts.reuseFrontPolicyId)
      : undefined;

    if (reusePolicy) {
      const viaRef: ExitRef = { kind: 'policy', policyId: reusePolicy.id };
      if (wouldChainCreateCycle(project, null, landingRef, viaRef)) {
        return reject(project, '该前置组已经使用了此落地节点，请换一个组。');
      }
      const chainId = generateUuid();
      const chainName = landingOpts.chainName?.trim() || suggestLandingExitName(landingNodeName);
      const next = addChain(project, {
        id: chainId,
        name: chainName,
        landing: landingRef,
        via: viaRef,
      });
      const createdChain = next.chains.find((c) => c.id === chainId)!;
      return {
        project: next,
        changed: true,
        createdCardKeys: [`chain:${chainId}`],
        summary: `已建立中转链路「${createdChain.name}」（复用前置：${reusePolicy.name}）`,
      };
    }

    const frontFilter = buildFrontFilter(
      source.subscriptionId,
      landingOpts.frontRegions,
      landingOpts.frontKeywordGroups,
    );
    const frontId = generateUuid();
    const frontName =
      landingOpts.frontPolicyName?.trim() || suggestFrontPolicyName(landingOpts.frontRegions ?? []);
    const frontStrategy: PolicyType = landingOpts.frontStrategy || 'fallback';

    let next = addPolicy(project, {
      id: frontId,
      name: frontName,
      type: frontStrategy,
      role: 'front',
      members: [{ kind: 'filter', filter: frontFilter }],
    });

    const chainId = generateUuid();
    const chainName = landingOpts.chainName?.trim() || suggestLandingExitName(landingNodeName);
    next = addChain(next, {
      id: chainId,
      name: chainName,
      landing: landingRef,
      via: { kind: 'policy', policyId: frontId },
    });

    const createdFront = next.policies.find((p) => p.id === frontId)!;
    const createdChain = next.chains.find((c) => c.id === chainId)!;
    return {
      project: next,
      changed: true,
      createdCardKeys: [`policy:${frontId}`, `chain:${chainId}`],
      summary: `已建立中转链路「${createdChain.name}」（前置：${createdFront.name}）`,
    };
  }

  // 2. policy:<frontId> -> sub:<landingId>
  if (source.kind === 'policy' && target.kind === 'sub') {
    const landingSub = project.subscriptions.find((s) => s.id === target.subscriptionId);
    if (!landingSub) return reject(project, '目标落地订阅不存在');

    const landingNodeName =
      options?.landingNodeName?.trim() || options?.landing?.landingNodeName?.trim();
    if (!landingNodeName) {
      return reject(project, '请先选择落地节点');
    }

    const landingRef: NodeRef = {
      kind: 'sub',
      subscriptionId: landingSub.id,
      nodeName: landingNodeName,
    };
    const viaRef: ExitRef = { kind: 'policy', policyId: source.policyId };
    if (wouldChainCreateCycle(project, null, landingRef, viaRef)) {
      return reject(project, '中转路径会回到落地节点，请换一个前置节点。');
    }

    const chainId = generateUuid();
    const chainName =
      options?.chainName?.trim() ||
      options?.landing?.chainName?.trim() ||
      suggestLandingExitName(landingNodeName);
    const next = addChain(project, {
      id: chainId,
      name: chainName,
      landing: landingRef,
      via: viaRef,
    });
    const createdChain = next.chains.find((c) => c.id === chainId)!;
    return {
      project: next,
      changed: true,
      createdCardKeys: [`chain:${chainId}`],
      summary: `已建立落地链路「${createdChain.name}」`,
    };
  }

  // 3. sub:<id> -> policy:<id>
  if (source.kind === 'sub' && target.kind === 'policy') {
    const sourceSub = project.subscriptions.find((s) => s.id === source.subscriptionId);
    const targetPolicy = project.policies.find((p) => p.id === target.policyId);
    if (!sourceSub) return reject(project, '来源订阅不存在');
    if (!targetPolicy) return reject(project, '目标策略组不存在');

    // Guard against bypassing relay when connecting a landing VPS subscription into a policy group:
    // - If `useChainId` is specified, wire that Chain into the target policy instead.
    // - If `landingNodeName` is specified (without raw filter), create a Chain first and wire it in.
    // - Otherwise, refuse blindly dumping a raw landing subscription into a policy unless explicitly opted in.
    if (options?.useChainId) {
      const chosenChain = project.chains.find((c) => c.id === options.useChainId);
      if (!chosenChain) return reject(project, '所选落地链路不存在');
      return connectOverviewCards(project, `chain:${chosenChain.id}`, targetKey, {
        prepend: options.prepend,
      });
    }

    const chosenLandingNode =
      options?.landingNodeName?.trim() || options?.landing?.landingNodeName?.trim();
    if (sourceSub.kind === 'landing' && chosenLandingNode && !options?.filter) {
      const viaRef: ExitRef = options?.chainVia ?? { kind: 'builtin', name: 'DIRECT' };
      const landingRef: NodeRef = {
        kind: 'sub',
        subscriptionId: sourceSub.id,
        nodeName: chosenLandingNode,
      };
      if (wouldChainCreateCycle(project, null, landingRef, viaRef)) {
        return reject(project, '中转路径会回到落地节点，请换一个前置节点。');
      }
      const chainId = generateUuid();
      const chainName =
        options?.chainName?.trim() ||
        options?.landing?.chainName?.trim() ||
        suggestLandingExitName(chosenLandingNode);
      const withChain = addChain(project, {
        id: chainId,
        name: chainName,
        landing: landingRef,
        via: viaRef,
      });
      const wired = connectOverviewCards(withChain, `chain:${chainId}`, targetKey, {
        prepend: options?.prepend,
      });
      if (wired.error) return reject(project, wired.error);
      const createdChain = wired.project.chains.find((c) => c.id === chainId)!;
      return {
        project: wired.project,
        changed: true,
        createdCardKeys: [`chain:${chainId}`],
        summary: `已创建落地链路「${createdChain.name}」并接入策略组「${targetPolicy.name}」`,
      };
    }

    if (sourceSub.kind === 'landing' && !options?.filter && !options?.allowRawLandingSubFilter) {
      const existingChains = findChainsForLandingSub(project, sourceSub.id);
      return reject(
        project,
        existingChains.length > 0
          ? `落地订阅「${sourceSub.name}」已有 ${existingChains.length} 条落地链路，请改选落地链路接入「${targetPolicy.name}」，避免绕过中转`
          : `落地订阅「${sourceSub.name}」建议先建立直连或中转落地链路再接入「${targetPolicy.name}」，否则会直接连接订阅中的节点，绕过中转`,
      );
    }

    let filter: NodeFilter;
    if (options?.filter) {
      filter = {
        ...options.filter,
        subscriptionIds:
          options.filter.subscriptionIds.length > 0
            ? [...new Set(options.filter.subscriptionIds)]
            : [source.subscriptionId],
        keywordGroups: options.filter.keywordGroups.map((g) => [...g]),
        excludeKeywords: [...options.filter.excludeKeywords],
      };
    } else if (options?.front) {
      filter = buildFrontFilter(
        source.subscriptionId,
        options.front.frontRegions,
        options.front.frontKeywordGroups,
      );
    } else {
      filter = {
        subscriptionIds: [source.subscriptionId],
        keywordGroups: [],
        excludeKeywords: [...DEFAULT_INFO_EXCLUDE_KEYWORDS],
      };
    }

    const member: PolicyMember = { kind: 'filter', filter };
    const requestedType = options?.front?.frontStrategy;
    const typeChanged = Boolean(requestedType && requestedType !== targetPolicy.type);
    const hasSameFilter = targetPolicy.members.some((m) => samePolicyMember(m, member));

    if (hasSameFilter) {
      if (!typeChanged) {
        return {
          project,
          changed: false,
          createdCardKeys: [],
          summary: `策略组「${targetPolicy.name}」已包含相同筛选`,
        };
      }
      const next = updatePolicy(project, targetPolicy.id, { type: requestedType });
      return {
        project: next,
        changed: true,
        createdCardKeys: [],
        summary: `「${targetPolicy.name}」的选择方式已改为${POLICY_TYPE_LABEL[requestedType ?? targetPolicy.type]}`,
      };
    }

    const nextMembers = options?.prepend
      ? [member, ...targetPolicy.members]
      : [...targetPolicy.members, member];
    const candidate = updatePolicy(project, targetPolicy.id, {
      members: nextMembers,
      ...(typeChanged ? { type: requestedType } : {}),
    });
    if (hasAnyChainCycle(candidate)) {
      return reject(project, '该筛选会与现有链路的落地节点产生循环依赖');
    }

    return {
      project: candidate,
      changed: true,
      createdCardKeys: [],
      summary: `已将「${cardLabel(project, sourceKey)}」接入策略组「${targetPolicy.name}」`,
    };
  }

  // 4. policy | chain | builtin | node -> policy:<targetId>
  if (
    target.kind === 'policy' &&
    (source.kind === 'policy' ||
      source.kind === 'chain' ||
      source.kind === 'builtin' ||
      source.kind === 'node')
  ) {
    const targetPolicy = project.policies.find((p) => p.id === target.policyId);
    if (!targetPolicy) return reject(project, '目标策略组不存在');

    if (source.kind === 'policy') {
      if (source.policyId === targetPolicy.id) {
        return reject(project, '不能将策略组连接到自身');
      }
      if (exitRefReachesPolicy(project, { kind: 'policy', policyId: source.policyId }, targetPolicy.id)) {
        return reject(project, '连接后流量会绕回原策略组，形成循环。请选择其他策略组。');
      }
    } else if (source.kind === 'chain') {
      if (exitRefReachesPolicy(project, { kind: 'chain', chainId: source.chainId }, targetPolicy.id)) {
        return reject(project, '链路和策略组会形成循环。请选择未使用这条链路的策略组。');
      }
    }

    let member: PolicyMember;
    if (source.kind === 'policy') member = { kind: 'policy', policyId: source.policyId };
    else if (source.kind === 'chain') member = { kind: 'chain', chainId: source.chainId };
    else if (source.kind === 'builtin') member = { kind: 'builtin', name: source.name };
    else member = { kind: 'node', node: source.node };

    if (targetPolicy.members.some((m) => samePolicyMember(m, member))) {
      return {
        project,
        changed: false,
        createdCardKeys: [],
        summary: `策略组「${targetPolicy.name}」已包含「${cardLabel(project, sourceKey)}」`,
      };
    }

    const prepend = options?.prepend !== false;
    const nextMembers = prepend ? [member, ...targetPolicy.members] : [...targetPolicy.members, member];
    const candidate = updatePolicy(project, targetPolicy.id, { members: nextMembers });
    if (hasAnyChainCycle(candidate)) {
      return reject(project, '该连线会造成链路循环依赖');
    }

    return {
      project: candidate,
      changed: true,
      createdCardKeys: [],
      summary: `已将「${cardLabel(project, sourceKey)}」接入策略组「${targetPolicy.name}」`,
    };
  }

  // 5. policy | chain | builtin:<DIRECT|PROXY> | node -> chain:<targetId>
  if (
    target.kind === 'chain' &&
    (source.kind === 'policy' ||
      source.kind === 'chain' ||
      source.kind === 'builtin' ||
      source.kind === 'node')
  ) {
    const targetChain = project.chains.find((c) => c.id === target.chainId);
    if (!targetChain) return reject(project, '目标链路不存在');

    if (source.kind === 'chain' && source.chainId === targetChain.id) {
      return reject(project, '不能将链路连接到自身');
    }
    if (source.kind === 'builtin' && source.name === 'REJECT') {
      return reject(project, '链路前置不能设为 REJECT');
    }

    let nextVia: ExitRef;
    if (source.kind === 'policy') nextVia = { kind: 'policy', policyId: source.policyId };
    else if (source.kind === 'chain') nextVia = { kind: 'chain', chainId: source.chainId };
    else if (source.kind === 'builtin') nextVia = { kind: 'builtin', name: source.name };
    else nextVia = { kind: 'node', node: source.node };

    if (sameExitRef(targetChain.via, nextVia)) {
      return {
        project,
        changed: false,
        createdCardKeys: [],
        summary: `链路「${targetChain.name}」前置未变化`,
      };
    }

    if (wouldChainCreateCycle(project, targetChain.id, targetChain.landing, nextVia)) {
      return reject(project, '该连线会造成链路循环依赖');
    }

    const candidate = updateChain(project, targetChain.id, { via: nextVia });
    if (hasAnyChainCycle(candidate)) {
      return reject(project, '该连线会造成链路循环依赖');
    }

    return {
      project: candidate,
      changed: true,
      createdCardKeys: [],
      summary: `已将链路「${targetChain.name}」前置设为「${cardLabel(project, sourceKey)}」`,
    };
  }

  // 6. sub:<airportId> -> chain:<targetId>
  if (source.kind === 'sub' && target.kind === 'chain') {
    const targetChain = project.chains.find((c) => c.id === target.chainId);
    if (!targetChain) return reject(project, '目标链路不存在');

    const frontOpts = options?.front;
    const reusePolicy = frontOpts?.reuseFrontPolicyId
      ? project.policies.find((p) => p.id === frontOpts.reuseFrontPolicyId)
      : undefined;

    if (reusePolicy) {
      const viaRef: ExitRef = { kind: 'policy', policyId: reusePolicy.id };
      if (wouldChainCreateCycle(project, targetChain.id, targetChain.landing, viaRef)) {
        return reject(project, '所选已有前置组会与该链路产生循环依赖');
      }
      const candidate = updateChain(project, targetChain.id, { via: viaRef });
      if (hasAnyChainCycle(candidate)) {
        return reject(project, '所选已有前置组会造成链路循环依赖');
      }
      return {
        project: candidate,
        changed: true,
        createdCardKeys: [],
        summary: `已复用前置「${reusePolicy.name}」接入链路「${targetChain.name}」`,
      };
    }

    const frontFilter = buildFrontFilter(
      source.subscriptionId,
      frontOpts?.frontRegions,
      frontOpts?.frontKeywordGroups,
    );
    const frontId = generateUuid();
    const frontName =
      frontOpts?.frontPolicyName?.trim() || suggestFrontPolicyName(frontOpts?.frontRegions ?? []);
    const frontStrategy: PolicyType = frontOpts?.frontStrategy ?? 'fallback';

    let candidate = addPolicy(project, {
      id: frontId,
      name: frontName,
      type: frontStrategy,
      role: 'front',
      members: [{ kind: 'filter', filter: frontFilter }],
    });
    const viaRef: ExitRef = { kind: 'policy', policyId: frontId };
    if (wouldChainCreateCycle(candidate, targetChain.id, targetChain.landing, viaRef)) {
      return reject(project, '所选订阅筛选命中了该链路的落地节点，会形成循环依赖');
    }

    candidate = updateChain(candidate, targetChain.id, { via: viaRef });
    const createdFront = candidate.policies.find((p) => p.id === frontId)!;
    return {
      project: candidate,
      changed: true,
      createdCardKeys: [`policy:${frontId}`],
      summary: `已创建前置「${createdFront.name}」并接入链路「${targetChain.name}」`,
    };
  }

  return reject(project, '当前两个卡片之间不支持直接连线');
}

/**
 * Disconnect a wire Left -> Right (provider `sourceKey` -> consumer `targetKey`).
 */
export function disconnectOverviewWire(
  project: Project,
  sourceKey: string,
  targetKey: string,
): DisconnectWireResult {
  const source = parseCardKey(sourceKey);
  const target = parseCardKey(targetKey);
  if (!source || !target) return { project, changed: false, summary: '' };

  // Target is a policy: remove matching members
  if (target.kind === 'policy') {
    const targetPolicy = project.policies.find((p) => p.id === target.policyId);
    if (!targetPolicy) return { project, changed: false, summary: '' };

    let changed = false;
    const nextMembers: PolicyMember[] = [];

    for (const m of targetPolicy.members) {
      if (source.kind === 'sub') {
        if (m.kind === 'node' && m.node.kind === 'sub' && m.node.subscriptionId === source.subscriptionId) {
          changed = true;
          continue;
        }
        if (m.kind === 'filter' && m.filter.subscriptionIds.includes(source.subscriptionId)) {
          changed = true;
          const remainingSubs = m.filter.subscriptionIds.filter((id) => id !== source.subscriptionId);
          if (remainingSubs.length > 0) {
            nextMembers.push({
              kind: 'filter',
              filter: { ...m.filter, subscriptionIds: remainingSubs },
            });
          }
          continue;
        }
      } else if (source.kind === 'manual') {
        if (m.kind === 'node' && m.node.kind === 'manual') {
          changed = true;
          continue;
        }
      } else if (source.kind === 'policy') {
        if (m.kind === 'policy' && m.policyId === source.policyId) {
          changed = true;
          continue;
        }
      } else if (source.kind === 'chain') {
        if (m.kind === 'chain' && m.chainId === source.chainId) {
          changed = true;
          continue;
        }
      } else if (source.kind === 'builtin') {
        if (m.kind === 'builtin' && m.name === source.name) {
          changed = true;
          continue;
        }
      } else if (source.kind === 'node') {
        if (m.kind === 'node' && sameNodeRef(m.node, source.node)) {
          changed = true;
          continue;
        }
      }

      nextMembers.push(m);
    }

    if (!changed) return { project, changed: false, summary: '' };

    return {
      project: updatePolicy(project, targetPolicy.id, { members: nextMembers }),
      changed: true,
      summary: `已断开「${cardLabel(project, sourceKey)} → ${targetPolicy.name}」`,
    };
  }

  // Target is a chain: if source matches chain.via, reset chain.via to DIRECT
  if (target.kind === 'chain') {
    const targetChain = project.chains.find((c) => c.id === target.chainId);
    if (!targetChain) return { project, changed: false, summary: '' };

    const via = targetChain.via;
    let matchesVia = false;
    if (source.kind === 'policy' && via.kind === 'policy' && via.policyId === source.policyId) {
      matchesVia = true;
    } else if (source.kind === 'chain' && via.kind === 'chain' && via.chainId === source.chainId) {
      matchesVia = true;
    } else if (
      source.kind === 'builtin' &&
      via.kind === 'builtin' &&
      via.name === source.name &&
      source.name !== 'DIRECT'
    ) {
      matchesVia = true;
    } else if (source.kind === 'node' && via.kind === 'node' && sameNodeRef(via.node, source.node)) {
      matchesVia = true;
    } else if (
      source.kind === 'sub' &&
      via.kind === 'node' &&
      via.node.kind === 'sub' &&
      via.node.subscriptionId === source.subscriptionId
    ) {
      matchesVia = true;
    } else if (source.kind === 'manual' && via.kind === 'node' && via.node.kind === 'manual') {
      matchesVia = true;
    }

    if (!matchesVia) {
      return { project, changed: false, summary: '' };
    }

    return {
      project: updateChain(project, targetChain.id, {
        via: { kind: 'builtin', name: 'DIRECT' },
      }),
      changed: true,
      summary: `已断开「${cardLabel(project, sourceKey)} → ${targetChain.name}」（前置已重置为 DIRECT）`,
    };
  }

  return { project, changed: false, summary: '' };
}

/**
 * Atomically disconnect `(oldSourceKey -> oldTargetKey)` and connect `(newSourceKey -> newTargetKey)`.
 * If the new connection is rejected (e.g. cycle or missing options), rolls back so the old wire stays intact.
 */
export function reconnectOverviewWire(
  project: Project,
  oldSourceKey: string,
  oldTargetKey: string,
  newSourceKey: string,
  newTargetKey: string,
  options?: ConnectWireOptions,
): ConnectWireResult {
  if (oldSourceKey === newSourceKey && oldTargetKey === newTargetKey) {
    return { project, changed: false, createdCardKeys: [], summary: '连线未变化' };
  }

  // Handle local:device reconnect when boardId is provided
  if (oldSourceKey === LOCAL_DEVICE_CARD_KEY || newSourceKey === LOCAL_DEVICE_CARD_KEY) {
    if (!options?.boardId) {
      return reject(project, '重连本地入口需要指定目标图层 boardId');
    }
    if (oldSourceKey === LOCAL_DEVICE_CARD_KEY && newSourceKey === LOCAL_DEVICE_CARD_KEY) {
      const disc = disconnectLocalEntry(project, options.boardId, oldTargetKey);
      if (!disc.changed) return reject(project, '原本地入口连线不存在');
      const conn = connectLocalEntry(disc.project, options.boardId, newTargetKey);
      if (!conn.changed && !conn.summary) return reject(project, '目标不支持连接本地入口');
      return {
        project: conn.project,
        changed: true,
        createdCardKeys: [],
        summary: conn.summary || disc.summary,
      };
    }
    return reject(project, '不能在本地入口与普通代理连线之间直接重连');
  }

  const disconnected = disconnectOverviewWire(project, oldSourceKey, oldTargetKey);
  if (!disconnected.changed) {
    return reject(project, '原连线无法断开');
  }

  const connected = connectOverviewCards(
    disconnected.project,
    newSourceKey,
    newTargetKey,
    options,
  );
  if (connected.error) {
    // Atomic rollback: keep original project intact
    return reject(project, connected.error);
  }

  return {
    project: connected.project,
    changed: true,
    createdCardKeys: connected.createdCardKeys,
    summary: connected.changed
      ? connected.summary
      : disconnected.summary,
  };
}
