import { normalizeGitHubUrl } from '../shadowrocket-spec';
import { dedupeName, generateUuid, nameForRuleGroup } from './defaults';
import { domainRuns, ruleSetNames } from './routeNames';
import {
  addPolicy,
  addRoute,
  setFinalExit,
  setRouteExits,
  updateRoute,
  upsertRuleSetEntry,
} from './ops';
import type {
  ExitRef,
  NodeRef,
  PolicyMember,
  PolicyType,
  Project,
  RouteMatch,
  RuleSetEntry,
} from './types';

export interface SplitRouteInput {
  /** Existing route being split (optional if carving out from a policy exit without a single parent route). */
  parentRouteId?: string;
  /** Move one existing rule set out of its parent, instead of overlaying an exception. */
  moveMatchIndex?: number;
  /** Display name for the newly split subset route, e.g. 'Gemini'. */
  subsetName: string;
  /** Matches for the split subset (either a catalog/URL ruleset, manual domains/rules, or selected lines from parent ruleset). */
  subsetMatches: RouteMatch[];
  /** Optional RuleSetEntry to upsert into project.settings.ruleSets (e.g. Gemini from GITHUB_RULESET_CATALOG). */
  ruleSetEntry?: RuleSetEntry;
  /** Target exit for the newly split subset (or initial member when `exitMode === 'dedicated-policy'`). */
  subsetTarget: ExitRef;
  /**
   * How to bind the split subset's exit:
   * - `'direct'` (default when omitted): route targets `subsetTarget` directly.
   * - `'dedicated-policy'`: atomically creates a dedicated Policy (e.g. `Gemini`, default `type: 'select'`,
   *   `role: 'exit'`, initial member = `subsetTarget`) so the split subset appears as its own independent
   *   canvas exit card with a left input port.
   */
  exitMode?: 'dedicated-policy' | 'direct';
  /** Custom name for the dedicated Policy when `exitMode === 'dedicated-policy'` (defaults to `subsetName`). */
  dedicatedPolicyName?: string;
  /** Policy type for the dedicated Policy when `exitMode === 'dedicated-policy'` (defaults to `'select'`). */
  dedicatedPolicyType?: PolicyType;
  /** Optional updated target exit for the remaining parent route. */
  parentTarget?: ExitRef;
}

export interface SplitRouteResult {
  project: Project;
  subsetRouteId: string;
  /** Created dedicated Policy ID when `exitMode === 'dedicated-policy'`. */
  createdPolicyId?: string;
  /** Brand-new RuleSetEntry ID added to `project.settings.ruleSets` (if any). */
  addedRuleSetId?: string;
  /** Overview card key of the exit the split subset now points to. */
  exitCardKey: string;
  summary: string;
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

function exitRefCardKey(ref: ExitRef): string {
  switch (ref.kind) {
    case 'policy':
      return `policy:${ref.policyId}`;
    case 'chain':
      return `chain:${ref.chainId}`;
    case 'builtin':
      return `builtin:${ref.name}`;
    case 'node':
      return ref.node.kind === 'sub'
        ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
        : `node:manual:${ref.node.manualNodeId}`;
  }
}

function exitRefLabel(project: Project, ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return ref.name;
    case 'policy':
      return project.policies.find((p) => p.id === ref.policyId)?.name ?? ref.policyId;
    case 'chain':
      return project.chains.find((c) => c.id === ref.chainId)?.name ?? ref.chainId;
    case 'node':
      return ref.node.kind === 'sub'
        ? ref.node.nodeName
        : (project.manualNodes.find((m) => m.id === (ref.node as { manualNodeId: string }).manualNodeId)?.name ??
            ref.node.manualNodeId);
  }
}

function normUrl(url?: string): string {
  if (!url) return '';
  return normalizeGitHubUrl(url.trim()).normalized.trim().toLowerCase();
}

function findMatchingRuleSet(
  existingRuleSets: RuleSetEntry[],
  incoming: RuleSetEntry,
): RuleSetEntry | undefined {
  const byId = existingRuleSets.find((r) => r.id === incoming.id);
  if (byId) return byId;

  const inSr = normUrl(incoming.shadowrocketUrl);
  const inMh = normUrl(incoming.mihomo?.url);
  return existingRuleSets.find((r) => {
    const rSr = normUrl(r.shadowrocketUrl);
    if (inSr && rSr && inSr === rSr) return true;
    const rMh = normUrl(r.mihomo?.url);
    if (inMh && rMh && inMh === rMh) return true;
    return false;
  });
}

