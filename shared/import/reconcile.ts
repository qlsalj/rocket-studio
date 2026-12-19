import { matchNodesByFilter } from '../compile/filters';
import { generateUuid } from '../model/defaults';
import { BUILTIN_POLICY_SET } from '../shadowrocket-spec';
import type {
  CachedNode,
  ExitRef,
  NodeFilter,
  NodeRef,
  Project,
  Subscription,
  SubscriptionKind,
  SubscriptionUserInfo,
} from '../model/types';

export interface IncomingSubscriptionData {
  id?: string;
  name: string;
  kind?: SubscriptionKind;
  userAgent?: string;
  nodes: CachedNode[];
  userInfo?: SubscriptionUserInfo;
  error?: string;
  fetchedAt?: string;
}

export interface RefreshReconciledData {
  nodes: CachedNode[];
  userInfo?: SubscriptionUserInfo;
  fetchedAt?: string;
}

export interface ReconcileResult {
  project: Project;
  savedSubscription: Subscription;
  matchedNames: string[];
  remainingUnmatchedNames: string[];
  placeholderRemoved: boolean;
}

export interface RemoveReconciledResult {
  project: Project;
  removedSubscription?: Subscription;
  restoredNodeNames: string[];
  remainingUnmatchedNames: string[];
  placeholderRestored: boolean;
}

function makeUniqueSubName(project: Project, desired: string, ignoreSubId?: string): string {
  const base = desired.trim() || '新订阅';
  const taken = new Set<string>([
    ...BUILTIN_POLICY_SET,
    ...project.subscriptions
      .filter((s) => s.id !== ignoreSubId)
      .map((s) => s.name.trim().toUpperCase()),
    ...project.policies.map((p) => p.name.trim().toUpperCase()),
    ...project.chains.map((c) => c.name.trim().toUpperCase()),
  ]);
  if (!taken.has(base.toUpperCase())) return base;
  let n = 2;
  while (taken.has(`${base} ${n}`.toUpperCase())) {
    n += 1;
  }
  return `${base} ${n}`;
}

function collectNodeRefNames(ref: NodeRef, subId: string, out: Set<string>): void {
  if (ref.kind === 'sub' && ref.subscriptionId === subId) {
    out.add(ref.nodeName);
  }
}

function collectExitRefNames(ref: ExitRef, subId: string, out: Set<string>): void {
  if (ref.kind === 'node') {
    collectNodeRefNames(ref.node, subId, out);
  }
}

/**
 * Returns all node names currently referenced under `placeholderSubId` across
 * policies, chains, routes, final, and the placeholder's cached node list.
 */
export function getPlaceholderReferencedNodeNames(
  project: Project,
  placeholderSubId: string,
): string[] {
  const names = new Set<string>();
  const sub = project.subscriptions.find((s) => s.id === placeholderSubId);
  for (const n of sub?.cache?.nodes ?? []) {
    if (n.name.trim()) names.add(n.name);
  }
  for (const p of project.policies) {
    for (const m of p.members) {
      if (m.kind === 'node') {
        collectNodeRefNames(m.node, placeholderSubId, names);
      }
    }
  }
  for (const c of project.chains) {
    collectNodeRefNames(c.landing, placeholderSubId, names);
    collectExitRefNames(c.via, placeholderSubId, names);
  }
  for (const r of project.routes) {
    collectExitRefNames(r.target, placeholderSubId, names);
  }
  collectExitRefNames(project.final, placeholderSubId, names);
  return [...names];
}

function hasAnyDirectNodeRef(project: Project, subId: string): boolean {
  for (const p of project.policies) {
    for (const m of p.members) {
      if (m.kind === 'node' && m.node.kind === 'sub' && m.node.subscriptionId === subId) {
        return true;
      }
    }
  }
  for (const c of project.chains) {
    if (c.landing.kind === 'sub' && c.landing.subscriptionId === subId) return true;
    if (c.via.kind === 'node' && c.via.node.kind === 'sub' && c.via.node.subscriptionId === subId) {
      return true;
    }
  }
  for (const r of project.routes) {
    if (
      r.target.kind === 'node' &&
      r.target.node.kind === 'sub' &&
      r.target.node.subscriptionId === subId
    ) {
      return true;
    }
  }
  if (
    project.final.kind === 'node' &&
    project.final.node.kind === 'sub' &&
    project.final.node.subscriptionId === subId
  ) {
    return true;
  }
  return false;
}

function rewriteNodeRef(
  ref: NodeRef,
  fromSubId: string,
  toSubId: string,
  matchedNameMap: Map<string, string>,
): NodeRef {
  if (ref.kind === 'sub' && ref.subscriptionId === fromSubId) {
    const resolvedName = matchedNameMap.get(ref.nodeName);
    if (resolvedName !== undefined) {
      return { kind: 'sub', subscriptionId: toSubId, nodeName: resolvedName };
    }
  }
  return ref;
}

function rewriteExitRef(
  ref: ExitRef,
  fromSubId: string,
  toSubId: string,
  matchedNameMap: Map<string, string>,
): ExitRef {
  if (ref.kind === 'node') {
    const nextNode = rewriteNodeRef(ref.node, fromSubId, toSubId, matchedNameMap);
    return nextNode === ref.node ? ref : { kind: 'node', node: nextNode };
  }
  return ref;
}

function filterMatchesIncomingSub(filter: NodeFilter, incomingSub: Subscription): boolean {
  const nodes = incomingSub.cache?.nodes ?? [];
  if (nodes.length === 0) return false;
  return matchNodesByFilter(nodes, filter).length > 0;
}

/**
 * Reconciles an imported placeholder subscription (e.g. "App 内订阅" created from a
 * Shadowrocket .conf) against a real fetched subscription.
 *
 * Supports both single-subscription and multi-subscription workflows:
 * - Single subscription matching 100% of referenced nodes (when `reusePlaceholderIfComplete`
 *   is true): updates the placeholder in place, keeping its ID and secret ref.
 * - Multi-subscription (partial match, 0 match, or subsequent subscriptions): creates a new
 *   real Subscription, rewires matching node references and filters to it, trims matched nodes
 *   from the placeholder, and removes the placeholder once all referenced nodes are claimed.
 */
