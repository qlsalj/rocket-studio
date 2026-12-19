import { isBareAppSubscription } from '../import/reconcile';
import { sanitizeNodeName } from '../node-parser';
import { LANDING_FRONT_REGIONS } from '../model/landingSetup';
import { DEFAULT_STRICT_TEMPLATE } from '../github-catalog';
import { safeNote } from '../model/note';
import { withoutInheritedUpdateUrl } from '../model/shadowrocketGeneral';
import { wholeSubscriptionMatches, wholeSubscriptionMembers } from '../model/wholeSubscription';
import { encodeMetaHeader } from '../meta';
import type {
  CachedNode,
  ChecklistItem,
  CompileIssue,
  ExitRef,
  ModelRef,
  NodeFilter,
  Policy,
  Project,
  Route,
  RuleSetEntry,
  Subscription,
} from '../model/types';
import { parseShadowrocketConf, splitRuleArgs } from '../parser';
import { serializeShadowrocketConf } from '../serializer';
import { BUILTIN_POLICY_SET, inferRegionFromNodeName, isInfoNodeName } from '../shadowrocket-spec';
import { uriToShadowrocketProxyLine } from '../subscription/parse';
import type {
  ExtraSection,
  GeneralEntry,
  NodePoolItem,
  ProxyGroup,
  RoutingRule,
  ShadowrocketConfig,
} from '../types';
import { validateShadowrocketConfig } from '../validator';
import {
  appendExactExcludesToRegex,
  compileSubscriptionFilter,
  compileShadowrocketFilterRegex,
  isWholeCaseInsensitiveRegex,
  matchNodesByFilter,
  escapeShadowrocketLiteral,
} from './filters';
import { hasInvalidNameChars, policySubgroupName, resolveExitRefName, resolveNodeRefName } from './names';
import { expandPresetShadowrocket } from './presets';

export interface ShadowrocketAuxiliaryGroup {
  name: string;
  subscriptionName: string;
  kind: 'pool' | 'node';
  purpose: string;
  usedBy: string[];
}

function poolLabel(filter: NodeFilter): string {
  if (filter.includeRegex?.trim()) return '正则筛选节点池';
  const terms = filter.keywordGroups.filter(group => group.length).map(group => {
    const region = LANDING_FRONT_REGIONS.find(r => group.every(word =>
      r.keywords.some(k => k.toLowerCase() === word.toLowerCase())));
    return region?.label ?? group.join('或');
  });
  if (terms.length) return terms.join(' + ') + '节点池';
  return hasFilterCondition(filter) ? '排除筛选节点池' : '全部节点池';
}

export interface HomePool {
  policyName: string;
  subscriptionNames: string[];
  candidateCount?: number;
  merged: boolean;
}

export interface CompileShadowrocketResult {
  conf: string;
  checklist: ChecklistItem[];
  /** Kept for API compatibility. Shadowrocket uses home subscriptions. */
  automaticSubscriptions: string[];
  auxiliaryGroupCount: number;
  unmergedAuxiliaryGroupCount: number;
  homePools: HomePool[];
  auxiliaryGroups: ShadowrocketAuxiliaryGroup[];
  warnings: CompileIssue[];
}

const MIHOMO_ONLY_RULE_TYPES = new Set(['GEOSITE', 'PROCESS-NAME', 'DOMAIN-REGEX']);

function applyRuleSetPin(url: string, pinRef?: string): string {
  const trimmed = url.trim();
  const ref = pinRef?.trim();
  if (!ref) return trimmed;
  const rawMatch = trimmed.match(
    /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)(?:refs\/(?:heads|tags)\/)?[^/]+(\/.+)$/,
  );
  if (rawMatch) {
    return `${rawMatch[1]}${ref}${rawMatch[2]}`;
  }
  const jsdMatch = trimmed.match(
    /^(https:\/\/(?:cdn|fastly)\.jsdelivr\.net\/gh\/[^/]+\/[^/@]+)(?:@[^/]+)?(\/.+)$/,
  );
  if (jsdMatch) {
    return `${jsdMatch[1]}@${ref}${jsdMatch[2]}`;
  }
  return trimmed;
}

function hasFilterCondition(filter: NodeFilter): boolean {
  if (filter.includeRegex && filter.includeRegex.trim() !== '') return true;
  if (filter.excludeRegex && filter.excludeRegex.trim() !== '') return true;
  if (filter.keywordGroups.some((g) => g.some((k) => k.length > 0))) return true;
  if (filter.excludeKeywords.some((k) => k.length > 0)) return true;
  return false;
}

function healthCheckFields(policy: Policy): Pick<ProxyGroup, 'url' | 'interval' | 'timeout' | 'tolerance'> {
  if (policy.type !== 'url-test' && policy.type !== 'fallback' && policy.type !== 'load-balance') {
    return {};
  }
  const hc = policy.healthCheck;
  return {
    url: hc.url,
    interval: hc.intervalSec,
    timeout: Math.ceil(hc.timeoutMs / 1000),
    ...(policy.type === 'url-test' ? { tolerance: hc.toleranceMs } : {}),
  };
}

function parseRuleLineToRoutingRule(
  id: string,
  line: string,
  comment?: string,
): RoutingRule {
  const parts = splitRuleArgs(line);
  const type = (parts[0] || '').toUpperCase();
  if (type === 'FINAL') {
    return {
      id,
      type: 'FINAL',
      value: '',
      policy: parts[1] || 'DIRECT',
      options: parts.slice(2).filter(Boolean),
      comment,
      enabled: true,
    };
  }
  if (parts.length >= 3) {
    return {
      id,
      type,
      value: parts[1] || '',
      policy: parts[2] || '',
      options: parts.slice(3).filter(Boolean),
      comment,
      enabled: true,
    };
  }
  return {
    id,
    type: 'UNKNOWN',
    value: '',
    policy: '',
    options: [],
    comment,
    enabled: true,
    rawLine: line,
  };
}

