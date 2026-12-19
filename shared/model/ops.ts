import {
  DEFAULT_HEALTH_CHECK,
  dedupeName,
  defaultPolicyTypeForCategory,
  generateUuid,
} from './defaults';
import { ruleValueKey } from './ruleInput';
import type {
  BuiltinExitName,
  Chain,
  ExitRef,
  ManualNode,
  NoteFields,
  Policy,
  PolicyMember,
  PolicyType,
  Project,
  Route,
  RouteMatch,
  RuleSetEntry,
  Subscription,
  SubscriptionKind,
} from './types';

export interface OpResult {
  project: Project;
  warnings: string[];
}

// The editor passes the current text back when saving unrelated fields. Mark only
// actual note edits as user-owned, including removal of a previous explanation.
function editNote(patch: NoteFields, previous?: NoteFields): NoteFields {
  return 'note' in patch && patch.note !== previous?.note && !patch.noteSource
    ? { noteSource: 'user' } : {};
}

function touch(project: Project): Project {
  return { ...project, updatedAt: new Date().toISOString() };
}

function collectGlobalNames(project: Project): string[] {
  return [
    'DIRECT',
    'REJECT',
    'PROXY',
    ...project.subscriptions.map((s) => s.name),
    ...project.policies.map((p) => p.name),
    ...project.chains.map((c) => c.name),
  ];
}

function exitRefToPolicyMember(ref: ExitRef): PolicyMember {
  switch (ref.kind) {
    case 'builtin':
      return { kind: 'builtin', name: ref.name };
    case 'policy':
      return { kind: 'policy', policyId: ref.policyId };
    case 'chain':
      return { kind: 'chain', chainId: ref.chainId };
    case 'node':
      return { kind: 'node', node: ref.node };
  }
}

// ---------- Subscriptions ----------
export function addSubscription(
  project: Project,
  args: {
    id?: string;
    name: string;
    kind: SubscriptionKind;
    urlSecretRef: string;
    userAgent?: string;
    updateIntervalHours?: number;
    shadowrocketMode?: 'policy-path' | 'app';
    cache?: Subscription['cache'];
  },
): Project {
  const uniqueName = dedupeName(args.name, collectGlobalNames(project));
  const sub: Subscription = {
    id: args.id || generateUuid(),
    name: uniqueName,
    kind: args.kind,
    urlSecretRef: args.urlSecretRef,
    userAgent: args.userAgent,
    updateIntervalHours: args.updateIntervalHours ?? 24,
    shadowrocketMode: args.shadowrocketMode ?? (args.kind === 'landing' ? 'app' : 'policy-path'),
    cache: args.cache,
  };
  return touch({
    ...project,
    subscriptions: [...project.subscriptions, sub],
  });
}

export function updateSubscription(
  project: Project,
  id: string,
  patch: Partial<Omit<Subscription, 'id'>>,
): Project {
  return touch({
    ...project,
    subscriptions: project.subscriptions.map((s) => (s.id === id ? { ...s, ...patch } : s)),
  });
}

export function deleteSubscription(project: Project, id: string): OpResult {
  const warnings: string[] = [];
  const sub = project.subscriptions.find((s) => s.id === id);
  if (!sub) return { project, warnings };

  const usedInPolicies = project.policies.filter((p) =>
    p.members.some(
      (m) =>
        (m.kind === 'filter' && m.filter.subscriptionIds.includes(id)) ||
        (m.kind === 'node' && m.node.kind === 'sub' && m.node.subscriptionId === id),
    ),
  );
  const usedInChains = project.chains.filter(
    (c) =>
      (c.landing.kind === 'sub' && c.landing.subscriptionId === id) ||
      (c.via.kind === 'node' && c.via.node.kind === 'sub' && c.via.node.subscriptionId === id),
  );
  const usedInRoutes = project.routes.filter(
    (r) => r.target.kind === 'node' && r.target.node.kind === 'sub' && r.target.node.subscriptionId === id,
  );
  const usedInFinal =
    project.final.kind === 'node' &&
    project.final.node.kind === 'sub' &&
    project.final.node.subscriptionId === id;

  if (usedInPolicies.length > 0) {
    warnings.push(
      `订阅「${sub.name}」正被 ${usedInPolicies.length} 个策略组引用：${usedInPolicies.map((p) => p.name).join('、')}`,
    );
  }
  if (usedInChains.length > 0) {
    warnings.push(
      `订阅「${sub.name}」正被 ${usedInChains.length} 条链路引用：${usedInChains.map((c) => c.name).join('、')}`,
    );
  }
  if (usedInRoutes.length > 0) {
    warnings.push(`订阅「${sub.name}」里的节点正被 ${usedInRoutes.length} 条分流直接使用`);
  }
  if (usedInFinal) {
    warnings.push(`订阅「${sub.name}」里的节点正被设为 Final 默认出口`);
  }

  return {
    project: touch({
      ...project,
      subscriptions: project.subscriptions.filter((s) => s.id !== id),
    }),
    warnings,
  };
}