export function reconcilePlaceholderSubscription(
  project: Project,
  placeholderSubId: string,
  incoming: IncomingSubscriptionData,
  options: { reusePlaceholderIfComplete?: boolean } = {},
): ReconcileResult {
  const now = incoming.fetchedAt ?? new Date().toISOString();
  const placeholder = project.subscriptions.find((s) => s.id === placeholderSubId);
  const incomingByTrimmed = new Map<string, CachedNode>();
  const incomingByUpper = new Map<string, CachedNode>();
  for (const n of incoming.nodes) {
    const key = n.name.trim();
    if (key && !incomingByTrimmed.has(key)) {
      incomingByTrimmed.set(key, n);
    }
    const upper = key.toUpperCase();
    if (upper && !incomingByUpper.has(upper)) {
      incomingByUpper.set(upper, n);
    }
  }

  // If the placeholder was already removed (e.g. user adds an extra sub), simply append as a new sub.
  if (!placeholder) {
    const newId = incoming.id ?? generateUuid();
    const newSub: Subscription = {
      id: newId,
      name: makeUniqueSubName(project, incoming.name),
      kind: incoming.kind ?? 'airport',
      urlSecretRef: `sub_${newId}_url`,
      userAgent: incoming.userAgent ?? 'clash.meta',
      updateIntervalHours: 24,
      shadowrocketMode: (incoming.kind ?? 'airport') === 'landing' ? 'app' : 'policy-path',
      cache: {
        fetchedAt: now,
        lastSuccessAt: incoming.error || !incoming.nodes.length ? null : now,
        nodes: incoming.nodes,
        ...(incoming.userInfo && Object.keys(incoming.userInfo).length > 0
          ? { userInfo: incoming.userInfo }
          : {}),
        ...(incoming.error ? { error: incoming.error } : {}),
      },
    };
    return {
      project: {
        ...project,
        updatedAt: now,
        subscriptions: [...project.subscriptions, newSub],
      },
      savedSubscription: newSub,
      matchedNames: [],
      remainingUnmatchedNames: [],
      placeholderRemoved: true,
    };
  }

  const referencedNames = getPlaceholderReferencedNodeNames(project, placeholderSubId);
  // Maps old placeholder nodeName -> canonical nodeName from the fetched subscription
  const matchedNameMap = new Map<string, string>();
  const matchedNames: string[] = [];
  const remainingUnmatchedNames: string[] = [];

  for (const name of referencedNames) {
    const match =
      incomingByTrimmed.get(name.trim()) ?? incomingByUpper.get(name.trim().toUpperCase());
    if (match) {
      matchedNameMap.set(name, match.name);
      matchedNames.push(name);
    } else {
      remainingUnmatchedNames.push(name);
    }
  }

  // Single-subscription 100% match fast path
  if (
    options.reusePlaceholderIfComplete &&
    referencedNames.length > 0 &&
    remainingUnmatchedNames.length === 0
  ) {
    const shouldRename =
      placeholder.name.trim() === 'App 内订阅' || placeholder.name.trim().startsWith('订阅');
    const updatedName = shouldRename
      ? makeUniqueSubName(project, incoming.name, placeholder.id)
      : placeholder.name;

    const updatedSub: Subscription = {
      ...placeholder,
      name: updatedName,
      kind: incoming.kind ?? placeholder.kind,
      userAgent: incoming.userAgent ?? placeholder.userAgent ?? 'clash.meta',
      cache: {
        fetchedAt: now,
        lastSuccessAt: incoming.error || !incoming.nodes.length ? null : now,
        nodes: incoming.nodes.length > 0 ? incoming.nodes : (placeholder.cache?.nodes ?? []),
        ...(incoming.userInfo && Object.keys(incoming.userInfo).length > 0
          ? { userInfo: incoming.userInfo }
          : {}),
      },
    };

    const hasCaseRenames = [...matchedNameMap.entries()].some(([oldN, newN]) => oldN !== newN);
    const nextPolicies = hasCaseRenames
      ? project.policies.map((p) => ({
          ...p,
          members: p.members.map((m) => {
            if (m.kind === 'node') {
              const nextNode = rewriteNodeRef(m.node, placeholderSubId, placeholder.id, matchedNameMap);
              return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
            }
            return m;
          }),
        }))
      : project.policies;
    const nextChains = hasCaseRenames
      ? project.chains.map((c) => ({
          ...c,
          landing: rewriteNodeRef(c.landing, placeholderSubId, placeholder.id, matchedNameMap),
          via: rewriteExitRef(c.via, placeholderSubId, placeholder.id, matchedNameMap),
        }))
      : project.chains;
    const nextRoutes = hasCaseRenames
      ? project.routes.map((r) => ({
          ...r,
          target: rewriteExitRef(r.target, placeholderSubId, placeholder.id, matchedNameMap),
        }))
      : project.routes;
    const nextFinal = hasCaseRenames
      ? rewriteExitRef(project.final, placeholderSubId, placeholder.id, matchedNameMap)
      : project.final;

    return {
      project: {
        ...project,
        updatedAt: now,
        subscriptions: project.subscriptions.map((s) => (s.id === placeholder.id ? updatedSub : s)),
        policies: nextPolicies,
        chains: nextChains,
        routes: nextRoutes,
        final: nextFinal,
      },
      savedSubscription: updatedSub,
      matchedNames,
      remainingUnmatchedNames: [],
      placeholderRemoved: false,
    };
  }

  // Multi-subscription / partial / regex-only path: create a real Subscription and rewire matches
  const newId = incoming.id ?? generateUuid();
  const newKind = incoming.kind ?? placeholder.kind ?? 'airport';
  const shouldRemovePlaceholder = referencedNames.length > 0 && remainingUnmatchedNames.length === 0;
  const newSub: Subscription = {
    id: newId,
    name: makeUniqueSubName(
      project,
      incoming.name,
      shouldRemovePlaceholder ? placeholder.id : undefined,
    ),
    kind: newKind,
    urlSecretRef: `sub_${newId}_url`,
    userAgent: incoming.userAgent ?? placeholder.userAgent ?? 'clash.meta',
    updateIntervalHours: placeholder.updateIntervalHours || 24,
    shadowrocketMode: newKind === 'landing' ? 'app' : 'policy-path',
    cache: {
      fetchedAt: now,
      lastSuccessAt: incoming.error || !incoming.nodes.length ? null : now,
      nodes: incoming.nodes,
      ...(incoming.userInfo && Object.keys(incoming.userInfo).length > 0
        ? { userInfo: incoming.userInfo }
        : {}),
      ...(incoming.error ? { error: incoming.error } : {}),
    },
  };

  const fetchFailedWithNoNodes = Boolean(incoming.error) && incoming.nodes.length === 0;

  const rewriteFilter = (filter: NodeFilter): NodeFilter => {
    if (!filter.subscriptionIds.includes(placeholderSubId)) return filter;
    const includeNew =
      !fetchFailedWithNoNodes &&
      (referencedNames.length === 0 ||
        matchedNameMap.size > 0 ||
        filterMatchesIncomingSub(filter, newSub));
    let nextIds = includeNew && !filter.subscriptionIds.includes(newSub.id)
      ? [...filter.subscriptionIds, newSub.id]
      : [...filter.subscriptionIds];
    if (shouldRemovePlaceholder) {
      const withoutPlaceholder = nextIds.filter((id) => id !== placeholderSubId);
      if (withoutPlaceholder.length > 0) {
        nextIds = withoutPlaceholder;
      }
    }
    return { ...filter, subscriptionIds: nextIds };
  };

  const nextPolicies = project.policies.map((p) => ({
    ...p,
    members: p.members.map((m) => {
      if (m.kind === 'node') {
        const nextNode = rewriteNodeRef(m.node, placeholderSubId, newSub.id, matchedNameMap);
        return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
      }
      if (m.kind === 'filter') {
        return { kind: 'filter' as const, filter: rewriteFilter(m.filter) };
      }
      return m;
    }),
  }));

  const nextChains = project.chains.map((c) => ({
    ...c,
    landing: rewriteNodeRef(c.landing, placeholderSubId, newSub.id, matchedNameMap),
    via: rewriteExitRef(c.via, placeholderSubId, newSub.id, matchedNameMap),
  }));

  const nextRoutes = project.routes.map((r) => ({
    ...r,
    target: rewriteExitRef(r.target, placeholderSubId, newSub.id, matchedNameMap),
  }));

  const nextFinal = rewriteExitRef(project.final, placeholderSubId, newSub.id, matchedNameMap);

  const remainingCachedNodes = (placeholder.cache?.nodes ?? []).filter(
    (n) => !matchedNameMap.has(n.name),
  );

  let nextSubscriptions: Subscription[];
  let placeholderRemoved = false;

  if (shouldRemovePlaceholder) {
    nextSubscriptions = [
      ...project.subscriptions.filter((s) => s.id !== placeholderSubId),
      newSub,
    ];
    placeholderRemoved = true;
  } else {
    nextSubscriptions = [
      ...project.subscriptions.map((s) =>
        s.id === placeholderSubId
          ? {
              ...s,
              cache: {
                ...s.cache,
                fetchedAt: s.cache?.fetchedAt ?? now,
                nodes: remainingCachedNodes,
                ...(s.cache?.userInfo ? { userInfo: s.cache.userInfo } : {}),
              },
            }
          : s,
      ),
      newSub,
    ];
  }

  return {
    project: {
      ...project,
      updatedAt: now,
      subscriptions: nextSubscriptions,
      policies: nextPolicies,
      chains: nextChains,
      routes: nextRoutes,
      final: nextFinal,
    },
    savedSubscription: newSub,
    matchedNames,
    remainingUnmatchedNames,
    placeholderRemoved,
  };
}