/**
 * Split a rule/exit into two subsets and switch the newly split subset to its target exit
 * (either directly or via a freshly created dedicated Policy group):
 * - Upserts `ruleSetEntry` if provided, reusing any existing entry with a matching URL.
 * - Creates the new subset Route with a unique name and `enabled: true`.
 * - When `parentRouteId` exists in `project.routes`, sets `exceptionOf` and inserts the subset
 *   IMMEDIATELY ABOVE `parentRouteId` so Shadowrocket & Mihomo always match the split subset first
 *   with zero shadowing.
 * - Optionally updates `parentRouteId`'s target when `parentTarget` is provided.
 */
export function splitRouteSubset(
  project: Project,
  input: SplitRouteInput,
): SplitRouteResult {
  if (input.subsetMatches.length === 0) {
    return {
      project,
      subsetRouteId: '',
      exitCardKey: exitRefCardKey(input.subsetTarget),
      summary: '未提供要拆出的规则条件',
    };
  }

  if (input.moveMatchIndex !== undefined) {
    const parent = project.routes.find(r => r.id === input.parentRouteId);
    const existing = parent?.matches[input.moveMatchIndex];
    const match = input.subsetMatches[0];
    if (!parent || parent.matches.length < 2 || existing?.kind !== 'ruleset' || match.kind !== 'ruleset' ||
        input.subsetMatches.length !== 1 || match.ruleSetId !== existing.ruleSetId ||
        Boolean(match.noResolve) !== Boolean(existing.noResolve)) {
      return { project, subsetRouteId: '', exitCardKey: '', summary: '原分流已变化，请重新选择规则集' };
    }
  }

  let next = project;
  let addedRuleSetId: string | undefined;
  let remappedRuleSetId: string | undefined;

  // 1. Upsert optional RuleSetEntry (reusing existing entry when ID or URL matches)
  if (input.ruleSetEntry) {
    const existing = findMatchingRuleSet(next.settings.ruleSets, input.ruleSetEntry);
    if (existing) {
      remappedRuleSetId = existing.id;
      // Enrich existing entry if it was missing a platform URL that the incoming entry provides
      if (
        (!existing.shadowrocketUrl && input.ruleSetEntry.shadowrocketUrl) ||
        (!existing.mihomo && input.ruleSetEntry.mihomo)
      ) {
        next = upsertRuleSetEntry(next, {
          ...existing,
          shadowrocketUrl: existing.shadowrocketUrl ?? input.ruleSetEntry.shadowrocketUrl,
          mihomo: existing.mihomo ?? input.ruleSetEntry.mihomo,
        });
      }
    } else {
      next = upsertRuleSetEntry(next, input.ruleSetEntry);
      addedRuleSetId = input.ruleSetEntry.id;
    }
  }

  const normalizedMatches: RouteMatch[] = input.subsetMatches.map((m) => {
    if (
      m.kind === 'ruleset' &&
      input.ruleSetEntry &&
      remappedRuleSetId &&
      m.ruleSetId === input.ruleSetEntry.id
    ) {
      return { ...m, ruleSetId: remappedRuleSetId };
    }
    return m;
  });

  // 2. Resolve exit target (direct vs dedicated independent Policy group)
  let resolvedTarget: ExitRef = input.subsetTarget;
  let createdPolicyId: string | undefined;
  const cleanSubsetBaseName = input.subsetName.trim() || '拆分规则';

  if (input.exitMode === 'dedicated-policy') {
    const policyId = generateUuid();
    const policyName = input.dedicatedPolicyName?.trim() || cleanSubsetBaseName;
    const policyType: PolicyType = input.dedicatedPolicyType ?? 'select';
    next = addPolicy(next, {
      id: policyId,
      name: policyName,
      type: policyType,
      role: 'exit',
      members: [exitRefToPolicyMember(input.subsetTarget)],
    });
    createdPolicyId = policyId;
    resolvedTarget = { kind: 'policy', policyId };
  }

  // 3. Optionally update parent route target (or FINAL if parentRouteId === '__FINAL__')
  const isFinalParent = input.parentRouteId === '__FINAL__';
  if (input.parentTarget) {
    if (isFinalParent) {
      if (!sameExitRef(next.final, input.parentTarget)) {
        next = setFinalExit(next, input.parentTarget);
      }
    } else if (input.parentRouteId) {
      const parentRoute = next.routes.find((r) => r.id === input.parentRouteId);
      if (parentRoute && !sameExitRef(parentRoute.target, input.parentTarget)) {
        const autoPolicyForParent = next.policies.find((p) => p.autoForRouteId === parentRoute.id);
        const targetingOwnAuto =
          autoPolicyForParent &&
          input.parentTarget.kind === 'policy' &&
          input.parentTarget.policyId === autoPolicyForParent.id;
        if (targetingOwnAuto) {
          next = updateRoute(next, parentRoute.id, { target: input.parentTarget });
        } else {
          next = setRouteExits(next, parentRoute.id, [input.parentTarget]);
        }
      }
    }
  }

  // 4. Insert the new subset Route with unique name immediately above parentRouteId (or at index 0)
  const subsetRouteId = generateUuid();
  const uniqueRouteName = dedupeName(
    cleanSubsetBaseName,
    next.routes.map((r) => r.name),
  );

  const parentIdx =
    input.parentRouteId && !isFinalParent
      ? next.routes.findIndex((r) => r.id === input.parentRouteId)
      : -1;

  if (parentIdx >= 0) {
    const parentRoute = next.routes[parentIdx];
    // Keep Section 4.7 invariant (exceptions attach to top-level parent) while still inserting
    // strictly immediately above parentRoute so there is zero shadowing.
    const moving = input.moveMatchIndex !== undefined;
    if (moving) {
      next = updateRoute(next, parentRoute.id, {
        matches: parentRoute.matches.filter((_, i) => i !== input.moveMatchIndex),
      });
    }
    const exceptionOf = parentRoute.exceptionOf ?? (moving ? undefined : parentRoute.id);
    next = addRoute(next, {
      id: subsetRouteId,
      name: uniqueRouteName,
      matches: normalizedMatches,
      target: resolvedTarget,
      enabled: moving ? parentRoute.enabled : true,
      exceptionOf,
      index: parentIdx,
    });
  } else {
    next = addRoute(next, {
      id: subsetRouteId,
      name: uniqueRouteName,
      matches: normalizedMatches,
      target: resolvedTarget,
      enabled: true,
      index: 0,
    });
  }

  const targetLabel = exitRefLabel(next, resolvedTarget);
  return {
    project: next,
    subsetRouteId,
    ...(createdPolicyId ? { createdPolicyId } : {}),
    ...(addedRuleSetId ? { addedRuleSetId } : {}),
    exitCardKey: exitRefCardKey(resolvedTarget),
    summary: `已拆出「${uniqueRouteName}」改走「${targetLabel}」`,
  };
}