// ---------- Manual Nodes ----------
export function addManualNode(project: Project, node: Omit<ManualNode, 'id'> & { id?: string }): Project {
  const item: ManualNode = {
    ...node,
    id: node.id || generateUuid(),
  };
  return touch({
    ...project,
    manualNodes: [...project.manualNodes, item],
  });
}

export function deleteManualNode(project: Project, id: string): OpResult {
  const warnings: string[] = [];
  const node = project.manualNodes.find((n) => n.id === id);
  if (!node) return { project, warnings };

  const usedInChains = project.chains.filter(
    (c) =>
      (c.landing.kind === 'manual' && c.landing.manualNodeId === id) ||
      (c.via.kind === 'node' && c.via.node.kind === 'manual' && c.via.node.manualNodeId === id),
  );
  const usedInPolicies = project.policies.filter((p) =>
    p.members.some((m) => m.kind === 'node' && m.node.kind === 'manual' && m.node.manualNodeId === id),
  );
  const usedInRoutes = project.routes.filter(
    (r) => r.target.kind === 'node' && r.target.node.kind === 'manual' && r.target.node.manualNodeId === id,
  );
  const usedInFinal =
    project.final.kind === 'node' &&
    project.final.node.kind === 'manual' &&
    project.final.node.manualNodeId === id;
  if (usedInChains.length > 0) {
    warnings.push(
      `手动节点「${node.name}」正被链路引用：${usedInChains.map((c) => c.name).join('、')}`,
    );
  }
  if (usedInPolicies.length > 0) {
    warnings.push(
      `手动节点「${node.name}」正被 ${usedInPolicies.length} 个策略组引用：${usedInPolicies.map((p) => p.name).join('、')}`,
    );
  }
  if (usedInRoutes.length > 0) {
    warnings.push(`手动节点「${node.name}」正被 ${usedInRoutes.length} 条分流使用`);
  }
  if (usedInFinal) {
    warnings.push(`手动节点「${node.name}」正被设为 Final 默认出口`);
  }
  return {
    project: touch({
      ...project,
      manualNodes: project.manualNodes.filter((n) => n.id !== id),
    }),
    warnings,
  };
}

// ---------- Policies ----------
export function addPolicy(
  project: Project,
  args: Omit<Policy, 'id' | 'healthCheck'> & { id?: string; healthCheck?: Partial<Policy['healthCheck']> },
): Project {
  const uniqueName = dedupeName(args.name, collectGlobalNames(project));
  const policy: Policy = {
    ...args,
    ...editNote(args),
    id: args.id || generateUuid(),
    name: uniqueName,
    healthCheck: {
      ...DEFAULT_HEALTH_CHECK,
      ...project.settings.defaultHealthCheck,
      ...args.healthCheck,
    },
  };
  return touch({
    ...project,
    policies: [...project.policies, policy],
  });
}

export function updatePolicy(
  project: Project,
  id: string,
  patch: Partial<Omit<Policy, 'id'>>,
): Project {
  return touch({
    ...project,
    policies: project.policies.map((p) => (p.id === id ? { ...p, ...patch, ...editNote(patch, p) } : p)),
  });
}