function buildGeneralEntries(project: Project): GeneralEntry[] {
  const fromImport = project.settings.shadowrocket?.generalBase === 'imported';
  const baseTemplate = fromImport ? [] : parseShadowrocketConf(DEFAULT_STRICT_TEMPLATE, 'template').general;
  const entries: GeneralEntry[] = baseTemplate.map((g, idx) => ({
    ...g,
    id: `gen_${idx}`,
    comment: undefined,
    enabled: true,
  }));

  const upsertGeneral = (key: string, value: string) => {
    const keyLower = key.trim().toLowerCase();
    const existing = entries.find((e) => e.key.trim().toLowerCase() === keyLower);
    if (existing) {
      existing.value = value;
    } else {
      entries.push({
        id: `gen_${entries.length}`,
        key: key.trim(),
        value,
        enabled: true,
      });
    }
  };

  for (const [k, v] of Object.entries(project.settings.shadowrocket?.generalOverrides ?? {})) {
    upsertGeneral(k, v);
  }

  for (const item of project.passthrough.shadowrocket?.general ?? []) {
    upsertGeneral(item.key, item.value);
  }

  // An imported config without an ipv6 line keeps it out while it is off (Shadowrocket's default).
  const hasIpv6 = entries.some((e) => e.key.trim().toLowerCase() === 'ipv6');
  if (!fromImport || hasIpv6 || project.settings.ipv6) upsertGeneral('ipv6', String(project.settings.ipv6));
  return entries;
}