export function routeSplitMode(matches: RouteMatch[]): 'rulesets' | 'domains' | undefined {
  if (matches.length < 2) return;
  if (matches.some(m => m.kind === 'ruleset')) return 'rulesets';
  if (domainRuns(matches).length > 1) return 'domains';
}

/** Replace a merged row in place. The first piece keeps its id and attached exceptions. */
export function splitRouteByRuleSet(project: Project, routeId: string): Project {
  const index = project.routes.findIndex(r => r.id === routeId);
  const route = project.routes[index];
  if (!route || !routeSplitMode(route.matches)) return project;
  const names = ruleSetNames(project.settings.ruleSets);
  const groups: {name: string; matches: RouteMatch[]}[] = [];
  let plain: RouteMatch[] = [];
  function flush() {
    if (!plain.length) return;
    const domains = domainRuns(plain);
    if (domains.length) groups.push(...domains);
    else groups.push({ name: nameForRuleGroup(plain) || '自定义规则', matches: plain });
    plain = [];
  }
  for (const m of route.matches) {
    if (m.kind !== 'ruleset') {
      plain.push(m);
      continue;
    }
    flush();
    groups.push({ name: names.get(m.ruleSetId)?.name || '规则集已移除', matches: [m] });
  }
  flush();
  const routes = project.routes.slice();
  routes.splice(index, 1, ...groups.map((group, i) => ({
    ...route, ...group, id: i === 0 ? routeId : generateUuid(),
  })));
  // The former single-route exit now serves several rows. Deleting its old
  // owner must not silently remove the exit from its new siblings.
  const policies = project.policies.map(policy => {
    if (policy.autoForRouteId !== routeId || route.target.kind !== 'policy' || route.target.policyId !== policy.id)
      return policy;
    const shared = { ...policy };
    delete shared.autoForRouteId;
    return shared;
  });
  return { ...project, routes, policies, updatedAt: new Date().toISOString() };
}