export function deletePolicy(project: Project, id: string): OpResult {
  const warnings: string[] = [];
  const policy = project.policies.find((p) => p.id === id);
  if (!policy) return { project, warnings };

  const usedInRoutes = project.routes.filter(
    (r) => r.target.kind === 'policy' && r.target.policyId === id,
  );
  const usedInPolicies = project.policies.filter(
    (p) => p.id !== id && p.members.some((m) => m.kind === 'policy' && m.policyId === id),
  );
  const usedInChains = project.chains.filter(
    (c) => c.via.kind === 'policy' && c.via.policyId === id,
  );
  const usedInFinal = project.final.kind === 'policy' && project.final.policyId === id;

  if (usedInRoutes.length > 0) {
    warnings.push(`策略组「${policy.name}」正被 ${usedInRoutes.length} 条分流使用`);
  }
  if (usedInPolicies.length > 0) {
    warnings.push(
      `策略组「${policy.name}」正被 ${usedInPolicies.length} 个策略组引用：${usedInPolicies.map((p) => p.name).join('、')}`,
    );
  }
  if (usedInChains.length > 0) {
    warnings.push(`策略组「${policy.name}」正作为 ${usedInChains.length} 条链路的前置`);
  }
  if (usedInFinal) {
    warnings.push(`策略组「${policy.name}」正被设为 Final 默认出口`);
  }

  return {
    project: touch({
      ...project,
      policies: project.policies.filter((p) => p.id !== id),
    }),
    warnings,
  };
}

// ---------- Chains ----------
export function addChain(
  project: Project,
  args: Omit<Chain, 'id'> & { id?: string },
): Project {
  const uniqueName = dedupeName(args.name, collectGlobalNames(project));
  const chain: Chain = {
    ...args,
    ...editNote(args),
    id: args.id || generateUuid(),
    name: uniqueName,
  };
  return touch({
    ...project,
    chains: [...project.chains, chain],
  });
}

export function updateChain(
  project: Project,
  id: string,
  patch: Partial<Omit<Chain, 'id'>>,
): Project {
  if ('via' in patch && !patch.via) return project;
  return touch({
    ...project,
    chains: project.chains.map((c) => (c.id === id ? { ...c, ...patch, ...editNote(patch, c) } : c)),
  });
}

export function deleteChain(project: Project, id: string): OpResult {
  const warnings: string[] = [];
  const chain = project.chains.find((c) => c.id === id);
  if (!chain) return { project, warnings };

  const usedInRoutes = project.routes.filter(
    (r) => r.target.kind === 'chain' && r.target.chainId === id,
  );
  const usedInPolicies = project.policies.filter((p) =>
    p.members.some((m) => m.kind === 'chain' && m.chainId === id),
  );
  const usedInChains = project.chains.filter(
    (c) => c.id !== id && c.via.kind === 'chain' && c.via.chainId === id,
  );
  const usedInFinal = project.final.kind === 'chain' && project.final.chainId === id;
  if (usedInRoutes.length > 0) {
    warnings.push(`链路「${chain.name}」正被 ${usedInRoutes.length} 条分流使用`);
  }
  if (usedInPolicies.length > 0) {
    warnings.push(`链路「${chain.name}」正被 ${usedInPolicies.length} 个策略组引用`);
  }
  if (usedInChains.length > 0) {
    warnings.push(`链路「${chain.name}」正作为 ${usedInChains.length} 条链路的前置`);
  }
  if (usedInFinal) {
    warnings.push(`链路「${chain.name}」正被设为 Final 默认出口`);
  }

  return {
    project: touch({
      ...project,
      chains: project.chains.filter((c) => c.id !== id),
    }),
    warnings,
  };
}

// ---------- Routes & Multi-Exit Auto Policy (Section 4.6) ----------
export function addRoute(
  project: Project,
  args: Omit<Route, 'id'> & { id?: string; index?: number },
): Project {
  const { index, ...rest } = args;
  const route: Route = {
    ...rest,
    ...editNote(rest),
    id: rest.id || generateUuid(),
  };
  const nextRoutes = [...project.routes];
  if (index !== undefined && index >= 0 && index <= nextRoutes.length) {
    nextRoutes.splice(index, 0, route);
  } else {
    nextRoutes.push(route);
  }
  return touch({ ...project, routes: nextRoutes });
}