/**
 * When the user finishes import confirmation after adding one or more real
 * subscriptions for a regex-only placeholder (no direct node references left),
 * remove the empty ghost placeholder cleanly.
 */
export function cleanupEmptyPlaceholderSubscription(
  project: Project,
  placeholderSubId: string,
): Project {
  const placeholder = project.subscriptions.find((s) => s.id === placeholderSubId);
  if (!placeholder) return project;
  if ((placeholder.cache?.nodes?.length ?? 0) > 0) return project;
  if (hasAnyDirectNodeRef(project, placeholderSubId)) return project;

  // Verify every filter referencing placeholderSubId has at least one other real subscription
  for (const p of project.policies) {
    for (const m of p.members) {
      if (m.kind === 'filter' && m.filter.subscriptionIds.includes(placeholderSubId)) {
        const others = m.filter.subscriptionIds.filter((id) => id !== placeholderSubId);
        if (others.length === 0) return project;
      }
    }
  }

  return {
    ...project,
    updatedAt: new Date().toISOString(),
    subscriptions: project.subscriptions.filter((s) => s.id !== placeholderSubId),
    policies: project.policies.map((p) => ({
      ...p,
      members: p.members.map((m) =>
        m.kind === 'filter' && m.filter.subscriptionIds.includes(placeholderSubId)
          ? {
              kind: 'filter' as const,
              filter: {
                ...m.filter,
                subscriptionIds: m.filter.subscriptionIds.filter((id) => id !== placeholderSubId),
              },
            }
          : m,
      ),
    })),
  };
}

/**
 * Refreshes an already-added subscription in place (e.g. retrying a failed fetch or
 * refreshing a previously fetched one during import confirmation) and reconciles any
 * remaining unclaimed placeholder nodes against the freshly fetched node list.
 */