export function compileShadowrocket(
  project: Project,
  secrets: Record<string, string>,
  options: { useHomeSubscriptions?: boolean } = {},
): CompileShadowrocketResult {
  const warnings: CompileIssue[] = [];
  const checklist: ChecklistItem[] = [];
  const targetIdToRef = new Map<string, ModelRef>();

  // The original single-node groups were shared across policies, routes and
  // chain fronts. Count by the same source/name key, including any that remain.
  const originalExactKeys = new Set<string>();
  const compacted = new Set<string>();
  const policies = project.policies.map(policy => {
    const [match] = wholeSubscriptionMatches(project, policy);
    if (!match) return policy;
    compacted.add(policy.id);
    for (const m of policy.members.slice(match.startIndex)) {
      if (m.kind === 'node' && m.node.kind === 'sub') {
        originalExactKeys.add(JSON.stringify([match.subscriptionId, m.node.nodeName]));
      }
    }
    return { ...policy, members: wholeSubscriptionMembers(policy, match) };
  });
  // Also embed the compact members in the export's metadata. Reimport must
  // preserve the provider even without a local node cache.
  if (originalExactKeys.size) project = { ...project, policies };

  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const policyById = new Map(project.policies.map((p) => [p.id, p]));
  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const routeById = new Map(project.routes.map((r) => [r.id, r]));
  const ruleSetById = new Map(project.settings.ruleSets.map((r) => [r.id, r]));

  // ---------- 1. [General] (Section 6.1) ----------
  const general = buildGeneralEntries(withoutInheritedUpdateUrl(project));

  // Only names referenced by this export belong in the setup checklist.
  const homeIds = new Set<string>();
  const invalidSources = new Set<string>();
  function useHome(sub: Subscription) {
    homeIds.add(sub.id);
    const key = sub.name.trim().toUpperCase();
    const placeholder = sub.name.startsWith('App 内订阅') && isBareAppSubscription(sub, secrets);
    const valid = !placeholder && key && sub.name === sub.name.trim() && !hasInvalidNameChars(sub.name) &&
      !/[\u2028\u2029]|:\/\//.test(sub.name) && !BUILTIN_POLICY_SET.has(key) &&
      !project.subscriptions.some(other => other.id !== sub.id && other.name.trim().toUpperCase() === key);
    if (!valid && !invalidSources.has(sub.id)) {
      warnings.push({ severity: 'error', code: 'SR_INVALID_HOME_NAME',
        message: placeholder ? '这条筛选没有指定来源。请先选择小火箭首页中实际使用的订阅。'
          : '首页订阅需要唯一、有效的名称。请检查重名、空格或特殊字符，并与小火箭首页保持一致。',
        ref: { kind: 'subscription', id: sub.id } });
      invalidSources.add(sub.id);
    }
    return !!valid;
  }

  // ---------- 3. Manual nodes -> [Proxy] section (Section 6.3) ----------
  const manualProxyLines: string[] = [];
  const nodePool: NodePoolItem[] = [];
  const seenNodePoolUpper = new Set<string>();

  const addNodePoolItem = (item: Omit<NodePoolItem, 'id'>) => {
    const key = item.name.trim().toUpperCase();
    if (!key || seenNodePoolUpper.has(key)) return;
    seenNodePoolUpper.add(key);
    nodePool.push({
      id: `np_${nodePool.length}`,
      ...item,
    });
  };

  for (const manual of project.manualNodes) {
    const uri = secrets[manual.uriSecretRef];
    if (!uri || !uri.trim()) {
      warnings.push({
        severity: 'error',
        code: 'SUB_NO_SECRET',
        message: `手动节点「${manual.name}」缺少连接信息，请重新添加这个节点。`,
        ref: { kind: 'manualNode', id: manual.id },
      });
      continue;
    }

    try {
      const line = uriToShadowrocketProxyLine(uri, manual.name);
      manualProxyLines.push(line);
      addNodePoolItem({
        name: manual.name,
        protocol: manual.meta.type,
        server: manual.meta.server,
        port: manual.meta.port,
        region: manual.meta.region ?? inferRegionFromNodeName(manual.name),
        source: 'manual',
      });
    } catch (err) {
      warnings.push({
        severity: 'error',
        code: 'UNSUPPORTED_MANUAL_NODE',
        message: `手动节点「${manual.name}」转换为 Shadowrocket [Proxy] 失败: ${err instanceof Error ? err.message : String(err)}`,
        ref: { kind: 'manualNode', id: manual.id },
      });
    }
  }

  for (const sub of project.subscriptions) {
    for (const node of sub.cache?.nodes ?? []) {
      addNodePoolItem({
        name: node.name,
        protocol: node.type,
        server: node.server,
        port: node.port,
        region: node.region ?? inferRegionFromNodeName(node.name),
        source: 'subscription',
        subscriptionGroup: sub.name,
      });
    }
  }

  // ---------- 4. [Proxy Group] (Section 6.2, 6.3, 6.4) ----------
  const proxyGroups: ProxyGroup[] = [];
  let pgSeq = 1;
  const nextPgId = (ref: ModelRef): string => {
    const id = `pg_${pgSeq++}`;
    targetIdToRef.set(id, ref);
    return id;
  };

  // Global case-insensitive namespace for Shadowrocket proxy-group names (including
  // explicit policies, chains, manual/cached nodes, built-ins, and generated subgroups).
  const policyNames = new Set<string>([
    ...BUILTIN_POLICY_SET,
    ...project.policies.map((p) => p.name.trim().toUpperCase()),
    ...project.chains.map((c) => c.name.trim().toUpperCase()),
  ]);
  const reservedGroupNamesUpper = new Set<string>([
    ...policyNames,
    ...project.manualNodes.map((m) => m.name.trim().toUpperCase()),
    ...nodePool.map((n) => n.name.trim().toUpperCase()),
  ]);
  const allocSubgroupName = (label: string): string => {
    // User labels also appear in the parent's comma-separated members.
    const base = label.replace(/[,=[\]\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim();
    let candidate = base;
    let idx = 2;
    while (reservedGroupNamesUpper.has(candidate.trim().toUpperCase())) {
      candidate = `${base} ${idx}`;
      idx += 1;
    }
    reservedGroupNamesUpper.add(candidate.trim().toUpperCase());
    return candidate;
  };

  // A bare node name is global in Shadowrocket. Scope airport references to their
  // own subscription, even when the same node is used by multiple groups or rules.
  const homePools: HomePool[] = [];
  let unmergedPools = 0;
  const auxiliary: ProxyGroup[] = [];
  const auxiliaryGroups: ShadowrocketAuxiliaryGroup[] = [];
  const exactGroups = new Map<string, ShadowrocketAuxiliaryGroup>();
  const sharedPools = new Map<string, ShadowrocketAuxiliaryGroup>();
  const ownerLabel = (owner: ModelRef) => {
    if (owner.kind === 'policy') return policyById.get(owner.id)!.name;
    if (owner.kind === 'chain') return chainById.get(owner.id)!.name + '（前置）';
    if (owner.kind === 'route') return routeById.get(owner.id)!.name + '（分流）';
    return '其他（FINAL）';
  };
  const reuse = (group: ShadowrocketAuxiliaryGroup, owner: ModelRef) => {
    const label = ownerLabel(owner);
    if (!group.usedBy.includes(label)) group.usedBy.push(label);
    return group.name;
  };
  // Bare references imported from a .conf have no provider scope to recover.
  // Recreating each as a global regex would add groups without isolating it.
  // Metadata strips the cache, so only the importer's named placeholder can
  // qualify without a snapshot (see isBareAppSubscription).
  const bareNames = new Map<string, Set<string> | null>();
  const localOwners = new Map<string, string | null>();
  for (const node of project.manualNodes) localOwners.set(node.name.trim().toUpperCase(), null);
  for (const sub of project.subscriptions) {
    if (sub.shadowrocketMode !== 'app') continue;
    const nodes = sub.cache?.nodes ?? [];
    for (const node of nodes) {
      const key = node.name.trim().toUpperCase();
      localOwners.set(key, localOwners.has(key) ? null : sub.id);
    }
    if (isBareAppSubscription(sub, secrets)) {
      bareNames.set(sub.id, nodes.length ? new Set(nodes.map(n => n.name)) : null);
    }
  }
  for (const sub of project.subscriptions) reservedGroupNamesUpper.add(sub.name.trim().toUpperCase());
  const exportName = (ref: ExitRef, owner: ModelRef) => {
    if (ref.kind !== 'node' || ref.node.kind !== 'sub') return resolveExitRefName(project, ref);
    const { subscriptionId, nodeName } = ref.node;
    const sub = subById.get(subscriptionId);
    if (!sub) return undefined;
    if (sub.kind !== 'airport') {
      homeIds.add(sub.id);
      return resolveExitRefName(project, ref);
    }
    const key = JSON.stringify([subscriptionId, nodeName]);
    const existing = exactGroups.get(key);
    if (existing) return reuse(existing, owner);
    const upper = nodeName.trim().toUpperCase();
    const names = bareNames.get(sub.id);
    const ambiguous = names !== undefined && localOwners.has(upper) && localOwners.get(upper) !== sub.id;
    if (ambiguous || !nodeName.trim()) {
      warnings.push({ severity: 'error', code: 'SUB_NO_SECRET',
        message: '无法定位单个节点，请检查首页订阅「' + sub.name + '」和节点名。',
        ref: { kind: 'subscription', id: sub.id } });
      return undefined;
    }
    if ((names === null || names?.has(nodeName)) && !policyNames.has(upper) &&
        !upper.startsWith('REJECT-') && sanitizeNodeName(nodeName) === nodeName) return nodeName;
    if (!useHome(sub)) return undefined;
    const label = nodeName.replace(/\s+/g, ' ').trim();
    const name = allocSubgroupName('辅助 · 单节点 · ' + sub.name + ' · ' + label);
    auxiliary.push({
      id: nextPgId(owner), name, type: 'select', members: [sub.name],
      policyRegexFilter: '^' + escapeShadowrocketLiteral(nodeName) + '$',
      extraParams: { use: 'true' }, enabled: true,
    });
    const info: ShadowrocketAuxiliaryGroup = {
      name, kind: 'node', subscriptionName: sub.name,
      purpose: '指定节点「' + nodeName + '」', usedBy: [ownerLabel(owner)],
    };
    auxiliaryGroups.push(info);
    exactGroups.set(key, info);
    originalExactKeys.add(key);
    return name;
  };

  // Reduce a single multi-source filter only with complete, successful snapshots.
  // Unknown, empty or failed caches cannot prove that a source has no matches.
  const onlyMatchingSource = (filter: NodeFilter) => {
    const ids = filter.subscriptionIds;
    if (ids.length === 1) return ids[0];
    const hits: string[] = [];
    for (const id of ids) {
      const sub = subById.get(id);
      if (!sub?.cache || sub.cache.error ||
          sub.cache.lastSuccessAt === null) return undefined;
      const nodes = sub.cache.nodes.filter(n => !isInfoNodeName(n.name));
      if (!nodes.length) return undefined;
      if (matchNodesByFilter(nodes, filter).length) hits.push(id);
    }
    return hits.length === 1 ? hits[0] : undefined;
  };

  // use=true changes *all* member names into home-screen subscription names.
  // It cannot scope URLs, ordinary group members or separate filters. Preserve
  // the original source order, particularly for first-available routing.
  const homePool = (policy: Policy, filter: NodeFilter): HomePool | undefined => {
    if (policy.members.length !== 1 || filter.subscriptionIds.length < 2 ||
        (!filter.namedPool && policy.type !== 'fallback' && policy.type !== 'url-test')) return;
    // Metadata-only imports have no snapshots. If every source already uses
    // home subscriptions, keep the explicit scope rather than falling back to
    // app-wide matching (there are no URLs to restore).
    const homeOnly = filter.subscriptionIds.every(id => subById.get(id)?.shadowrocketMode === 'app');
    const noSnapshots = homeOnly && filter.subscriptionIds.every(id => !subById.get(id)?.cache);
    const subscriptionNames: string[] = [];
    const candidateNames = new Set<string>();

    for (const id of filter.subscriptionIds) {
      const sub = subById.get(id);
      if (sub?.kind !== 'airport') return;
      const name = sub.name;
      const key = name.trim().toUpperCase();
      if (!key || name !== name.trim() || hasInvalidNameChars(name) || name.includes('://') ||
          policyNames.has(key) || subscriptionNames.includes(name) ||
          project.subscriptions.some(s => s.id !== id && s.name.trim().toUpperCase() === key)) return;
      subscriptionNames.push(name);
      if (noSnapshots) continue;
      if (!sub.cache || sub.cache.error || sub.cache.lastSuccessAt === null) return;
      const matches = matchNodesByFilter(sub.cache.nodes, filter);
      if (!matches.length) return;
      for (const node of matches) {
        const candidate = node.name.trim().toUpperCase();
        if (candidateNames.has(candidate) || (node.rawName && node.rawName !== node.name)) return;
        candidateNames.add(candidate);
      }
    }
    // Ambiguous local names need the existing collision and chain diagnostics.
    const collides = (node: { name: string; rawName?: string }) =>
      candidateNames.has(node.name.trim().toUpperCase()) ||
      (!!node.rawName && candidateNames.has(node.rawName.trim().toUpperCase()));
    if (project.manualNodes.some(collides) || project.subscriptions.some(s =>
      !filter.subscriptionIds.includes(s.id) && s.cache?.nodes.some(collides))) return;
    return { policyName: policy.name, subscriptionNames, candidateCount: noSnapshots ? undefined : candidateNames.size,
      merged: options.useHomeSubscriptions ?? !!filter.namedPool };
  };

  const namedPools = new Map<string, HomePool>();
  for (const policy of project.policies) {
    const member = policy.members[0];
    if (member?.kind !== 'filter') continue;
    const pool = homePool(policy, member.filter);
    if (!pool) continue;
    homePools.push(pool);
    if (!pool.merged) continue;
    namedPools.set(policy.id, pool);
    for (const id of member.filter.subscriptionIds) useHome(subById.get(id)!);
  }

  // Detect whether a chain depends (directly or transitively) on a given policy.
  const policyDependsOnPolicy = (
    startPolicyId: string,
    targetPolicyId: string,
    seenPolicies: Set<string>,
    seenChains: Set<string>,
  ): boolean => {
    if (startPolicyId === targetPolicyId) return true;
    if (seenPolicies.has(startPolicyId)) return false;
    seenPolicies.add(startPolicyId);
    const pol = policyById.get(startPolicyId);
    if (!pol) return false;
    for (const m of pol.members) {
      if (m.kind === 'policy') {
        if (policyDependsOnPolicy(m.policyId, targetPolicyId, seenPolicies, seenChains)) return true;
      } else if (m.kind === 'chain') {
        if (chainDependsOnPolicy(m.chainId, targetPolicyId, seenPolicies, seenChains)) return true;
      }
    }
    return false;
  };

  const chainDependsOnPolicy = (
    startChainId: string,
    targetPolicyId: string,
    seenPolicies: Set<string>,
    seenChains: Set<string>,
  ): boolean => {
    if (seenChains.has(startChainId)) return false;
    seenChains.add(startChainId);
    const ch = chainById.get(startChainId);
    if (!ch) return false;
    if (ch.via.kind === 'policy') {
      return policyDependsOnPolicy(ch.via.policyId, targetPolicyId, seenPolicies, seenChains);
    }
    if (ch.via.kind === 'chain') {
      return chainDependsOnPolicy(ch.via.chainId, targetPolicyId, seenPolicies, seenChains);
    }
    return false;
  };

  // Scope by named subscription first. Exclude other known sources and
  // dependent landings as a second guard if a client applies the regex globally.
  const guardNames = new Map<string, Set<string>>();
  const resolveAppModeFilterRegex = (
    policy: Policy,
    policyRef: ModelRef,
    groupLabel: string,
    sources: Subscription[],
    filter: NodeFilter,
    compiled: ReturnType<typeof compileSubscriptionFilter>,
    baseSrRegex: string | undefined,
  ): string => {
    const targetExactNames = new Set<string>();
    const targetUpperNames = new Set<string>();
    const sourceIds = new Set(sources.map(s => s.id));
    const sourceLabel = sources.map(s => s.name).join('、');
    for (const n of sources.flatMap(s => s.cache?.nodes ?? [])) {
      targetExactNames.add(n.name);
      targetUpperNames.add(n.name.toUpperCase());
      if (n.rawName) {
        targetExactNames.add(n.rawName);
        targetUpperNames.add(n.rawName.toUpperCase());
      }
    }

    const depSubLandings = new Set<string>();
    const depManualLandings = new Set<string>();
    for (const ch of project.chains) {
      if (chainDependsOnPolicy(ch.id, policy.id, new Set(), new Set())) {
        if (ch.landing.kind === 'sub') {
          depSubLandings.add(`${ch.landing.subscriptionId}\0${ch.landing.nodeName}`);
        } else {
          depManualLandings.add(ch.landing.manualNodeId);
        }
      }
    }

    interface ForeignCandidate {
      sourceId?: string;
      node: CachedNode;
      isDependentLanding: boolean;
    }
    const foreignCandidates: ForeignCandidate[] = [];
    for (const other of project.subscriptions) {
      if (sourceIds.has(other.id)) continue;
      const seenNamesInOther = new Set<string>();
      // Metadata deliberately omits snapshots. Retain only names already
      // used as negative guards, until we have a fresh source snapshot.
      const saved = !other.cache && Array.isArray(other.shadowrocketGuardNames)
        ? other.shadowrocketGuardNames.filter(name => name && safeNote(name) === name)
        : [];
      const candidates: CachedNode[] = other.cache?.nodes ?? saved.map(name => ({ name, type: 'unknown' }));
      for (const n of candidates) {
        const isDep = depSubLandings.has(`${other.id}\0${n.name}`);
        seenNamesInOther.add(n.name);
        foreignCandidates.push({ sourceId: other.id, node: n, isDependentLanding: isDep });
        if (n.rawName && n.rawName !== n.name) {
          foreignCandidates.push({
            sourceId: other.id,
            node: { ...n, name: n.rawName },
            isDependentLanding: isDep,
          });
        }
      }
      for (const ch of project.chains) {
        if (
          ch.landing.kind === 'sub' &&
          ch.landing.subscriptionId === other.id &&
          !seenNamesInOther.has(ch.landing.nodeName)
        ) {
          seenNamesInOther.add(ch.landing.nodeName);
          foreignCandidates.push({
            sourceId: other.id,
            node: { name: ch.landing.nodeName, type: 'unknown' },
            isDependentLanding: depSubLandings.has(`${other.id}\0${ch.landing.nodeName}`),
          });
        }
      }
    }
    for (const manual of project.manualNodes) {
      foreignCandidates.push({
        node: { name: manual.name, type: manual.meta.type },
        isDependentLanding: depManualLandings.has(manual.id),
      });
    }

    const matchedForeignNodes = new Set(
      matchNodesByFilter(
        foreignCandidates.map((c) => c.node),
        filter,
      ),
    );

    const autoExcludeNames: string[] = [];
    const autoExcludeSet = new Set<string>();
    const sameNameCollisions: string[] = [];
    const sameNameCollisionSet = new Set<string>();
    const selfLoopPrevented: string[] = [];
    const selfLoopPreventedSet = new Set<string>();
    const selfLoopUnresolved: string[] = [];
    const selfLoopUnresolvedSet = new Set<string>();
    let hasCaseOnlyTargetCollision = false;

    for (const cand of foreignCandidates) {
      if (!matchedForeignNodes.has(cand.node)) continue;
      const name = cand.node.name;
      if (!name) continue;
      if (targetExactNames.has(name)) {
        if (!sameNameCollisionSet.has(name)) {
          sameNameCollisionSet.add(name);
          sameNameCollisions.push(name);
        }
        if (cand.isDependentLanding && !selfLoopUnresolvedSet.has(name)) {
          selfLoopUnresolvedSet.add(name);
          selfLoopUnresolved.push(name);
        }
        continue;
      }
      if (targetUpperNames.has(name.toUpperCase())) {
        hasCaseOnlyTargetCollision = true;
      }
      if (cand.sourceId && safeNote(name) === name) {
        const names = guardNames.get(cand.sourceId) ?? new Set<string>();
        names.add(name);
        guardNames.set(cand.sourceId, names);
      }
      if (!autoExcludeSet.has(name)) {
        autoExcludeSet.add(name);
        autoExcludeNames.push(name);
      }
      if (cand.isDependentLanding && !selfLoopPreventedSet.has(name)) {
        selfLoopPreventedSet.add(name);
        selfLoopPrevented.push(name);
      }
    }

    if (sameNameCollisions.length > 0) {
      warnings.push({
        severity: selfLoopUnresolved.length ? 'error' : 'warning',
        code: 'SR_APP_FOREIGN_NAME_COLLISION',
        message:
          selfLoopUnresolved.length > 0
            ? `策略组「${groupLabel}」使用的「${sourceLabel}」与其他订阅有同名节点（${sameNameCollisions.join('、')}）。无法自动排除同名节点，链路可能绕回「${selfLoopUnresolved.join('、')}」。请为同名节点改名。`
            : `策略组「${groupLabel}」使用的「${sourceLabel}」与其他订阅有同名节点（${sameNameCollisions.join('、')}）。为保留所选节点，未排除这些同名节点。`,
        ref: policyRef,
      });
    }

    const isSubgroup = groupLabel !== policy.name;
    const prefixLabel = isSubgroup ? `子策略组「${groupLabel}」` : `策略组「${groupLabel}」`;

    if (selfLoopUnresolved.length) return '(?!)';
    if (autoExcludeNames.length === 0) return baseSrRegex ?? '.*';

    const mergedExclude = appendExactExcludesToRegex(compiled.exclude, autoExcludeNames, {
      preferCaseInsensitive: isWholeCaseInsensitiveRegex(compiled.include),
      exactCaseOnly: hasCaseOnlyTargetCollision,
    });
    const effectiveRegex = compileShadowrocketFilterRegex(compiled.include, mergedExclude);

    if (selfLoopPrevented.length > 0) {
      warnings.push({
        severity: 'warning',
        code: 'SR_APP_SELF_LOOP_EXCLUDED',
        message: `${prefixLabel}已排除其他订阅中的 ${autoExcludeNames.length} 个节点，避免链路绕回使用该组中转的落地节点「${selfLoopPrevented.join('、')}」。`,
        ref: policyRef,
      });
    }

    return effectiveRegex;
  };

  for (const policy of project.policies) {
    const policyRef: ModelRef = { kind: 'policy', id: policy.id };

    if (policy.type === 'load-balance' && policy.loadBalanceStrategy) {
      warnings.push({
        severity: 'warning',
        code: 'SR_LB_STRATEGY_IGNORED',
        message: `策略组「${policy.name}」的负载均衡策略（${policy.loadBalanceStrategy}）仅适用于 Mihomo，导出小火箭配置时已忽略。`,
        ref: policyRef,
      });
    }

    const hcFields = healthCheckFields(policy);
    const filterMembers = policy.members.filter(
      (m): m is Extract<(typeof policy.members)[number], { kind: 'filter' }> => m.kind === 'filter',
    );
    const soleSource = filterMembers.length === 1 ? onlyMatchingSource(filterMembers[0].filter) : undefined;
    // use=true interprets every member as a home subscription. A mixed
    // policy needs an independent child at each filter's exact position.
    const inlineSource = policy.members.length === 1 ? soleSource : undefined;
    const parentMembers: string[] = [];
    const pool = namedPools.get(policy.id);
    const named = pool || inlineSource;
    let parentPolicyRegexFilter: string | undefined;

    for (const member of policy.members) {
      if (member.kind === 'filter') {
        const sources = soleSource ? [soleSource] : member.filter.subscriptionIds;
        if (!inlineSource && !compacted.has(policy.id)) unmergedPools += sources.length;
        const compiled = compileSubscriptionFilter(member.filter, subById, true);
        const srRegex = compiled.exclude || hasFilterCondition(member.filter)
          ? compileShadowrocketFilterRegex(compiled.include, compiled.exclude)
          : undefined;

        if (srRegex && srRegex.includes(',')) {
          warnings.push({
            severity: 'error',
            code: 'REGEX_HAS_COMMA',
            message: `策略组「${policy.name}」的正则筛选包含英文逗号，会破坏 Shadowrocket 配置行结构`,
            ref: policyRef,
          });
        }

        if (named) {
          const selected = (pool ? member.filter.subscriptionIds : [inlineSource!])
            .map(id => subById.get(id)).filter((sub): sub is Subscription => !!sub);
          if (!selected.length || !selected.every(useHome)) {
            parentPolicyRegexFilter = '(?!)';
            continue;
          }
          parentMembers.push(...selected.map(s => s.name));
          parentPolicyRegexFilter = resolveAppModeFilterRegex(
            policy, policyRef, policy.name, selected, member.filter, compiled, srRegex);
        } else {
          // Keep the pool at the original member position (Section 6.3).
          for (const subId of sources) {
            const sub = subById.get(subId);
            if (!sub) {
              warnings.push({
                severity: 'error',
                code: 'REF_DANGLING',
                message: `策略组「${policy.name}」筛选引用了不存在的订阅`,
                ref: policyRef,
              });
              continue;
            }

            if (!useHome(sub)) continue;
            const effectiveSubRegex = resolveAppModeFilterRegex(
              policy, policyRef, policy.name, [sub], member.filter, compiled, srRegex);
            // Manual selection and rotation have independent state.
            const poolKey = policy.type === 'url-test' || policy.type === 'fallback'
              ? JSON.stringify([sub.id, policy.type, effectiveSubRegex, hcFields]) : undefined;
            const previous = poolKey && sharedPools.get(poolKey);
            if (previous) {
              if (!parentMembers.includes(previous.name)) parentMembers.push(reuse(previous, policyRef));
              continue;
            }
            const subGroupName = allocSubgroupName('辅助 · ' + policySubgroupName(policy.name, sub.name));

            auxiliary.push({
              id: nextPgId(policyRef),
              name: subGroupName,
              type: policy.type,
              members: [sub.name],
              policyRegexFilter: effectiveSubRegex,
              ...hcFields,
              extraParams: { use: 'true' },
              enabled: true,
            });
            const info: ShadowrocketAuxiliaryGroup = {
              name: subGroupName, subscriptionName: sub.name, kind: 'pool',
              purpose: poolLabel(member.filter), usedBy: [policy.name],
            };
            auxiliaryGroups.push(info);
            if (poolKey) sharedPools.set(poolKey, info);
            parentMembers.push(subGroupName);
          }
        }
      } else if (member.kind === 'builtin') {
        parentMembers.push(member.name);
      } else if (member.kind === 'policy') {
        const target = policyById.get(member.policyId);
        if (target) {
          parentMembers.push(target.name);
        } else {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的子策略组`,
            ref: policyRef,
          });
        }
      } else if (member.kind === 'chain') {
        const target = chainById.get(member.chainId);
        if (target) {
          parentMembers.push(target.name);
        } else {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的链路`,
            ref: policyRef,
          });
        }
      } else if (member.kind === 'node') {
        const nodeName = exportName(member, policyRef);
        if (nodeName) {
          parentMembers.push(nodeName);
          if (nodeName === resolveNodeRefName(project, member.node)) addNodePoolItem({
            name: nodeName,
            region: inferRegionFromNodeName(nodeName),
            source: 'subscription',
          });
        } else {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的节点`,
            ref: policyRef,
          });
        }
      }
    }

    proxyGroups.push({
      id: nextPgId(policyRef),
      name: policy.name,
      comment: safeNote(policy.note) || undefined,
      type: policy.type,
      members: parentMembers,
      ...(parentPolicyRegexFilter ? { policyRegexFilter: parentPolicyRegexFilter } : {}),
      ...hcFields,
      extraParams: named ? { use: 'true' } : {},
      enabled: true,
    });
  }

  // Chain exit groups + proxy-via checklist items (Section 6.4 & 7.6)
  for (const chain of project.chains) {
    const chainRef: ModelRef = { kind: 'chain', id: chain.id };
    let landingNodeName: string | null = null;

    if (chain.landing.kind === 'sub') {
      const sub = subById.get(chain.landing.subscriptionId);
      if (!sub) {
        warnings.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `链路「${chain.name}」引用了不存在的落地订阅`,
          ref: chainRef,
        });
        continue;
      }
      homeIds.add(sub.id);
      landingNodeName = chain.landing.nodeName;
    } else {
      landingNodeName = resolveNodeRefName(project, chain.landing);
      if (!landingNodeName) {
        warnings.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `链路「${chain.name}」引用了不存在的手动落地节点`,
          ref: chainRef,
        });
        continue;
      }
    }

    const viaName = exportName(chain.via, chainRef);
    if (!viaName) {
      warnings.push({
        severity: 'error',
        code: 'REF_DANGLING',
        message: `链路「${chain.name}」找不到原来的前置，请重新选择中转节点或策略组。`,
        ref: chainRef,
      });
    }

    addNodePoolItem({
      name: landingNodeName,
      region: inferRegionFromNodeName(landingNodeName),
      source: 'subscription',
    });

    proxyGroups.push({
      id: nextPgId(chainRef),
      name: chain.name,
      comment: safeNote(chain.note) || undefined,
      type: 'select',
      members: [landingNodeName],
      extraParams: {},
      enabled: true,
    });

    if (viaName) {
      checklist.push({
        kind: 'proxy-via',
        landingNodeName,
        viaName,
      });
    }
  }

  // ---------- 5. [Rule] (Section 6.5) ----------
  const rules: RoutingRule[] = [];
  let ruleSeq = 1;
  const nextRuleId = (ref: ModelRef): string => {
    const id = `rule_${ruleSeq++}`;
    targetIdToRef.set(id, ref);
    return id;
  };

  for (const route of project.routes) {
    if (!route.enabled) continue;
    const routeRef: ModelRef = { kind: 'route', id: route.id };
    const exitName = exportName(route.target, routeRef);
    if (!exitName) {
      warnings.push({
        severity: 'error',
        code: 'REF_DANGLING',
        message: `分流「${route.name}」的出口已不存在，请重新选择出口。`,
        ref: routeRef,
      });
      continue;
    }
    if (route.target.kind === 'node' && route.target.node.kind === 'sub' && exitName === route.target.node.nodeName) {
      addNodePoolItem({
        name: exitName,
        region: inferRegionFromNodeName(exitName),
        source: 'subscription',
      });
    }

    const routeRules: RoutingRule[] = [];
    for (const match of route.matches) {
      if (match.kind === 'preset') {
        const lines = expandPresetShadowrocket(match.preset, exitName);
        for (const line of lines) {
          routeRules.push(parseRuleLineToRoutingRule(nextRuleId(routeRef), line));
        }
      } else if (match.kind === 'ruleset') {
        const entry = ruleSetById.get(match.ruleSetId);
        if (!entry) {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `分流「${route.name}」引用了不存在的规则集（${match.ruleSetId}）`,
            ref: routeRef,
          });
          continue;
        }
        if (!entry.shadowrocketUrl || !entry.shadowrocketUrl.trim()) {
          warnings.push({
            severity: 'error',
            code: 'RULESET_NO_TARGET_URL',
            message: `规则集「${entry.name}」缺少 Shadowrocket URL`,
            ref: { kind: 'ruleset', id: entry.id },
          });
          continue;
        }
        const pinRef = (entry as RuleSetEntry & { pin?: { ref?: string } }).pin?.ref;
        routeRules.push({
          id: nextRuleId(routeRef),
          type: 'RULE-SET',
          value: applyRuleSetPin(entry.shadowrocketUrl, pinRef),
          policy: exitName,
          options: match.noResolve ? ['no-resolve'] : [],
          enabled: true,
        });
      } else if (match.kind === 'rule') {
        const typeUpper = match.type.toUpperCase();
        if (MIHOMO_ONLY_RULE_TYPES.has(typeUpper)) {
          warnings.push({
            severity: 'warning',
            code: 'RULE_UNSUPPORTED_TARGET',
            message: `分流「${route.name}」中的规则 ${typeUpper},${match.value} 仅 Mihomo 支持，导出小火箭配置时已跳过`,
            ref: routeRef,
          });
          continue;
        }
        routeRules.push({
          id: nextRuleId(routeRef),
          type: typeUpper,
          value: match.value,
          policy: exitName,
          options: match.noResolve ? ['no-resolve'] : [],
          enabled: true,
        });
      } else if (match.kind === 'raw') {
        if (match.target === 'shadowrocket') {
          const line = match.line.trim();
          if (line) {
            const parsedRaw = parseRuleLineToRoutingRule(nextRuleId(routeRef), line);
            routeRules.push(parsedRaw);
          }
        }
      }
    }

    if (routeRules.length > 0) {
      const exceptionOf = (route as Route & { exceptionOf?: string }).exceptionOf;
      const parentRoute = exceptionOf ? routeById.get(exceptionOf) : undefined;
      const label = parentRoute
        ? `${route.name.trim()}（例外：${parentRoute.name.trim()}）`
        : route.name.trim();
      routeRules[0].comment = [safeNote(label), safeNote(route.note)].filter(Boolean).join('\n') || undefined;
    }
    rules.push(...routeRules);
  }

  const projectRef: ModelRef = { kind: 'project', id: project.id };
  const finalExitName = exportName(project.final, projectRef);
  if (finalExitName) {
    if (project.final.kind === 'node' && project.final.node.kind === 'sub' && finalExitName === project.final.node.nodeName) {
      addNodePoolItem({
        name: finalExitName,
        region: inferRegionFromNodeName(finalExitName),
        source: 'subscription',
      });
    }
    rules.push({
      id: nextRuleId(projectRef),
      type: 'FINAL',
      value: '',
      policy: finalExitName,
      options: [],
      enabled: true,
    });
  } else {
    warnings.push({
      severity: 'error',
      code: 'REF_DANGLING',
      message: '找不到原来的默认出口。未匹配规则的流量将直接连接（DIRECT）。',
      ref: projectRef,
    });
    rules.push({
      id: nextRuleId(projectRef),
      type: 'FINAL',
      value: '',
      policy: 'DIRECT',
      options: [],
      enabled: true,
    });
  }

  // ---------- 6. [Proxy] & passthrough.shadowrocket.sections (Section 6.3 & 6.6) ----------
  const extraSections: ExtraSection[] = [];
  if (manualProxyLines.length > 0) {
    extraSections.push({
      name: 'Proxy',
      lines: manualProxyLines,
    });
  }
  for (const sec of project.passthrough.shadowrocket?.sections ?? []) {
    extraSections.push({
      name: sec.name,
      lines: [...sec.lines],
    });
  }

  proxyGroups.push(...auxiliary);
  const srConfig: ShadowrocketConfig = {
    meta: {
      name: project.name,
      updatedAt: project.updatedAt,
    },
    headerComments: [],
    general,
    proxyGroups,
    rules,
    hosts: [],
    urlRewrites: [],
    headerRewrites: [],
    mitm: [],
    scripts: [],
    extraSections,
    nodePool,
  };

  // ---------- 7. Validate & map issues back to model refs (Section 6) ----------
  const validationIssues = validateShadowrocketConfig(srConfig);
  for (const vi of validationIssues) {
    warnings.push({
      severity: vi.severity,
      code: vi.code,
      message: vi.message,
      ...(vi.targetId && targetIdToRef.has(vi.targetId)
        ? { ref: targetIdToRef.get(vi.targetId) }
        : {}),
    });
  }

  // ---------- 8. Serialize & prepend meta header (Section 9) ----------
  const bodyConf = serializeShadowrocketConf(srConfig);
  const home = project.subscriptions.filter(s => homeIds.has(s.id));
  checklist.unshift(...home.map(s => ({ kind: 'add-subscription' as const, subscriptionName: s.name })));
  const exportProject = {
    ...project,
    subscriptions: project.subscriptions.map(({ shadowrocketGuardNames: _, ...sub }) => {
      const names = guardNames.get(sub.id);
      return {
        ...sub,
        ...(homeIds.has(sub.id) ? { shadowrocketMode: 'app' as const } : {}),
        ...(names?.size ? { shadowrocketGuardNames: [...names] } : {}),
      };
    }),
    policies: project.policies.map(policy => {
      const [member] = policy.members;
      if (policy.members.length !== 1 || member.kind !== 'filter' || member.filter.subscriptionIds.length < 2) return policy;
      const merged = namedPools.has(policy.id);
      if (!!member.filter.namedPool === merged) return policy;
      return { ...policy, members: [{ ...member, filter: { ...member.filter, namedPool: merged } }] };
    }),
  };
  const meta = encodeMetaHeader(exportProject, bodyConf);
  if (meta.warning) {
    warnings.push({
      severity: 'warning',
      code: 'META_TOO_LARGE',
      message: meta.warning,
      ref: projectRef,
    });
  }

  const conf = meta.line ? `${meta.line}\n${bodyConf}` : bodyConf;
  return { conf, checklist, warnings, auxiliaryGroups, auxiliaryGroupCount: auxiliaryGroups.length,
    unmergedAuxiliaryGroupCount: unmergedPools + originalExactKeys.size, homePools,
    automaticSubscriptions: [] };
}