export function updateRoute(
  project: Project,
  id: string,
  patch: Partial<Omit<Route, 'id'>>,
): Project {
  return touch({
    ...project,
    routes: project.routes.map((r) => (r.id === id ? { ...r, ...patch, ...editNote(patch, r) } : r)),
  });
}

function sameExitRef(a: ExitRef, b: ExitRef): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'builtin' && b.kind === 'builtin') return a.name === b.name;
  if (a.kind === 'policy' && b.kind === 'policy') return a.policyId === b.policyId;
  if (a.kind === 'chain' && b.kind === 'chain') return a.chainId === b.chainId;
  if (a.kind === 'node' && b.kind === 'node') {
    if (a.node.kind !== b.node.kind) return false;
    if (a.node.kind === 'sub' && b.node.kind === 'sub') {
      return a.node.subscriptionId === b.node.subscriptionId && a.node.nodeName === b.node.nodeName;
    }
    if (a.node.kind === 'manual' && b.node.kind === 'manual') {
      return a.node.manualNodeId === b.node.manualNodeId;
    }
  }
  return false;
}

function sameRouteMatch(a: RouteMatch, b: RouteMatch): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'ruleset' && b.kind === 'ruleset') {
    return a.ruleSetId === b.ruleSetId && Boolean(a.noResolve) === Boolean(b.noResolve);
  }
  if (a.kind === 'rule' && b.kind === 'rule') {
    return (
      a.type.toUpperCase() === b.type.toUpperCase() &&
      ruleValueKey(a.type, a.value) === ruleValueKey(b.type, b.value) &&
      Boolean(a.noResolve) === Boolean(b.noResolve)
    );
  }
  if (a.kind === 'preset' && b.kind === 'preset') {
    return a.preset === b.preset;
  }
  if (a.kind === 'raw' && b.kind === 'raw') {
    return a.target === b.target && a.line.trim() === b.line.trim();
  }
  return false;
}

/**
 * Add an exception route directly above `parentRouteId` (Section 4.7).
 * If an exception under `parentRouteId` with the same `target` already exists,
 * appends unique matches into that exception route instead of creating a duplicate.
 */
export function addRouteException(
  project: Project,
  args: {
    parentRouteId: string;
    matches: RouteMatch[];
    target: ExitRef;
    name?: string;
    id?: string;
  },
): Project {
  const parentIdx = project.routes.findIndex((r) => r.id === args.parentRouteId);
  if (parentIdx < 0 || args.matches.length === 0) return project;

  const parent = project.routes[parentIdx];
  // Exceptions attach to top-level routes only (Section 4.7)
  if (parent.exceptionOf) return project;
  const existing = project.routes.find(
    (r) => r.exceptionOf === args.parentRouteId && sameExitRef(r.target, args.target),
  );

  if (existing) {
    const mergedMatches = [...existing.matches];
    for (const m of args.matches) {
      if (!mergedMatches.some((em) => sameRouteMatch(em, m))) {
        mergedMatches.push(m);
      }
    }
    return touch({
      ...project,
      routes: project.routes.map((r) =>
        r.id === existing.id ? { ...r, matches: mergedMatches } : r,
      ),
    });
  }

  const exceptionRoute: Route = {
    id: args.id || generateUuid(),
    name: args.name?.trim() || `${parent.name} 例外`,
    matches: [...args.matches],
    target: args.target,
    enabled: true,
    exceptionOf: args.parentRouteId,
  };

  // Insert immediately above parentRouteId (preserving creation order of earlier exceptions)
  const nextRoutes = [...project.routes];
  nextRoutes.splice(parentIdx, 0, exceptionRoute);
  return touch({ ...project, routes: nextRoutes });
}

/**
 * Detach an exception route from its parent so it becomes a regular route (Section 4.7).
 */
export function detachRouteException(project: Project, exceptionRouteId: string): Project {
  const exists = project.routes.some((r) => r.id === exceptionRouteId && r.exceptionOf);
  if (!exists) return project;
  return touch({
    ...project,
    routes: project.routes.map((r) => {
      if (r.id !== exceptionRouteId) return r;
      const { exceptionOf: _removed, priorityBeforeId: _priority, ...rest } = r;
      return rest;
    }),
  });
}