export function refreshReconciledSubscription(
  project: Project,
  placeholderSubId: string,
  targetSubId: string,
  incoming: RefreshReconciledData,
): ReconcileResult | null {
  const targetSub = project.subscriptions.find((s) => s.id === targetSubId);
  if (!targetSub) return null;

  const now = incoming.fetchedAt ?? new Date().toISOString();
  const incomingByTrimmed = new Map<string, CachedNode>();
  const incomingByUpper = new Map<string, CachedNode>();
  for (const n of incoming.nodes) {
    const key = n.name.trim();
    if (key && !incomingByTrimmed.has(key)) {
      incomingByTrimmed.set(key, n);
    }
    const upper = key.toUpperCase();
    if (upper && !incomingByUpper.has(upper)) {
      incomingByUpper.set(upper, n);
    }
  }

  const updatedTargetSub: Subscription = {
    ...targetSub,
    cache: {
      fetchedAt: now,
      lastSuccessAt: now,
      nodes: incoming.nodes,
      ...(incoming.userInfo && Object.keys(incoming.userInfo).length > 0
        ? { userInfo: incoming.userInfo }
        : {}),
    },
  };

  // Reused-placeholder case (targetSubId === placeholderSubId)
  if (targetSubId === placeholderSubId) {
    const referencedNames = getPlaceholderReferencedNodeNames(project, targetSubId);
    const matchedNameMap = new Map<string, string>();
    const matchedNames: string[] = [];
    for (const name of referencedNames) {
      const match =
        incomingByTrimmed.get(name.trim()) ?? incomingByUpper.get(name.trim().toUpperCase());
      if (match) {
        matchedNameMap.set(name, match.name);
        matchedNames.push(name);
      }
    }
    const hasCaseRenames = [...matchedNameMap.entries()].some(([oldN, newN]) => oldN !== newN);
    const nextPolicies = hasCaseRenames
      ? project.policies.map((p) => ({
          ...p,
          members: p.members.map((m) => {
            if (m.kind === 'node') {
              const nextNode = rewriteNodeRef(m.node, targetSubId, targetSubId, matchedNameMap);
              return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
            }
            return m;
          }),
        }))
      : project.policies;
    const nextChains = hasCaseRenames
      ? project.chains.map((c) => ({
          ...c,
          landing: rewriteNodeRef(c.landing, targetSubId, targetSubId, matchedNameMap),
          via: rewriteExitRef(c.via, targetSubId, targetSubId, matchedNameMap),
        }))
      : project.chains;
    const nextRoutes = hasCaseRenames
      ? project.routes.map((r) => ({
          ...r,
          target: rewriteExitRef(r.target, targetSubId, targetSubId, matchedNameMap),
        }))
      : project.routes;
    const nextFinal = hasCaseRenames
      ? rewriteExitRef(project.final, targetSubId, targetSubId, matchedNameMap)
      : project.final;

    return {
      project: {
        ...project,
        updatedAt: now,
        subscriptions: project.subscriptions.map((s) =>
          s.id === targetSubId ? updatedTargetSub : s,
        ),
        policies: nextPolicies,
        chains: nextChains,
        routes: nextRoutes,
        final: nextFinal,
      },
      savedSubscription: updatedTargetSub,
      matchedNames,
      remainingUnmatchedNames: [],
      placeholderRemoved: false,
    };
  }

  const placeholder = project.subscriptions.find((s) => s.id === placeholderSubId);
  if (!placeholder) {
    return {
      project: {
        ...project,
        updatedAt: now,
        subscriptions: project.subscriptions.map((s) =>
          s.id === targetSubId ? updatedTargetSub : s,
        ),
      },
      savedSubscription: updatedTargetSub,
      matchedNames: [],
      remainingUnmatchedNames: [],
      placeholderRemoved: true,
    };
  }

  const referencedNames = getPlaceholderReferencedNodeNames(project, placeholderSubId);
  const matchedNameMap = new Map<string, string>();
  const matchedNames: string[] = [];
  const remainingUnmatchedNames: string[] = [];

  for (const name of referencedNames) {
    const match =
      incomingByTrimmed.get(name.trim()) ?? incomingByUpper.get(name.trim().toUpperCase());
    if (match) {
      matchedNameMap.set(name, match.name);
      matchedNames.push(name);
    } else {
      remainingUnmatchedNames.push(name);
    }
  }

  const shouldRemovePlaceholder = referencedNames.length > 0 && remainingUnmatchedNames.length === 0;

  const rewriteFilter = (filter: NodeFilter): NodeFilter => {
    if (!filter.subscriptionIds.includes(placeholderSubId)) return filter;
    const includeTarget =
      referencedNames.length === 0 ||
      matchedNameMap.size > 0 ||
      filterMatchesIncomingSub(filter, updatedTargetSub);
    let nextIds =
      includeTarget && !filter.subscriptionIds.includes(targetSubId)
        ? [...filter.subscriptionIds, targetSubId]
        : [...filter.subscriptionIds];
    if (shouldRemovePlaceholder) {
      const withoutPlaceholder = nextIds.filter((id) => id !== placeholderSubId);
      if (withoutPlaceholder.length > 0) {
        nextIds = withoutPlaceholder;
      }
    }
    return { ...filter, subscriptionIds: nextIds };
  };

  const nextPolicies = project.policies.map((p) => ({
    ...p,
    members: p.members.map((m) => {
      if (m.kind === 'node') {
        const nextNode = rewriteNodeRef(m.node, placeholderSubId, targetSubId, matchedNameMap);
        return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
      }
      if (m.kind === 'filter') {
        return { kind: 'filter' as const, filter: rewriteFilter(m.filter) };
      }
      return m;
    }),
  }));

  const nextChains = project.chains.map((c) => ({
    ...c,
    landing: rewriteNodeRef(c.landing, placeholderSubId, targetSubId, matchedNameMap),
    via: rewriteExitRef(c.via, placeholderSubId, targetSubId, matchedNameMap),
  }));

  const nextRoutes = project.routes.map((r) => ({
    ...r,
    target: rewriteExitRef(r.target, placeholderSubId, targetSubId, matchedNameMap),
  }));

  const nextFinal = rewriteExitRef(project.final, placeholderSubId, targetSubId, matchedNameMap);

  const remainingCachedNodes = (placeholder.cache?.nodes ?? []).filter(
    (n) => !matchedNameMap.has(n.name),
  );

  const nextSubscriptions = shouldRemovePlaceholder
    ? project.subscriptions
        .filter((s) => s.id !== placeholderSubId)
        .map((s) => (s.id === targetSubId ? updatedTargetSub : s))
    : project.subscriptions.map((s) => {
        if (s.id === targetSubId) return updatedTargetSub;
        if (s.id === placeholderSubId) {
          return {
            ...s,
            cache: {
              ...s.cache,
              fetchedAt: s.cache?.fetchedAt ?? now,
              nodes: remainingCachedNodes,
              ...(s.cache?.userInfo ? { userInfo: s.cache.userInfo } : {}),
            },
          };
        }
        return s;
      });

  return {
    project: {
      ...project,
      updatedAt: now,
      subscriptions: nextSubscriptions,
      policies: nextPolicies,
      chains: nextChains,
      routes: nextRoutes,
      final: nextFinal,
    },
    savedSubscription: updatedTargetSub,
    matchedNames,
    remainingUnmatchedNames,
    placeholderRemoved: shouldRemovePlaceholder,
  };
}

/**
 * Removes a subscription added during import confirmation (whether its fetch failed
 * or succeeded) and cleanly reverts any node/filter references back to the placeholder
 * subscription, restoring the placeholder if it had already been removed.
 */
export function removeReconciledSubscription(
  project: Project,
  placeholderSubId: string,
  targetSubId: string,
  originalPlaceholder?: Subscription,
  options: { restorePlaceholderIfNoneLeft?: boolean } = {},
): RemoveReconciledResult {
  const targetSub = project.subscriptions.find((s) => s.id === targetSubId);
  if (!targetSub) {
    const hasPlaceholder = project.subscriptions.some((s) => s.id === placeholderSubId);
    return {
      project,
      restoredNodeNames: [],
      remainingUnmatchedNames: hasPlaceholder
        ? getPlaceholderReferencedNodeNames(project, placeholderSubId)
        : [],
      placeholderRestored: false,
    };
  }

  const now = new Date().toISOString();
  const originalNameByUpper = new Map<string, string>();
  const originalNodeByName = new Map<string, CachedNode>();
  for (const n of originalPlaceholder?.cache?.nodes ?? []) {
    const trimmed = n.name.trim();
    if (trimmed) {
      originalNodeByName.set(n.name, n);
      const upper = trimmed.toUpperCase();
      if (!originalNameByUpper.has(upper)) {
        originalNameByUpper.set(upper, n.name);
      }
    }
  }

  const canonicalOriginalName = (name: string): string =>
    originalNameByUpper.get(name.trim().toUpperCase()) ?? name;

  // Reused-placeholder fast path: restore the placeholder subscription to its original state.
  if (targetSubId === placeholderSubId && originalPlaceholder) {
    const restoredPlaceholder: Subscription = {
      ...originalPlaceholder,
      cache: originalPlaceholder.cache
        ? {
            ...originalPlaceholder.cache,
            nodes: originalPlaceholder.cache.nodes.map((n) => ({ ...n })),
          }
        : undefined,
    };

    const restoreCase = (ref: NodeRef): NodeRef => {
      if (ref.kind === 'sub' && ref.subscriptionId === placeholderSubId) {
        const orig = canonicalOriginalName(ref.nodeName);
        return orig === ref.nodeName ? ref : { ...ref, nodeName: orig };
      }
      return ref;
    };
    const restoreExitCase = (ref: ExitRef): ExitRef => {
      if (ref.kind === 'node') {
        const nextNode = restoreCase(ref.node);
        return nextNode === ref.node ? ref : { kind: 'node', node: nextNode };
      }
      return ref;
    };

    const nextProject: Project = {
      ...project,
      updatedAt: now,
      subscriptions: project.subscriptions.map((s) =>
        s.id === placeholderSubId ? restoredPlaceholder : s,
      ),
      policies: project.policies.map((p) => ({
        ...p,
        members: p.members.map((m) => {
          if (m.kind === 'node') {
            const nextNode = restoreCase(m.node);
            return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
          }
          return m;
        }),
      })),
      chains: project.chains.map((c) => ({
        ...c,
        landing: restoreCase(c.landing),
        via: restoreExitCase(c.via),
      })),
      routes: project.routes.map((r) => ({
        ...r,
        target: restoreExitCase(r.target),
      })),
      final: restoreExitCase(project.final),
    };

    const remaining = getPlaceholderReferencedNodeNames(nextProject, placeholderSubId);
    return {
      project: nextProject,
      removedSubscription: targetSub,
      restoredNodeNames: remaining,
      remainingUnmatchedNames: remaining,
      placeholderRestored: true,
    };
  }

  // Separate subscription path: rewire any refs from targetSubId back to placeholderSubId
  const restoredSet = new Set<string>();
  const revertNodeRef = (ref: NodeRef): NodeRef => {
    if (ref.kind === 'sub' && ref.subscriptionId === targetSubId) {
      const restoredName = canonicalOriginalName(ref.nodeName);
      restoredSet.add(restoredName);
      return { kind: 'sub', subscriptionId: placeholderSubId, nodeName: restoredName };
    }
    return ref;
  };
  const revertExitRef = (ref: ExitRef): ExitRef => {
    if (ref.kind === 'node') {
      const nextNode = revertNodeRef(ref.node);
      return nextNode === ref.node ? ref : { kind: 'node', node: nextNode };
    }
    return ref;
  };

  // First pass: rewire direct node refs so we know whether any nodes were returned to placeholder
  const policiesWithNodesReverted = project.policies.map((p) => ({
    ...p,
    members: p.members.map((m) => {
      if (m.kind === 'node') {
        const nextNode = revertNodeRef(m.node);
        return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
      }
      return m;
    }),
  }));
  const nextChains = project.chains.map((c) => ({
    ...c,
    landing: revertNodeRef(c.landing),
    via: revertExitRef(c.via),
  }));
  const nextRoutes = project.routes.map((r) => ({
    ...r,
    target: revertExitRef(r.target),
  }));
  const nextFinal = revertExitRef(project.final);

  const restoredNodeNames = [...restoredSet];

  // Second pass: remove targetSubId from filter subscriptionIds, restoring placeholderSubId when needed
  let anyFilterNeedsPlaceholder = false;
  const nextPolicies = policiesWithNodesReverted.map((p) => ({
    ...p,
    members: p.members.map((m) => {
      if (m.kind !== 'filter') return m;
      if (!m.filter.subscriptionIds.includes(targetSubId)) {
        if (m.filter.subscriptionIds.includes(placeholderSubId)) {
          anyFilterNeedsPlaceholder = true;
        }
        return m;
      }
      const nextIds = m.filter.subscriptionIds.filter((id) => id !== targetSubId);
      const shouldAddPlaceholder =
        Boolean(originalPlaceholder) &&
        !nextIds.includes(placeholderSubId) &&
        (nextIds.length === 0 ||
          restoredNodeNames.length > 0 ||
          Boolean(options.restorePlaceholderIfNoneLeft));
      if (shouldAddPlaceholder) {
        nextIds.unshift(placeholderSubId);
      }
      if (nextIds.includes(placeholderSubId)) {
        anyFilterNeedsPlaceholder = true;
      }
      return {
        kind: 'filter' as const,
        filter: { ...m.filter, subscriptionIds: nextIds },
      };
    }),
  }));

  const existingPlaceholder = project.subscriptions.find((s) => s.id === placeholderSubId);
  const subsWithoutTarget = project.subscriptions.filter((s) => s.id !== targetSubId);
  let nextSubscriptions: Subscription[];
  let placeholderRestored = false;

  const mergeRestoredNodes = (currentNodes: CachedNode[]): CachedNode[] => {
    const existingNames = new Set(currentNodes.map((n) => n.name));
    const additions: CachedNode[] = [];
    for (const name of restoredNodeNames) {
      if (!existingNames.has(name)) {
        existingNames.add(name);
        additions.push(originalNodeByName.get(name) ?? { name, type: 'unknown' });
      }
    }
    if (additions.length === 0) return currentNodes;
    // Preserve original ordering from originalPlaceholder where available
    if (originalPlaceholder?.cache?.nodes?.length) {
      const byName = new Map<string, CachedNode>();
      for (const n of [...currentNodes, ...additions]) {
        byName.set(n.name, n);
      }
      const ordered: CachedNode[] = [];
      for (const orig of originalPlaceholder.cache.nodes) {
        const hit = byName.get(orig.name);
        if (hit) {
          ordered.push(hit);
          byName.delete(orig.name);
        }
      }
      for (const leftover of byName.values()) {
        ordered.push(leftover);
      }
      return ordered;
    }
    return [...currentNodes, ...additions];
  };

  if (existingPlaceholder) {
    nextSubscriptions = subsWithoutTarget.map((s) => {
      if (s.id !== placeholderSubId || restoredNodeNames.length === 0) return s;
      return {
        ...s,
        cache: {
          ...s.cache,
          fetchedAt: s.cache?.fetchedAt ?? now,
          nodes: mergeRestoredNodes(s.cache?.nodes ?? []),
          ...(s.cache?.userInfo ? { userInfo: s.cache.userInfo } : {}),
        },
      };
    });
  } else if (
    originalPlaceholder &&
    (restoredNodeNames.length > 0 ||
      anyFilterNeedsPlaceholder ||
      Boolean(options.restorePlaceholderIfNoneLeft))
  ) {
    const restoredNodes =
      restoredNodeNames.length > 0
        ? mergeRestoredNodes([])
        : (originalPlaceholder.cache?.nodes ?? []).map((n) => ({ ...n }));
    const restoredPlaceholder: Subscription = {
      ...originalPlaceholder,
      cache: {
        ...originalPlaceholder.cache,
        fetchedAt: originalPlaceholder.cache?.fetchedAt ?? now,
        nodes: restoredNodes,
        ...(originalPlaceholder.cache?.userInfo
          ? { userInfo: originalPlaceholder.cache.userInfo }
          : {}),
      },
    };
    nextSubscriptions = [restoredPlaceholder, ...subsWithoutTarget];
    placeholderRestored = true;
  } else {
    nextSubscriptions = subsWithoutTarget;
  }

  const nextProject: Project = {
    ...project,
    updatedAt: now,
    subscriptions: nextSubscriptions,
    policies: nextPolicies,
    chains: nextChains,
    routes: nextRoutes,
    final: nextFinal,
  };

  const hasPlaceholderAfter = nextSubscriptions.some((s) => s.id === placeholderSubId);
  return {
    project: nextProject,
    removedSubscription: targetSub,
    restoredNodeNames,
    remainingUnmatchedNames: hasPlaceholderAfter
      ? getPlaceholderReferencedNodeNames(nextProject, placeholderSubId)
      : [],
    placeholderRestored,
  };
}