/**
 * Remove a single match from an exception route; deletes the exception route if no matches remain (Section 4.7).
 */
export function removeExceptionMatch(
  project: Project,
  exceptionRouteId: string,
  matchIndex: number,
): Project {
  const route = project.routes.find((r) => r.id === exceptionRouteId);
  if (!route || matchIndex < 0 || matchIndex >= route.matches.length) return project;

  const nextMatches = route.matches.filter((_, idx) => idx !== matchIndex);
  if (nextMatches.length === 0) {
    return touch({
      ...project,
      routes: project.routes.filter((r) => r.id !== exceptionRouteId),
      policies: project.policies.filter((p) => p.autoForRouteId !== exceptionRouteId),
    });
  }

  return touch({
    ...project,
    routes: project.routes.map((r) =>
      r.id === exceptionRouteId ? { ...r, matches: nextMatches } : r,
    ),
  });
}

export function reorderRoutes(project: Project, fromIndex: number, toIndex: number): Project {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= project.routes.length ||
    toIndex >= project.routes.length ||
    fromIndex === toIndex
  ) {
    return project;
  }

  const moved = project.routes[fromIndex];
  // Exceptions cannot be dragged independently away from their parent block (Section 4.7)
  if (moved.exceptionOf) {
    return project;
  }

  // An explicit move of the parent block supersedes earlier individual promotions.
  const attachedExceptions = project.routes.filter((r) => r.exceptionOf === moved.id).map(r => {
    if (!r.priorityBeforeId) return r;
    const { priorityBeforeId: _priority, ...rest } = r;
    return rest;
  });
  const block = [...attachedExceptions, moved];
  const blockIds = new Set(block.map((r) => r.id));

  const targetRoute = project.routes[toIndex];
  if (blockIds.has(targetRoute.id)) {
    return project;
  }

  const movingDown = toIndex > fromIndex;
  const remaining = project.routes.filter((r) => !blockIds.has(r.id));
  const targetPos = remaining.findIndex((r) => r.id === targetRoute.id);
  if (targetPos < 0) return project;

  let insertPos: number;
  if (movingDown) {
    if (targetRoute.exceptionOf && !targetRoute.priorityBeforeId) {
      const parentPos = remaining.findIndex((r) => r.id === targetRoute.exceptionOf);
      insertPos = parentPos >= 0 ? parentPos + 1 : targetPos + 1;
    } else {
      insertPos = targetPos + 1;
    }
  } else {
    const anchorParentId = targetRoute.exceptionOf ?? targetRoute.id;
    const firstExcPos = remaining.findIndex((r) => !r.priorityBeforeId && r.exceptionOf === anchorParentId);
    insertPos = firstExcPos >= 0 && firstExcPos < targetPos ? firstExcPos : targetPos;
  }

  remaining.splice(insertPos, 0, ...block);
  return touch({ ...project, routes: remaining });
}

export function deleteRoute(project: Project, id: string, alsoDeleteAutoPolicy = false): OpResult {
  const warnings: string[] = [];
  if (!project.routes.some((r) => r.id === id)) return { project, warnings };
  const deletedIds = new Set<string>([id]);
  for (const r of project.routes) {
    if (r.exceptionOf === id) deletedIds.add(r.id);
  }

  const autoPolicies = project.policies.filter(
    (p) => p.autoForRouteId !== undefined && deletedIds.has(p.autoForRouteId),
  );
  if (autoPolicies.length > 0 && !alsoDeleteAutoPolicy) {
    warnings.push(
      `存在为该分流自动创建的出口组：${autoPolicies.map((p) => p.name).join('、')}，可一并删除`,
    );
  }
  return {
    project: touch({
      ...project,
      routes: project.routes.filter((r) => !deletedIds.has(r.id)),
      policies: alsoDeleteAutoPolicy
        ? project.policies.filter(
            (p) => p.autoForRouteId === undefined || !deletedIds.has(p.autoForRouteId),
          )
        : project.policies,
    }),
    warnings,
  };
}

/**
 * Set 1 or more exits for a route (or Final when routeId === '__FINAL__'), per Section 4.6:
 * - 1 exit: target points directly to it (and cleans up auto exit policy if present).
 * - 2+ exits: auto-creates or updates Policy "<分流名> 出口组" with role='exit' and autoForRouteId.
 */