export interface PlaceholderMergeCandidate {
  subscriptionId: string;
  subscriptionName: string;
  matchedCount: number;
  totalReferencedCount: number;
  isCompleteMatch: boolean;
}

export interface MergePlaceholderResult {
  project: Project;
  matchedNames: string[];
  remainingUnmatchedNames: string[];
  placeholderRemoved: boolean;
}

export interface AutoReconcileResult {
  project: Project;
  totalMatched: number;
  removedPlaceholderIds: string[];
  removedPlaceholderNames: string[];
  remainingUnmatchedByPlaceholder: Record<string, number>;
}

/**
 * Identifies an unlinked placeholder subscription created by importing a Shadowrocket .conf
 * (no URL saved in keychain, `shadowrocketMode === 'app'`, and either all cached nodes are
 * synthesized `type: 'unknown'` placeholders or the placeholder is empty & named `App 内订阅*`).
 */
export function isUnlinkedPlaceholderSubscription(
  sub: Subscription,
  secrets: Record<string, string>,
): boolean {
  if (secrets[sub.urlSecretRef]?.trim()) return false;
  if (sub.shadowrocketMode !== 'app') return false;
  const nodes = sub.cache?.nodes ?? [];
  if (nodes.length > 0) {
    return nodes.every((n) => n.type === 'unknown');
  }
  return sub.name.trim().startsWith('App 内订阅');
}