export function setRouteExits(
  project: Project,
  routeId: string,
  exits: ExitRef[],
  overridePolicyType?: PolicyType,
): Project {
  if (exits.length === 0) return project;

  const isFinal = routeId === '__FINAL__';
  const route = isFinal ? undefined : project.routes.find((r) => r.id === routeId);
  if (!isFinal && !route) return project;

  // Single exit -> direct target, clean up auto policy
  if (exits.length === 1) {
    const nextPolicies = project.policies.filter((p) => p.autoForRouteId !== routeId);
    if (isFinal) {
      return touch({ ...project, policies: nextPolicies, final: exits[0] });
    }
    return touch({
      ...project,
      policies: nextPolicies,
      routes: project.routes.map((r) => (r.id === routeId ? { ...r, target: exits[0] } : r)),
    });
  }

  // 2+ exits -> create or update auto exit Policy
  const existingAuto = project.policies.find((p) => p.autoForRouteId === routeId);
  const members = exits.map(exitRefToPolicyMember);

  // Determine default policy type from first ruleset match category
  let inferredCategory: string | undefined;
  if (route) {
    for (const m of route.matches) {
      if (m.kind === 'ruleset') {
        const rs = project.settings.ruleSets.find((x) => x.id === m.ruleSetId);
        if (rs?.category) {
          inferredCategory = rs.category;
          break;
        }
      }
    }
  }
  const policyType: PolicyType =
    overridePolicyType ||
    existingAuto?.type ||
    defaultPolicyTypeForCategory(inferredCategory);

  if (existingAuto) {
    const updatedPolicies = project.policies.map((p) =>
      p.id === existingAuto.id ? { ...p, type: policyType, members } : p,
    );
    const targetRef: ExitRef = { kind: 'policy', policyId: existingAuto.id };
    return touch({
      ...project,
      policies: updatedPolicies,
      ...(isFinal
        ? { final: targetRef }
        : {
            routes: project.routes.map((r) =>
              r.id === routeId ? { ...r, target: targetRef } : r,
            ),
          }),
    });
  }

  const baseName = `${isFinal ? '默认' : route!.name} 出口组`;
  const policyName = dedupeName(baseName, collectGlobalNames(project));
  const newPolicyId = generateUuid();
  const newPolicy: Policy = {
    id: newPolicyId,
    name: policyName,
    type: policyType,
    members,
    healthCheck: { ...DEFAULT_HEALTH_CHECK, ...project.settings.defaultHealthCheck },
    autoForRouteId: routeId,
    role: 'exit',
  };
  const targetRef: ExitRef = { kind: 'policy', policyId: newPolicyId };

  return touch({
    ...project,
    policies: [...project.policies, newPolicy],
    ...(isFinal
      ? { final: targetRef }
      : {
          routes: project.routes.map((r) =>
            r.id === routeId ? { ...r, target: targetRef } : r,
          ),
        }),
  });
}

export function setFinalExit(project: Project, target: ExitRef): Project {
  return touch({ ...project, final: target });
}

export function upsertRuleSetEntry(project: Project, entry: RuleSetEntry): Project {
  const exists = project.settings.ruleSets.some((r) => r.id === entry.id);
  const nextRuleSets = exists
    ? project.settings.ruleSets.map((r) => (r.id === entry.id ? entry : r))
    : [...project.settings.ruleSets, entry];
  return touch({
    ...project,
    settings: { ...project.settings, ruleSets: nextRuleSets },
  });
}

function exitIsBuiltin(ref: ExitRef | undefined, name: string): boolean {
  return ref?.kind === 'builtin' && ref.name === name;
}

/** Whether any route, the final exit, a policy member or a chain's front uses this built-in. */
export function projectUsesBuiltin(project: Project, name: BuiltinExitName): boolean {
  if (exitIsBuiltin(project.final, name)) return true;
  if (project.routes.some((r) => exitIsBuiltin(r.target, name))) return true;
  if (project.chains.some((c) => exitIsBuiltin(c.via, name))) return true;
  return project.policies.some((p) =>
    p.members.some((m) => m.kind === 'builtin' && m.name === name),
  );
}