/** Only a name-only App import may be exported as bare references.
 * A successful refresh or a failed cache needs the usual source safeguards. */
export function isBareAppSubscription(sub: Subscription, secrets: Record<string, string>): boolean {
  return isUnlinkedPlaceholderSubscription(sub, secrets) && !sub.cache?.lastSuccessAt && !sub.cache?.error;
}

/**
 * Finds real subscriptions in `project` whose cached nodes match referenced nodes of an
 * unlinked placeholder subscription, sorted by match count descending.
 */
export function findPlaceholderMergeCandidates(
  project: Project,
  placeholderSubId: string,
  secrets: Record<string, string>,
): PlaceholderMergeCandidate[] {
  const placeholder = project.subscriptions.find((s) => s.id === placeholderSubId);
  if (!placeholder || !isUnlinkedPlaceholderSubscription(placeholder, secrets)) return [];

  const referencedNames = getPlaceholderReferencedNodeNames(project, placeholderSubId);
  const candidates: PlaceholderMergeCandidate[] = [];

  for (const sub of project.subscriptions) {
    if (sub.id === placeholderSubId) continue;
    if (isUnlinkedPlaceholderSubscription(sub, secrets)) continue;
    const nodes = sub.cache?.nodes ?? [];
    if (nodes.length === 0) continue;

    if (referencedNames.length === 0) {
      candidates.push({
        subscriptionId: sub.id,
        subscriptionName: sub.name,
        matchedCount: 0,
        totalReferencedCount: 0,
        isCompleteMatch: true,
      });
      continue;
    }

    const trimmedSet = new Set<string>();
    const upperSet = new Set<string>();
    for (const n of nodes) {
      const k = n.name.trim();
      if (!k) continue;
      trimmedSet.add(k);
      upperSet.add(k.toUpperCase());
    }

    let matchedCount = 0;
    for (const refName of referencedNames) {
      const k = refName.trim();
      if (trimmedSet.has(k) || upperSet.has(k.toUpperCase())) {
        matchedCount += 1;
      }
    }

    if (matchedCount > 0) {
      candidates.push({
        subscriptionId: sub.id,
        subscriptionName: sub.name,
        matchedCount,
        totalReferencedCount: referencedNames.length,
        isCompleteMatch: matchedCount === referencedNames.length,
      });
    }
  }

  candidates.sort((a, b) => b.matchedCount - a.matchedCount);
  return candidates;
}

/**
 * Merges matching node/filter references from `placeholderSubId` into an existing real
 * subscription `targetSubId` using `targetSubId`'s cached node list. Removes the placeholder
 * once all its referenced nodes are claimed (or when `allowRegexOnly` is true for a
 * regex-only placeholder).
 */
export function mergePlaceholderIntoSubscription(
  project: Project,
  placeholderSubId: string,
  targetSubId: string,
  options: { allowRegexOnly?: boolean } = {},
): MergePlaceholderResult {
  const placeholder = project.subscriptions.find((s) => s.id === placeholderSubId);
  const targetSub = project.subscriptions.find((s) => s.id === targetSubId);
  if (!placeholder || !targetSub || placeholderSubId === targetSubId) {
    return {
      project,
      matchedNames: [],
      remainingUnmatchedNames: placeholder
        ? getPlaceholderReferencedNodeNames(project, placeholderSubId)
        : [],
      placeholderRemoved: false,
    };
  }

  const targetNodes = targetSub.cache?.nodes ?? [];
  const referencedNames = getPlaceholderReferencedNodeNames(project, placeholderSubId);

  if (referencedNames.length === 0 && !options.allowRegexOnly) {
    return {
      project,
      matchedNames: [],
      remainingUnmatchedNames: [],
      placeholderRemoved: false,
    };
  }

  const targetByTrimmed = new Map<string, CachedNode>();
  const targetByUpper = new Map<string, CachedNode>();
  for (const n of targetNodes) {
    const k = n.name.trim();
    if (k && !targetByTrimmed.has(k)) targetByTrimmed.set(k, n);
    const u = k.toUpperCase();
    if (u && !targetByUpper.has(u)) targetByUpper.set(u, n);
  }

  const matchedNameMap = new Map<string, string>();
  const matchedNames: string[] = [];
  const remainingUnmatchedNames: string[] = [];
  for (const name of referencedNames) {
    const match =
      targetByTrimmed.get(name.trim()) ?? targetByUpper.get(name.trim().toUpperCase());
    if (match) {
      matchedNameMap.set(name, match.name);
      matchedNames.push(name);
    } else {
      remainingUnmatchedNames.push(name);
    }
  }

  if (referencedNames.length > 0 && matchedNames.length === 0) {
    return {
      project,
      matchedNames: [],
      remainingUnmatchedNames,
      placeholderRemoved: false,
    };
  }

  const now = new Date().toISOString();
  const shouldRemovePlaceholder =
    referencedNames.length > 0
      ? remainingUnmatchedNames.length === 0
      : Boolean(options.allowRegexOnly);

  const rewriteFilter = (filter: NodeFilter): NodeFilter => {
    if (!filter.subscriptionIds.includes(placeholderSubId)) return filter;
    const includeTarget =
      referencedNames.length === 0 ||
      matchedNameMap.size > 0 ||
      filterMatchesIncomingSub(filter, targetSub);
    let nextIds =
      includeTarget && !filter.subscriptionIds.includes(targetSubId)
        ? [...filter.subscriptionIds, targetSubId]
        : [...filter.subscriptionIds];
    if (shouldRemovePlaceholder) {
      const withoutPlaceholder = nextIds.filter((id) => id !== placeholderSubId);
      if (withoutPlaceholder.length > 0) {
        nextIds = withoutPlaceholder;
      }
    }
    return { ...filter, subscriptionIds: nextIds };
  };

  const nextPolicies = project.policies.map((p) => ({
    ...p,
    members: p.members.map((m) => {
      if (m.kind === 'node') {
        const nextNode = rewriteNodeRef(m.node, placeholderSubId, targetSubId, matchedNameMap);
        return nextNode === m.node ? m : { kind: 'node' as const, node: nextNode };
      }
      if (m.kind === 'filter') {
        return { kind: 'filter' as const, filter: rewriteFilter(m.filter) };
      }
      return m;
    }),
  }));

  const nextChains = project.chains.map((c) => ({
    ...c,
    landing: rewriteNodeRef(c.landing, placeholderSubId, targetSubId, matchedNameMap),
    via: rewriteExitRef(c.via, placeholderSubId, targetSubId, matchedNameMap),
  }));

  const nextRoutes = project.routes.map((r) => ({
    ...r,
    target: rewriteExitRef(r.target, placeholderSubId, targetSubId, matchedNameMap),
  }));

  const nextFinal = rewriteExitRef(project.final, placeholderSubId, targetSubId, matchedNameMap);

  const remainingCachedNodes = (placeholder.cache?.nodes ?? []).filter(
    (n) => !matchedNameMap.has(n.name),
  );

  const nextSubscriptions = shouldRemovePlaceholder
    ? project.subscriptions.filter((s) => s.id !== placeholderSubId)
    : project.subscriptions.map((s) =>
        s.id === placeholderSubId
          ? {
              ...s,
              cache: {
                ...s.cache,
                fetchedAt: s.cache?.fetchedAt ?? now,
                nodes: remainingCachedNodes,
                ...(s.cache?.userInfo ? { userInfo: s.cache.userInfo } : {}),
              },
            }
          : s,
      );

  // If custom overview boards listed the removed placeholder card, swap it to the target sub
  let nextLayout = project.layout;
  if (shouldRemovePlaceholder && project.layout?.overview?.boards?.length) {
    const oldKey = `sub:${placeholderSubId}`;
    const newKey = `sub:${targetSubId}`;
    const nextBoards = project.layout.overview.boards.map((b) => {
      if (!b.cards.includes(oldKey)) return b;
      const cards = b.cards.includes(newKey)
        ? b.cards.filter((k) => k !== oldKey)
        : b.cards.map((k) => (k === oldKey ? newKey : k));
      return { ...b, cards };
    });
    nextLayout = {
      ...project.layout,
      overview: {
        ...project.layout.overview,
        boards: nextBoards,
      },
    };
  }

  return {
    project: {
      ...project,
      updatedAt: now,
      subscriptions: nextSubscriptions,
      policies: nextPolicies,
      chains: nextChains,
      routes: nextRoutes,
      final: nextFinal,
      ...(nextLayout !== project.layout ? { layout: nextLayout } : {}),
    },
    matchedNames,
    remainingUnmatchedNames,
    placeholderRemoved: shouldRemovePlaceholder,
  };
}

/**
 * Automatically reconciles any unlinked placeholder subscriptions in `project` whose
 * referenced nodes match `targetSubId`'s cached nodes. Returns the original `project`
 * reference unchanged when nothing matches.
 */
export function reconcilePlaceholdersWithExistingSubscription(
  project: Project,
  targetSubId: string,
  secrets: Record<string, string>,
): AutoReconcileResult {
  const targetSub = project.subscriptions.find((s) => s.id === targetSubId);
  if (!targetSub || (targetSub.cache?.nodes?.length ?? 0) === 0) {
    return {
      project,
      totalMatched: 0,
      removedPlaceholderIds: [],
      removedPlaceholderNames: [],
      remainingUnmatchedByPlaceholder: {},
    };
  }

  const placeholders = project.subscriptions.filter(
    (s) => s.id !== targetSubId && isUnlinkedPlaceholderSubscription(s, secrets),
  );
  if (placeholders.length === 0) {
    return {
      project,
      totalMatched: 0,
      removedPlaceholderIds: [],
      removedPlaceholderNames: [],
      remainingUnmatchedByPlaceholder: {},
    };
  }

  let current = project;
  let totalMatched = 0;
  const removedPlaceholderIds: string[] = [];
  const removedPlaceholderNames: string[] = [];
  const remainingUnmatchedByPlaceholder: Record<string, number> = {};

  for (const ph of placeholders) {
    const res = mergePlaceholderIntoSubscription(current, ph.id, targetSubId, {
      allowRegexOnly: false,
    });
    if (res.matchedNames.length > 0) {
      current = res.project;
      totalMatched += res.matchedNames.length;
      if (res.placeholderRemoved) {
        removedPlaceholderIds.push(ph.id);
        removedPlaceholderNames.push(ph.name);
      } else {
        remainingUnmatchedByPlaceholder[ph.id] = res.remainingUnmatchedNames.length;
      }
    }
  }

  return {
    project: totalMatched > 0 ? current : project,
    totalMatched,
    removedPlaceholderIds,
    removedPlaceholderNames,
    remainingUnmatchedByPlaceholder,
  };
}
