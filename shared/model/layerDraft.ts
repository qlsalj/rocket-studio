import { resolveExitRefName, resolveNodeRefName } from '../compile/names';
import { covers } from '../analysis/covers';
import { MANUAL_KEY } from '../analysis/overview';
import { planRoutePlacement } from '../analysis/placement';
import { matchNodesByFilter } from '../compile/filters';
import { normalizeGitHubUrl } from '../shadowrocket-spec';
import { dedupeName } from './defaults';
import { POLICY_TYPE_LABEL } from './policyLabels';
import {
  addCardsToBoard,
  addSandboxBoard,
  findBoard,
  removeBoard,
} from './layout';
import type {
  CachedNode,
  CanvasPoint,
  Chain,
  ExitRef,
  LayerDraft,
  NodeRef,
  OverviewBoard,
  Policy,
  PolicyMember,
  Project,
  Route,
  RouteMatch,
  RuleSetEntry,
} from './types';

export const LOCAL_DEVICE_KEY = 'local:device';

export interface SandboxApplyItem {
  id: string;
  name: string;
  action: 'add' | 'override';
  /** Main-project item ID being overridden when `action === 'override'`. */
  targetMainId?: string;
  /** Main-project item name being overridden when `action === 'override'`. */
  targetMainName?: string;
  changes?: string[];
}

export interface SandboxProxyTakeoverPreview {
  targetExit: ExitRef;
  targetName: string;
  affectedRouteCount: number;
  affectedRouteLabels: string[];
  affectsFinal: boolean;
  affectedPolicyMemberCount: number;
  affectedPolicyNames: string[];
}

export interface SandboxApplyPreview {
  boardId: string;
  boardName: string;
  policies: SandboxApplyItem[];
  chains: SandboxApplyItem[];
  routes: SandboxApplyItem[];
  ruleSetsAdded: number;
  finalChanged: boolean;
  previousFinal?: ExitRef;
  nextFinal?: ExitRef;
  proxyTakeover?: SandboxProxyTakeoverPreview;
  totalChanges: number;
}

export interface ApplySandboxResult {
  project: Project;
  summary: string;
  touchedCardKeys: string[];
}

export function emptyLayerDraft(): LayerDraft {
  return {
    policies: [],
    chains: [],
    routes: [],
    ruleSets: [],
  };
}

export function isSandboxBoard(board: OverviewBoard | null | undefined): boolean {
  return board?.mode === 'sandbox';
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

function normName(name: string): string {
  return name.trim().toUpperCase();
}

function normRuleSetUrl(url?: string): string {
  if (!url) return '';
  return normalizeGitHubUrl(url.trim()).normalized.trim().toLowerCase();
}

function ruleSetsMatchByUrl(a: RuleSetEntry, b: RuleSetEntry): boolean {
  const aSr = normRuleSetUrl(a.shadowrocketUrl);
  const bSr = normRuleSetUrl(b.shadowrocketUrl);
  if (aSr && bSr && aSr === bSr) return true;
  const aMh = normRuleSetUrl(a.mihomo?.url);
  const bMh = normRuleSetUrl(b.mihomo?.url);
  if (aMh && bMh && aMh === bMh) return true;
  return false;
}

function mergeRuleSets(mainRuleSets: RuleSetEntry[], draftRuleSets: RuleSetEntry[]): RuleSetEntry[] {
  if (draftRuleSets.length === 0) return mainRuleSets;
  const draftById = new Map(draftRuleSets.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const out: RuleSetEntry[] = [];
  for (const r of mainRuleSets) {
    out.push(draftById.get(r.id) ?? r);
    seen.add(r.id);
  }
  for (const r of draftRuleSets) {
    if (!seen.has(r.id)) {
      out.push(r);
      seen.add(r.id);
    }
  }
  return out;
}

function mapBoardInProject(
  project: Project,
  boardId: string,
  fn: (board: OverviewBoard) => OverviewBoard,
): Project {
  const ov = project.layout?.overview ?? {};
  const boards = ov.boards ?? [];
  if (!boards.some((b) => b.id === boardId)) return project;
  return {
    ...project,
    layout: {
      ...project.layout,
      overview: {
        ...ov,
        boards: boards.map((b) => (b.id === boardId ? fn(b) : b)),
      },
    },
  };
}

/**
 * Create a new isolated Sandbox Draft Layer starting with only the `local:device` anchor,
 * zero old wires, and an empty `LayerDraft`.
 */
export function createSandboxBoard(
  project: Project,
  input: { id: string; name: string },
): Project {
  return addSandboxBoard(project, {
    id: input.id,
    name: input.name,
    cards: [LOCAL_DEVICE_KEY],
    localEntryTargets: [],
    draft: emptyLayerDraft(),
  });
}

/**
 * Configure (or clear with `null`) which non-builtin policy/chain exit in a sandbox board
 * will take over the main project's remaining `PROXY` traffic when applied back to Main.
 */
export function setSandboxProxyTakeover(
  project: Project,
  boardId: string,
  exit: ExitRef | null,
): Project {
  const board = findBoard(project, boardId);
  if (!board || board.mode !== 'sandbox') return project;

  if (exit === null) {
    if (!board.draft?.proxyTakeoverExit) return project;
    return mapBoardInProject(project, boardId, (cur) => {
      const { proxyTakeoverExit: _dropped, ...restDraft } = cur.draft ?? emptyLayerDraft();
      return { ...cur, draft: restDraft };
    });
  }

  // Only allow non-builtin policy or chain exits
  if (exit.kind !== 'policy' && exit.kind !== 'chain') return project;

  const effective = projectForBoard(project, boardId);
  const exists =
    exit.kind === 'policy'
      ? effective.policies.some((p) => p.id === exit.policyId)
      : effective.chains.some((c) => c.id === exit.chainId);
  if (!exists) return project;

  if (board.draft?.proxyTakeoverExit && sameExitRef(board.draft.proxyTakeoverExit, exit)) {
    return project;
  }

  return mapBoardInProject(project, boardId, (cur) => ({
    ...cur,
    draft: {
      ...(cur.draft ?? emptyLayerDraft()),
      proxyTakeoverExit: exit,
    },
  }));
}

/**
 * Add cards onto a sandbox layer (or delegates to `addCardsToBoard` for regular view layers).
 * - `sub:*`, `builtin:*`, `local:device` are added directly with zero wires.
 * - A card's upstream references stay intact even when those cards aren't drawn.
 */
export function addCardsToSandbox(
  project: Project,
  boardId: string,
  keys: string[],
  at?: CanvasPoint,
): Project {
  const board = findBoard(project, boardId);
  if (!board) return project;
  if (board.mode !== 'sandbox') {
    return addCardsToBoard(project, boardId, keys, at);
  }

  let next = addCardsToBoard(project, boardId, keys, at);
  const existingDraft = findBoard(next, boardId)?.draft ?? emptyLayerDraft();
  const prevSourceKeys = existingDraft.sourceCardKeys ?? [];
  const nextSourceKeys = [...new Set([...prevSourceKeys, ...keys.filter((k) => k !== LOCAL_DEVICE_KEY)])];
  const changedSource = nextSourceKeys.length !== prevSourceKeys.length;
  if (!changedSource) return next;

  next = mapBoardInProject(next, boardId, (b) => ({
    ...b,
    draft: {
      ...(b.draft ?? emptyLayerDraft()),
      sourceCardKeys: nextSourceKeys,
    },
  }));
  return next;
}

interface SandboxProjection {
  effective: Project;
  synthPolicies: Map<string, Policy>;
  synthChains: Map<string, Chain>;
  synthRoutes: Map<string, Route>;
}

function buildSandboxProjection(project: Project, board: OverviewBoard): SandboxProjection {
  const draft = board.draft ?? emptyLayerDraft();
  const draftPolicyIds = new Set(draft.policies.map((p) => p.id));
  const draftChainIds = new Set(draft.chains.map((c) => c.id));
  const draftRouteById = new Map(draft.routes.map((r) => [r.id, r]));
  const omittedRouteIds = new Set(draft.omittedRouteIds ?? []);

  const sourceKeys = new Set<string>([...(draft.sourceCardKeys ?? []), ...board.cards]);

  const importedPolicyIds = new Set<string>();
  const importedChainIds = new Set<string>();
  const synthPolicies = new Map<string, Policy>();
  const synthChains = new Map<string, Chain>();

  const mainPolicyById = new Map(project.policies.map((p) => [p.id, p]));
  const mainChainById = new Map(project.chains.map((c) => [c.id, c]));

  // Resolve the full upstream graph, without importing unrelated routes or
  // forcing dependency cards onto the canvas. Set traversal also handles cycles.
  const reachable = new Set(sourceKeys);
  const follow = (ref: PolicyMember) => {
    if (ref.kind === 'policy' || ref.kind === 'chain') reachable.add(exitRefCardKey(ref));
  };
  for (const policy of draft.policies) policy.members.forEach(follow);
  for (const chain of draft.chains) follow(chain.via);
  for (const key of reachable) {
    if (key.startsWith('policy:')) {
      const id = key.slice('policy:'.length);
      if (!id) continue;
      if (sourceKeys.has(key) && (mainPolicyById.has(id) || draftPolicyIds.has(id))) {
        importedPolicyIds.add(id);
      }
      if (!draftPolicyIds.has(id)) {
        const mainPol = mainPolicyById.get(id);
        if (mainPol) {
          synthPolicies.set(id, mainPol);
          mainPol.members.forEach(follow);
        }
      }
    } else if (key.startsWith('chain:')) {
      const id = key.slice('chain:'.length);
      if (!id) continue;
      if (sourceKeys.has(key) && (mainChainById.has(id) || draftChainIds.has(id))) {
        importedChainIds.add(id);
      }
      if (!draftChainIds.has(id)) {
        const mainChain = mainChainById.get(id);
        if (mainChain) {
          synthChains.set(id, mainChain);
          follow(mainChain.via);
        }
      }
    }
  }

  // Synthesize main routes targeting imported policies/chains so their route chips are
  // immediately visible, splittable & re-wireable without creating spurious diffs.
  const synthRoutes = new Map<string, Route>();
  const relevantMainRoutes: Route[] = [];
  for (const r of project.routes) {
    if (omittedRouteIds.has(r.id)) continue;
    const targetsImported =
      (r.target.kind === 'policy' && importedPolicyIds.has(r.target.policyId)) ||
      (r.target.kind === 'chain' && importedChainIds.has(r.target.chainId));
    if (!targetsImported) continue;
    relevantMainRoutes.push(r);
    if (!draftRouteById.has(r.id)) {
      synthRoutes.set(r.id, r);
    }
  }

  // Merge routes cleanly:
  // 1. Imported main routes in main's relative order (using draft override when edited).
  // 2. Newly added non-exception draft routes (placed before synthesized routes when present,
  //    or in exact draft order when no synthesized routes exist).
  // 3. Exception draft routes inserted before an explicit priority anchor or their parent.
  const placedDraftIds = new Set<string>();
  const baseRoutes: Route[] = [];
  for (const mr of relevantMainRoutes) {
    const overridden = draftRouteById.get(mr.id);
    if (overridden) {
      if (!overridden.exceptionOf) {
        baseRoutes.push(overridden);
        placedDraftIds.add(overridden.id);
      }
    } else {
      const synth = synthRoutes.get(mr.id);
      if (synth) baseRoutes.push(synth);
    }
  }

  const unplacedNonExceptions: Route[] = [];
  const unplacedExceptions: Route[] = [];
  for (const dr of draft.routes) {
    if (placedDraftIds.has(dr.id)) continue;
    if (dr.exceptionOf) unplacedExceptions.push(dr);
    else unplacedNonExceptions.push(dr);
  }

  const mergedRoutes: Route[] = [...unplacedNonExceptions, ...baseRoutes];
  for (const exc of unplacedExceptions) {
    const parentIdx = mergedRoutes.findIndex((r) => r.id === exc.exceptionOf);
    const priority = mergedRoutes.findIndex(r => r.id === exc.priorityBeforeId);
    if (priority >= 0 && (parentIdx < 0 || priority < parentIdx)) {
      mergedRoutes.splice(priority, 0, exc);
    } else if (parentIdx >= 0) {
      mergedRoutes.splice(parentIdx, 0, exc);
    } else {
      mergedRoutes.push(exc);
    }
  }

  const effective: Project = {
    ...project,
    policies: [...draft.policies, ...synthPolicies.values()],
    chains: [...draft.chains, ...synthChains.values()],
    routes: mergedRoutes,
    final: draft.final ?? { kind: 'builtin', name: 'PROXY' },
    settings: {
      ...project.settings,
      ruleSets: mergeRuleSets(project.settings.ruleSets, draft.ruleSets),
    },
  };

  return {
    effective,
    synthPolicies,
    synthChains,
    synthRoutes,
  };
}

/**
 * Project a virtual `Project` for a board:
 * - For main (`boardId === null`) or non-sandbox view boards, returns `project` unchanged.
 * - For sandbox boards, combines `project.subscriptions` & `project.manualNodes` (shared pools)
 *   with `board.draft` and clean zero-wire shells of imported main cards.
 */
export function projectForBoard(project: Project, boardId: string | null): Project {
  const board = findBoard(project, boardId);
  if (!board || board.mode !== 'sandbox' || !board.draft) return project;
  return buildSandboxProjection(project, board).effective;
}

/**
 * Apply an updater against `projectForBoard(project, boardId)`:
 * - On main or regular view layers, directly runs `updater(project)`.
 * - On sandbox layers, persists policy/chain/route/final/ruleSet edits strictly into `board.draft`,
 *   syncs shared `subscriptions` & `manualNodes` edits onto `project`, adds newly created card keys
 *   onto `board.cards`, and leaves main `project.policies`/`chains`/`routes`/`final`/`settings` untouched.
 */
export function commitOnBoard(
  project: Project,
  boardId: string | null,
  updater: (effective: Project) => Project,
): Project {
  const board = findBoard(project, boardId);
  if (!board || board.mode !== 'sandbox' || !board.draft) {
    return updater(project);
  }

  const projection = buildSandboxProjection(project, board);
  const nextEffective = updater(projection.effective);
  if (nextEffective === projection.effective) return project;

  // 1. Policies persisted into draft (skip untouched synthesized shells)
  const nextDraftPolicies: Policy[] = [];
  for (const p of nextEffective.policies) {
    const shell = projection.synthPolicies.get(p.id);
    if (shell && JSON.stringify(p) === JSON.stringify(shell)) continue;
    nextDraftPolicies.push(p);
  }

  // 2. Chains persisted into draft (skip untouched synthesized shells)
  const nextDraftChains: Chain[] = [];
  for (const c of nextEffective.chains) {
    const shell = projection.synthChains.get(c.id);
    if (shell && JSON.stringify(c) === JSON.stringify(shell)) continue;
    nextDraftChains.push(c);
  }

  // 3. Routes persisted into draft (skip untouched synthesized routes; track deleted synthesized ones)
  const nextEffRouteIds = new Set(nextEffective.routes.map((r) => r.id));
  const nextDraftRoutes: Route[] = [];
  for (const r of nextEffective.routes) {
    const synth = projection.synthRoutes.get(r.id);
    if (synth && JSON.stringify(r) === JSON.stringify(synth)) continue;
    nextDraftRoutes.push(r);
  }

  const nextOmittedSet = new Set(board.draft.omittedRouteIds ?? []);
  for (const synthId of projection.synthRoutes.keys()) {
    if (!nextEffRouteIds.has(synthId)) {
      nextOmittedSet.add(synthId);
    }
  }
  for (const id of nextEffRouteIds) {
    nextOmittedSet.delete(id);
  }

  // 4. Final (only store in draft if explicitly changed or already present in draft)
  const finalChanged =
    JSON.stringify(nextEffective.final) !== JSON.stringify(projection.effective.final);
  const nextDraftFinal = finalChanged ? nextEffective.final : board.draft.final;

  // 5. RuleSets (only store new or modified entries relative to main)
  const mainRuleSetById = new Map(project.settings.ruleSets.map((r) => [r.id, r]));
  const prevDraftRuleSetIds = new Set(board.draft.ruleSets.map((r) => r.id));
  const nextDraftRuleSets: RuleSetEntry[] = [];
  for (const rs of nextEffective.settings.ruleSets) {
    const mainRs = mainRuleSetById.get(rs.id);
    if (!mainRs || JSON.stringify(rs) !== JSON.stringify(mainRs) || prevDraftRuleSetIds.has(rs.id)) {
      nextDraftRuleSets.push(rs);
    }
  }

  // 6. Track newly created & deleted card keys to keep board.cards in sync
  const prevSubIds = new Set(projection.effective.subscriptions.map((s) => s.id));
  const nextSubIds = new Set(nextEffective.subscriptions.map((s) => s.id));
  const prevPolIds = new Set(projection.effective.policies.map((p) => p.id));
  const nextPolIds = new Set(nextEffective.policies.map((p) => p.id));
  const prevChainIds = new Set(projection.effective.chains.map((c) => c.id));
  const nextChainIds = new Set(nextEffective.chains.map((c) => c.id));

  const addedCardKeys: string[] = [];
  for (const s of nextEffective.subscriptions) {
    if (!prevSubIds.has(s.id)) addedCardKeys.push(`sub:${s.id}`);
  }
  if (projection.effective.manualNodes.length === 0 && nextEffective.manualNodes.length > 0) {
    addedCardKeys.push(MANUAL_KEY);
  }
  for (const p of nextEffective.policies) {
    if (!prevPolIds.has(p.id)) addedCardKeys.push(`policy:${p.id}`);
  }
  for (const c of nextEffective.chains) {
    if (!prevChainIds.has(c.id)) addedCardKeys.push(`chain:${c.id}`);
  }
  // Ensure newly added or retargeted routes' exit cards (including `node:*` and `builtin:*`) appear on the sandbox
  const prevRouteById = new Map(projection.effective.routes.map((r) => [r.id, r]));
  for (const r of nextEffective.routes) {
    const prevRoute = prevRouteById.get(r.id);
    if (!prevRoute || !sameExitRef(prevRoute.target, r.target)) {
      addedCardKeys.push(exitRefCardKey(r.target));
    }
  }

  const removedCardKeys = new Set<string>();
  for (const id of prevSubIds) {
    if (!nextSubIds.has(id)) removedCardKeys.add(`sub:${id}`);
  }
  if (projection.effective.manualNodes.length > 0 && nextEffective.manualNodes.length === 0) {
    removedCardKeys.add(MANUAL_KEY);
  }
  for (const id of prevPolIds) {
    if (!nextPolIds.has(id)) removedCardKeys.add(`policy:${id}`);
  }
  for (const id of prevChainIds) {
    if (!nextChainIds.has(id)) removedCardKeys.add(`chain:${id}`);
  }

  // Preserve any layout updates the updater applied to the board (e.g. connectLocalEntry)
  const baseWithLayout: Project = {
    ...project,
    updatedAt: new Date().toISOString(),
    subscriptions: nextEffective.subscriptions,
    manualNodes: nextEffective.manualNodes,
    layout: nextEffective.layout ?? project.layout,
  };

  return mapBoardInProject(baseWithLayout, board.id, (cur) => {
    const filteredCards = cur.cards.filter((k) => !removedCardKeys.has(k));
    const nextCards = [...new Set([...filteredCards, ...addedCardKeys])];
    const nextLocalEntryTargets = cur.localEntryTargets
      ? cur.localEntryTargets.filter((k) => !removedCardKeys.has(k))
      : cur.localEntryTargets;
    const prevSourceKeys = cur.draft?.sourceCardKeys ?? board.draft?.sourceCardKeys ?? [];
    const nextSourceKeys = prevSourceKeys.filter((k) => !removedCardKeys.has(k));

    // Preserve proxyTakeoverExit unless its target policy/chain was deleted from the sandbox
    const prevTakeover = cur.draft?.proxyTakeoverExit ?? board.draft?.proxyTakeoverExit;
    let nextTakeover: ExitRef | undefined = prevTakeover;
    if (prevTakeover) {
      if (
        (prevTakeover.kind === 'policy' && !nextPolIds.has(prevTakeover.policyId)) ||
        (prevTakeover.kind === 'chain' && !nextChainIds.has(prevTakeover.chainId))
      ) {
        nextTakeover = undefined;
      }
    }

    const nextDraft: LayerDraft = {
      policies: nextDraftPolicies,
      chains: nextDraftChains,
      routes: nextDraftRoutes,
      ...(nextDraftFinal ? { final: nextDraftFinal } : {}),
      ruleSets: nextDraftRuleSets,
      ...(nextSourceKeys.length > 0 ? { sourceCardKeys: nextSourceKeys } : {}),
      ...(nextOmittedSet.size > 0 ? { omittedRouteIds: [...nextOmittedSet] } : {}),
      ...(nextTakeover ? { proxyTakeoverExit: nextTakeover } : {}),
    };

    const nextPositions = cur.positions
      ? Object.fromEntries(
          Object.entries(cur.positions).filter(([k]) => !removedCardKeys.has(k)),
        )
      : cur.positions;

    return {
      ...cur,
      cards: nextCards,
      ...(nextPositions !== undefined ? { positions: nextPositions } : {}),
      ...(nextLocalEntryTargets !== undefined ? { localEntryTargets: nextLocalEntryTargets } : {}),
      draft: nextDraft,
    };
  });
}

// ---------- Apply / Override Planning & Execution ----------

interface ApplyPlan {
  board: OverviewBoard;
  draft: LayerDraft;
  policyItems: SandboxApplyItem[];
  chainItems: SandboxApplyItem[];
  routeItems: SandboxApplyItem[];
  policyIdMap: Map<string, string>;
  chainIdMap: Map<string, string>;
  routeIdMap: Map<string, string>;
  ruleSetIdMap: Map<string, string>;
  ruleSetsAdded: number;
  finalChanged: boolean;
  remappedFinal?: ExitRef;
}

function routePureRuleSetKey(route: Route, remapRuleSetId: (id: string) => string): string | null {
  if (route.matches.length === 0) return null;
  const ids: string[] = [];
  for (const m of route.matches) {
    if (m.kind !== 'ruleset') return null;
    ids.push(remapRuleSetId(m.ruleSetId));
  }
  return [...new Set(ids)].sort().join('|');
}

function routePrimaryRuleSetId(route: Route, remapRuleSetId: (id: string) => string): string | null {
  const ids = [
    ...new Set(
      route.matches
        .filter((m): m is Extract<RouteMatch, { kind: 'ruleset' }> => m.kind === 'ruleset')
        .map((m) => remapRuleSetId(m.ruleSetId)),
    ),
  ];
  return ids.length === 1 ? ids[0] : null;
}

function buildApplyPlan(
  project: Project,
  board: OverviewBoard,
  overrideByName: boolean,
): ApplyPlan {
  const draft = board.draft ?? emptyLayerDraft();

  // 1. RuleSets mapping (by id or matching URL)
  const ruleSetIdMap = new Map<string, string>();
  let ruleSetsAdded = 0;
  for (const drs of draft.ruleSets) {
    const byId = project.settings.ruleSets.find((m) => m.id === drs.id);
    if (byId) {
      ruleSetIdMap.set(drs.id, byId.id);
      continue;
    }
    const byUrl = project.settings.ruleSets.find((m) => ruleSetsMatchByUrl(m, drs));
    if (byUrl) {
      ruleSetIdMap.set(drs.id, byUrl.id);
      continue;
    }
    ruleSetsAdded += 1;
  }
  const remapRuleSetId = (id: string) => ruleSetIdMap.get(id) ?? id;

  // 2. Policies matching (by id, or by name when overrideByName)
  const policyIdMap = new Map<string, string>();
  const claimedPolicyIds = new Set<string>();
  const policyItems: SandboxApplyItem[] = [];
  for (const dp of draft.policies) {
    let target = project.policies.find((m) => m.id === dp.id && !claimedPolicyIds.has(m.id));
    if (!target && overrideByName) {
      const key = normName(dp.name);
      target = project.policies.find((m) => normName(m.name) === key && !claimedPolicyIds.has(m.id));
    }
    if (target) {
      claimedPolicyIds.add(target.id);
      policyIdMap.set(dp.id, target.id);
      policyItems.push({
        id: dp.id,
        name: dp.name,
        action: 'override',
        targetMainId: target.id,
        targetMainName: target.name,
      });
    } else {
      policyItems.push({
        id: dp.id,
        name: dp.name,
        action: 'add',
      });
    }
  }

  // 3. Chains matching (by id, or by name when overrideByName)
  const chainIdMap = new Map<string, string>();
  const claimedChainIds = new Set<string>();
  const chainItems: SandboxApplyItem[] = [];
  for (const dc of draft.chains) {
    let target = project.chains.find((m) => m.id === dc.id && !claimedChainIds.has(m.id));
    if (!target && overrideByName) {
      const key = normName(dc.name);
      target = project.chains.find((m) => normName(m.name) === key && !claimedChainIds.has(m.id));
    }
    if (target) {
      claimedChainIds.add(target.id);
      chainIdMap.set(dc.id, target.id);
      chainItems.push({
        id: dc.id,
        name: dc.name,
        action: 'override',
        targetMainId: target.id,
        targetMainName: target.name,
      });
    } else {
      chainItems.push({
        id: dc.id,
        name: dc.name,
        action: 'add',
      });
    }
  }

  // 4. Routes matching (by id, or by name / matching rulesetId when overrideByName)
  const routeIdMap = new Map<string, string>();
  const claimedRouteIds = new Set<string>();
  const routeItems: SandboxApplyItem[] = [];
  for (const dr of draft.routes) {
    let target = project.routes.find((m) => m.id === dr.id && !claimedRouteIds.has(m.id));
    if (!target && overrideByName) {
      const nameKey = normName(dr.name);
      target = project.routes.find((m) => normName(m.name) === nameKey && !claimedRouteIds.has(m.id));
    }
    if (!target && overrideByName) {
      const rsKey = routePureRuleSetKey(dr, remapRuleSetId);
      if (rsKey) {
        target = project.routes.find(
          (m) => !claimedRouteIds.has(m.id) && routePureRuleSetKey(m, (x) => x) === rsKey,
        );
      }
      if (!target) {
        const primaryRsId = routePrimaryRuleSetId(dr, remapRuleSetId);
        if (primaryRsId) {
          target = project.routes.find(
            (m) => !claimedRouteIds.has(m.id) && routePrimaryRuleSetId(m, (x) => x) === primaryRsId,
          );
        }
      }
    }
    if (target) {
      claimedRouteIds.add(target.id);
      routeIdMap.set(dr.id, target.id);
      routeItems.push({
        id: dr.id,
        name: dr.name,
        action: 'override',
        targetMainId: target.id,
        targetMainName: target.name,
      });
    } else {
      routeItems.push({
        id: dr.id,
        name: dr.name,
        action: 'add',
      });
    }
  }

  // 5. Final
  const remapExitRef = (ref: ExitRef): ExitRef => {
    if (ref.kind === 'policy') return { kind: 'policy', policyId: policyIdMap.get(ref.policyId) ?? ref.policyId };
    if (ref.kind === 'chain') return { kind: 'chain', chainId: chainIdMap.get(ref.chainId) ?? ref.chainId };
    return ref;
  };
  const remappedFinal = draft.final ? remapExitRef(draft.final) : undefined;
  const finalChanged = Boolean(remappedFinal && !sameExitRef(remappedFinal, project.final));

  return {
    board,
    draft,
    policyItems,
    chainItems,
    routeItems,
    policyIdMap,
    chainIdMap,
    routeIdMap,
    ruleSetIdMap,
    ruleSetsAdded,
    finalChanged,
    remappedFinal,
  };
}

// ---------- Cycle & Placement Helpers ----------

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

function exitRefReachesPolicyInGraph(
  policies: Policy[],
  chains: Chain[],
  startRef: ExitRef,
  targetPolicyId: string,
): boolean {
  const policyById = new Map(policies.map((p) => [p.id, p]));
  const chainById = new Map(chains.map((c) => [c.id, c]));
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

function hasAnyChainCycleInGraph(
  project: Project,
  policies: Policy[],
  chains: Chain[],
): boolean {
  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const policyById = new Map(policies.map((p) => [p.id, p]));
  const chainById = new Map(chains.map((c) => [c.id, c]));

  for (const chain of chains) {
    const visitedPolicies = new Set<string>();
    const visitedChains = new Set<string>([chain.id]);
    const landing = chain.landing;

    const visitNodeRef = (nodeRef: NodeRef): boolean => sameNodeRef(nodeRef, landing);

    const visitPolicy = (policy: Policy): boolean => {
      if (visitedPolicies.has(policy.id)) return false;
      visitedPolicies.add(policy.id);
      for (const m of policy.members) {
        if (m.kind === 'chain') {
          if (m.chainId === chain.id) return true;
          if (!visitedChains.has(m.chainId)) {
            visitedChains.add(m.chainId);
            const nextChain = chainById.get(m.chainId);
            if (nextChain && (visitNodeRef(nextChain.landing) || visitExit(nextChain.via))) {
              return true;
            }
          }
        } else if (m.kind === 'policy') {
          const nextPol = policyById.get(m.policyId);
          if (nextPol && visitPolicy(nextPol)) return true;
        } else if (m.kind === 'node') {
          if (visitNodeRef(m.node)) return true;
        } else if (m.kind === 'builtin' && m.name === 'PROXY') {
          if (landing.kind === 'sub' && subById.get(landing.subscriptionId)?.kind === 'airport') {
            return true;
          }
        } else if (m.kind === 'filter') {
          if (landing.kind === 'sub' && m.filter.subscriptionIds.includes(landing.subscriptionId)) {
            const sub = subById.get(landing.subscriptionId);
            const candidates: CachedNode[] = sub?.cache?.nodes?.length
              ? sub.cache.nodes
              : [{ name: landing.nodeName, type: 'unknown' }];
            if (matchNodesByFilter(candidates, m.filter).some((n) => n.name === landing.nodeName)) {
              return true;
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
        return visitNodeRef(nextChain.landing) || visitExit(nextChain.via);
      }
      if (exitRef.kind === 'policy') {
        const pol = policyById.get(exitRef.policyId);
        return pol ? visitPolicy(pol) : false;
      }
      if (exitRef.kind === 'node') return visitNodeRef(exitRef.node);
      if (exitRef.kind === 'builtin' && exitRef.name === 'PROXY') {
        return landing.kind === 'sub' && subById.get(landing.subscriptionId)?.kind === 'airport';
      }
      return false;
    };

    if (visitExit(chain.via)) return true;
  }

  return false;
}

function replaceProxyMemberInPlace(
  members: PolicyMember[],
  replacement: PolicyMember,
): PolicyMember[] {
  const replaced = members.map((m) =>
    m.kind === 'builtin' && m.name === 'PROXY' ? replacement : m,
  );
  let seenReplacement = false;
  const out: PolicyMember[] = [];
  for (const m of replaced) {
    const isRep =
      (replacement.kind === 'policy' &&
        m.kind === 'policy' &&
        m.policyId === replacement.policyId) ||
      (replacement.kind === 'chain' &&
        m.kind === 'chain' &&
        m.chainId === replacement.chainId);
    if (isRep) {
      if (seenReplacement) continue;
      seenReplacement = true;
    }
    out.push(m);
  }
  return out;
}

const BROAD_RULESET_HINT_RE =
  /(?:^|[-_/\s.])(global|proxy|china|chinadomain|cn|cncidr|direct|lan|gfw|geolocation-!cn|domestic|overseas)(?:$|[-_/\s.])/i;

/**
 * Granularity tier for a route (lower = finer / higher priority, higher = broader / lower priority).
 * Used to place newly added standalone sandbox routes above broader rules without reverse-shadowing
 * finer existing rules.
 */
function routeCoarseness(route: Route, ruleSetById: Map<string, RuleSetEntry>): number {
  if (route.matches.length === 0) return 3;
  let maxTier = 0;
  for (const m of route.matches) {
    if (m.kind === 'preset') {
      maxTier = Math.max(maxTier, 4);
    } else if (m.kind === 'raw') {
      const upper = m.line.trim().toUpperCase();
      maxTier = Math.max(
        maxTier,
        upper.startsWith('FINAL,') || upper.startsWith('MATCH,') || upper.startsWith('GEOIP,')
          ? 4
          : 3,
      );
    } else if (m.kind === 'ruleset') {
      const rs = ruleSetById.get(m.ruleSetId);
      const hintText = `${m.ruleSetId} ${rs?.name ?? ''} ${rs?.shadowrocketUrl ?? ''} ${rs?.mihomo?.url ?? ''}`;
      maxTier = Math.max(maxTier, BROAD_RULESET_HINT_RE.test(hintText) ? 4 : 3);
    } else {
      const t = m.type.toUpperCase();
      if (t === 'GEOIP') {
        maxTier = Math.max(maxTier, 4);
      } else if (t === 'GEOSITE') {
        const val = m.value.trim().toLowerCase();
        maxTier = Math.max(
          maxTier,
          val === 'cn' || val === 'geolocation-!cn' || val === 'private' ? 4 : 3,
        );
      } else if (t === 'IP-ASN') {
        maxTier = Math.max(maxTier, 3);
      } else if (
        t === 'DOMAIN-KEYWORD' ||
        t === 'DOMAIN-REGEX' ||
        t === 'URL-REGEX' ||
        t === 'DOMAIN-WILDCARD'
      ) {
        maxTier = Math.max(maxTier, 2);
      } else if (t === 'IP-CIDR' || t === 'IP-CIDR6') {
        const prefixStr = m.value.split('/')[1];
        const prefix = prefixStr !== undefined ? Number(prefixStr) : NaN;
        if (t === 'IP-CIDR') {
          maxTier = Math.max(
            maxTier,
            Number.isFinite(prefix) && prefix >= 32
              ? 0
              : Number.isFinite(prefix) && prefix >= 24
                ? 1
                : 2,
          );
        } else {
          maxTier = Math.max(
            maxTier,
            Number.isFinite(prefix) && prefix >= 128
              ? 0
              : Number.isFinite(prefix) && prefix >= 64
                ? 1
                : 2,
          );
        }
      } else if (t === 'DOMAIN-SUFFIX') {
        maxTier = Math.max(maxTier, 1);
      } else {
        maxTier = Math.max(maxTier, 0);
      }
    }
  }
  return maxTier;
}

function routeCoversOther(a: Route, b: Route): boolean {
  const aRules = a.matches.filter((m): m is Extract<RouteMatch, { kind: 'rule' }> => m.kind === 'rule');
  const bRules = b.matches.filter((m): m is Extract<RouteMatch, { kind: 'rule' }> => m.kind === 'rule');
  if (aRules.length === 0 || bRules.length === 0) return false;
  for (const ma of aRules) {
    for (const mb of bRules) {
      if (covers({ type: ma.type, value: ma.value }, { type: mb.type, value: mb.value }) === 'full') {
        return true;
      }
    }
  }
  return false;
}

function routeStrictlyCoversOther(a: Route, b: Route): boolean {
  return routeCoversOther(a, b) && !routeCoversOther(b, a);
}

interface RouteBlock {
  start: number;
  end: number; // exclusive
  parent: Route;
}

/**
 * Partition `routes` into atomic top-level blocks (attached exception routes + their parent route)
 * so smart insertion never splits an exception route away from its parent.
 */
function splitAtomicRouteBlocks(routes: Route[]): RouteBlock[] {
  const blocks: RouteBlock[] = [];
  let i = 0;
  while (i < routes.length) {
    const cur = routes[i];
    if (cur.exceptionOf) {
      const parentId = cur.exceptionOf;
      let j = i;
      while (j < routes.length && routes[j].exceptionOf === parentId) j += 1;
      if (j < routes.length && routes[j].id === parentId) {
        blocks.push({ start: i, end: j + 1, parent: routes[j] });
        i = j + 1;
      } else {
        blocks.push({ start: i, end: j, parent: routes[j - 1] });
        i = j;
      }
    } else {
      blocks.push({ start: i, end: i + 1, parent: cur });
      i += 1;
    }
  }
  return blocks;
}

function insertStandaloneRoutesSmart(
  existingRoutes: Route[],
  additions: Route[],
  ruleSetById: Map<string, RuleSetEntry>,
  projectShell: Project,
): Route[] {
  let routes = [...existingRoutes];
  let batchCursor = 0;

  for (const dr of additions) {
    const candTier = routeCoarseness(dr, ruleSetById);
    const blocks = splitAtomicRouteBlocks(routes);

    // 1. Find earliest block that would shadow `dr` or is strictly broader than `dr`
    let upperBound = routes.length;
    for (const block of blocks) {
      let coversCandidate = false;
      for (let k = block.start; k < block.end; k += 1) {
        const r = routes[k];
        if (r.enabled !== false && !sameExitRef(r.target, dr.target) && routeCoversOther(r, dr)) {
          coversCandidate = true;
          break;
        }
      }
      const parentTier = routeCoarseness(block.parent, ruleSetById);
      if (coversCandidate || parentTier > candTier) {
        upperBound = block.start;
        break;
      }
    }

    // 2. Avoid reverse-shadowing any finer existing block above `upperBound`
    let lowerBound = 0;
    for (const block of blocks) {
      if (block.end > upperBound) break;
      let candidateCoversExisting = false;
      for (let k = block.start; k < block.end; k += 1) {
        const r = routes[k];
        if (
          r.enabled !== false &&
          !sameExitRef(r.target, dr.target) &&
          routeStrictlyCoversOther(dr, r)
        ) {
          candidateCoversExisting = true;
          break;
        }
      }
      const parentTier = routeCoarseness(block.parent, ruleSetById);
      if (candidateCoversExisting || parentTier < candTier) {
        lowerBound = Math.max(lowerBound, block.end);
      }
    }

    // Keep relative order of newly added routes from the same draft batch, never pushing to bottom
    const insertIdx = Math.min(upperBound, Math.max(lowerBound, batchCursor));
    routes.splice(insertIdx, 0, dr);

    // Extra safety pass with planRoutePlacement in case of complex CIDR/regex/wildcard overlap above
    const placement = planRoutePlacement(
      { ...projectShell, routes },
      dr.id,
      'shadowrocket',
      {},
    );
    if (placement?.kind === 'auto') {
      routes = [...placement.project.routes];
      const movedIdx = routes.findIndex((r) => r.id === dr.id);
      batchCursor = movedIdx >= 0 ? movedIdx + 1 : insertIdx + 1;
    } else {
      batchCursor = insertIdx + 1;
    }
  }

  return routes;
}

// ---------- Merged Graph + Proxy Takeover Resolution ----------

interface ComputedProxyTakeover {
  preview: SandboxProxyTakeoverPreview;
  targetExit: ExitRef;
  affectedRouteIds: Set<string>;
  affectsFinal: boolean;
  affectedPolicyIds: Set<string>;
  policiesAfterMemberReplace: Policy[];
}

interface MergedGraphResult {
  nextRuleSets: RuleSetEntry[];
  nextPolicies: Policy[];
  nextChains: Chain[];
  touchedCardKeys: string[];
  proxyTakeover?: ComputedProxyTakeover;
}

function computeMergedGraphAndTakeover(
  project: Project,
  plan: ApplyPlan,
): MergedGraphResult {
  const remapPolicyId = (id: string) => plan.policyIdMap.get(id) ?? id;
  const remapChainId = (id: string) => plan.chainIdMap.get(id) ?? id;
  const remapRouteId = (id: string) => plan.routeIdMap.get(id) ?? id;
  const remapRuleSetId = (id: string) => plan.ruleSetIdMap.get(id) ?? id;

  const remapExitRef = (ref: ExitRef): ExitRef => {
    if (ref.kind === 'policy') return { kind: 'policy', policyId: remapPolicyId(ref.policyId) };
    if (ref.kind === 'chain') return { kind: 'chain', chainId: remapChainId(ref.chainId) };
    return ref;
  };

  const remapPolicyMember = (m: PolicyMember): PolicyMember => {
    if (m.kind === 'policy') return { kind: 'policy', policyId: remapPolicyId(m.policyId) };
    if (m.kind === 'chain') return { kind: 'chain', chainId: remapChainId(m.chainId) };
    return m;
  };

  // 1. Merge RuleSets
  const nextRuleSets = [...project.settings.ruleSets];
  for (const drs of plan.draft.ruleSets) {
    const mappedId = remapRuleSetId(drs.id);
    const idx = nextRuleSets.findIndex((r) => r.id === mappedId);
    if (idx >= 0) {
      const existing = nextRuleSets[idx];
      nextRuleSets[idx] = {
        ...existing,
        ...drs,
        id: existing.id,
        shadowrocketUrl: drs.shadowrocketUrl ?? existing.shadowrocketUrl,
        mihomo: drs.mihomo ?? existing.mihomo,
      };
    } else {
      nextRuleSets.push(drs);
    }
  }

  // 2. Merge Policies & Chains
  const nextPolicies = [...project.policies];
  const nextChains = [...project.chains];
  const touchedCardKeys: string[] = [];
  const draftTouchedPolicyIds = new Set<string>();

  const overriddenMainPolicyIds = new Set<string>(
    plan.policyItems
      .filter((it) => it.action === 'override' && Boolean(it.targetMainId))
      .map((it) => it.targetMainId!),
  );
  const overriddenMainChainIds = new Set<string>(
    plan.chainItems
      .filter((it) => it.action === 'override' && Boolean(it.targetMainId))
      .map((it) => it.targetMainId!),
  );

  // Reserved names start with builtins, subscriptions, and all UNTOUCHED main policies/chains;
  // every overridden and added policy/chain is deduped against this list and appended as it finalizes.
  const reservedGlobalNames: string[] = [
    'DIRECT',
    'REJECT',
    'PROXY',
    ...project.subscriptions.map((s) => s.name),
    ...project.policies.filter((p) => !overriddenMainPolicyIds.has(p.id)).map((p) => p.name),
    ...project.chains.filter((c) => !overriddenMainChainIds.has(c.id)).map((c) => c.name),
  ];

  // Apply policy overrides first (deduped against other names so renames never collide)
  const policyItemById = new Map(plan.policyItems.map((it) => [it.id, it]));
  for (const dp of plan.draft.policies) {
    const item = policyItemById.get(dp.id)!;
    if (item.action !== 'override' || !item.targetMainId) continue;
    const idx = nextPolicies.findIndex((p) => p.id === item.targetMainId);
    if (idx < 0) continue;
    const uniqueName = dedupeName(dp.name, reservedGlobalNames);
    reservedGlobalNames.push(uniqueName);
    const remapped: Policy = {
      ...dp,
      id: item.targetMainId,
      name: uniqueName,
      members: dp.members.map(remapPolicyMember),
      ...(dp.autoForRouteId
        ? {
            autoForRouteId:
              dp.autoForRouteId === '__FINAL__'
                ? '__FINAL__'
                : remapRouteId(dp.autoForRouteId),
          }
        : {}),
    };
    nextPolicies[idx] = remapped;
    touchedCardKeys.push(`policy:${item.targetMainId}`);
    draftTouchedPolicyIds.add(item.targetMainId);
  }
  for (const dp of plan.draft.policies) {
    const item = policyItemById.get(dp.id)!;
    if (item.action !== 'add') continue;
    const uniqueName = dedupeName(dp.name, reservedGlobalNames);
    reservedGlobalNames.push(uniqueName);
    const remapped: Policy = {
      ...dp,
      name: uniqueName,
      members: dp.members.map(remapPolicyMember),
      ...(dp.autoForRouteId
        ? {
            autoForRouteId:
              dp.autoForRouteId === '__FINAL__'
                ? '__FINAL__'
                : remapRouteId(dp.autoForRouteId),
          }
        : {}),
    };
    nextPolicies.push(remapped);
    touchedCardKeys.push(`policy:${remapped.id}`);
    draftTouchedPolicyIds.add(remapped.id);
  }

  // Apply chain overrides first (deduped against other names), then additions
  const chainItemById = new Map(plan.chainItems.map((it) => [it.id, it]));
  for (const dc of plan.draft.chains) {
    const item = chainItemById.get(dc.id)!;
    if (item.action !== 'override' || !item.targetMainId) continue;
    const idx = nextChains.findIndex((c) => c.id === item.targetMainId);
    if (idx < 0) continue;
    const uniqueName = dedupeName(dc.name, reservedGlobalNames);
    reservedGlobalNames.push(uniqueName);
    const remapped: Chain = {
      ...dc,
      id: item.targetMainId,
      name: uniqueName,
      via: remapExitRef(dc.via),
    };
    nextChains[idx] = remapped;
    touchedCardKeys.push(`chain:${item.targetMainId}`);
  }
  for (const dc of plan.draft.chains) {
    const item = chainItemById.get(dc.id)!;
    if (item.action !== 'add') continue;
    const uniqueName = dedupeName(dc.name, reservedGlobalNames);
    reservedGlobalNames.push(uniqueName);
    const remapped: Chain = {
      ...dc,
      name: uniqueName,
      via: remapExitRef(dc.via),
    };
    nextChains.push(remapped);
    touchedCardKeys.push(`chain:${remapped.id}`);
  }

  // 3. Resolve optional PROXY takeover on the exact merged (nextPolicies, nextChains) graph
  let proxyTakeover: ComputedProxyTakeover | undefined;
  const rawTakeover = plan.draft.proxyTakeoverExit;
  if (rawTakeover && (rawTakeover.kind === 'policy' || rawTakeover.kind === 'chain')) {
    const targetExit = remapExitRef(rawTakeover);
    const targetName =
      targetExit.kind === 'policy'
        ? nextPolicies.find((p) => p.id === targetExit.policyId)?.name
        : targetExit.kind === 'chain'
          ? nextChains.find((c) => c.id === targetExit.chainId)?.name
          : undefined;

    if (targetName) {
      const draftOverriddenRouteIds = new Set<string>();
      for (const it of plan.routeItems) {
        if (it.action === 'override' && it.targetMainId) {
          draftOverriddenRouteIds.add(it.targetMainId);
        }
      }

      // 3a. Main routes directly targeting PROXY (excluding draft-overridden routes; never touching DIRECT/REJECT)
      const affectedRouteIds = new Set<string>();
      const affectedRouteLabels: string[] = [];
      for (const r of project.routes) {
        if (draftOverriddenRouteIds.has(r.id)) continue;
        if (r.target.kind === 'builtin' && r.target.name === 'PROXY') {
          affectedRouteIds.add(r.id);
          affectedRouteLabels.push(r.name);
        }
      }

      // 3b. FINAL fallback if PROXY and not explicitly overridden by draft.final
      const affectsFinal =
        !plan.draft.final &&
        project.final.kind === 'builtin' &&
        project.final.name === 'PROXY';

      // 3c. Untouched main policies referencing { kind: 'builtin', name: 'PROXY' } member
      const takeoverMember = exitRefToPolicyMember(targetExit);
      const affectedPolicyIds = new Set<string>();
      const affectedPolicyNames: string[] = [];
      const simulatedPolicies = [...nextPolicies];

      for (let i = 0; i < simulatedPolicies.length; i += 1) {
        const pol = simulatedPolicies[i];
        if (draftTouchedPolicyIds.has(pol.id)) continue;
        if (targetExit.kind === 'policy' && targetExit.policyId === pol.id) continue;
        if (!pol.members.some((m) => m.kind === 'builtin' && m.name === 'PROXY')) continue;

        // Cycle protection: skip if targetExit transitively references pol or creates any chain cycle
        if (exitRefReachesPolicyInGraph(simulatedPolicies, nextChains, targetExit, pol.id)) {
          continue;
        }
        const candidateMembers = replaceProxyMemberInPlace(pol.members, takeoverMember);
        const candidatePolicies = simulatedPolicies.map((p, idx) =>
          idx === i ? { ...p, members: candidateMembers } : p,
        );
        if (hasAnyChainCycleInGraph(project, candidatePolicies, nextChains)) {
          continue;
        }

        simulatedPolicies[i] = candidatePolicies[i];
        affectedPolicyIds.add(pol.id);
        affectedPolicyNames.push(pol.name);
      }

      proxyTakeover = {
        preview: {
          targetExit,
          targetName,
          affectedRouteCount: affectedRouteIds.size,
          affectedRouteLabels,
          affectsFinal,
          affectedPolicyMemberCount: affectedPolicyIds.size,
          affectedPolicyNames,
        },
        targetExit,
        affectedRouteIds,
        affectsFinal,
        affectedPolicyIds,
        policiesAfterMemberReplace: simulatedPolicies,
      };
    }
  }

  return {
    nextRuleSets,
    nextPolicies,
    nextChains,
    touchedCardKeys,
    proxyTakeover,
  };
}

/**
 * Compute an exact preview of what applying/overriding a sandbox board back into Main will change.
 */
function describeOverrides(main: Project, plan: ApplyPlan, merged: MergedGraphResult) {
  const next = { ...main, policies: merged.nextPolicies, chains: merged.nextChains };
  const label = (p: Project, m: PolicyMember) => {
    if (m.kind !== 'filter') return resolveExitRefName(p, m) ?? JSON.stringify(m);
    const f = m.filter;
    const sources = f.subscriptionIds.map(id => p.subscriptions.find(s => s.id === id)?.name ?? id);
    const include = f.includeRegex || f.keywordGroups.map(g => g.join(' / ')).join(' 且 ') || '全部';
    const exclude = f.excludeRegex || f.excludeKeywords.join(' / ');
    return sources.join('、') + ' · ' + include + (exclude ? ' 排除 ' + exclude : '');
  };
  const field = (key: string, a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b) ? [] : [`${key}   ${a ?? '无'} → ${b ?? '无'}`];
  const compareList = (a: string[], b: string[]) => {
    const rest = b.slice();
    const removed = a.filter(x => {
      const i = rest.indexOf(x);
      if (i < 0) return true;
      rest.splice(i, 1);
      return false;
    });
    const lines = [...removed.map(x => '− ' + x), ...rest.map(x => '+ ' + x)];
    return lines.length ? lines : field('顺序', a.join(' → '), b.join(' → '));
  };
  for (const item of plan.policyItems) {
    if (!item.targetMainId) continue;
    const a = main.policies.find(p => p.id === item.targetMainId)!;
    const b = merged.nextPolicies.find(p => p.id === a.id)!;
    item.changes = [
      ...field('名称', a.name, b.name), ...field('选择方式', POLICY_TYPE_LABEL[a.type], POLICY_TYPE_LABEL[b.type]), ...field('说明', a.note, b.note),
      ...field('默认代理', !!a.defaultProxy, !!b.defaultProxy),
      ...field('负载均衡', a.loadBalanceStrategy, b.loadBalanceStrategy),
      ...field('检测地址', a.healthCheck.url, b.healthCheck.url),
      ...field('检测间隔（秒）', a.healthCheck.intervalSec, b.healthCheck.intervalSec),
      ...field('超时（毫秒）', a.healthCheck.timeoutMs, b.healthCheck.timeoutMs),
      ...field('容差（毫秒）', a.healthCheck.toleranceMs, b.healthCheck.toleranceMs),
      ...field('仅在使用时检测', a.healthCheck.lazy ? '是' : '否', b.healthCheck.lazy ? '是' : '否'),
      ...compareList(a.members.map(m => label(main, m)), b.members.map(m => label(next, m))),
    ];
  }
  for (const item of plan.chainItems) {
    if (!item.targetMainId) continue;
    const a = main.chains.find(c => c.id === item.targetMainId)!;
    const b = merged.nextChains.find(c => c.id === a.id)!;
    item.changes = [...field('名称', a.name, b.name), ...field('前置', label(main, a.via), label(next, b.via)),
      ...field('说明', a.note, b.note),
      ...field('落地', resolveNodeRefName(main, a.landing), resolveNodeRefName(next, b.landing))];
  }
  const match = (m: RouteMatch) => {
    if (m.kind === 'ruleset') return (merged.nextRuleSets.find(r => r.id === (plan.ruleSetIdMap.get(m.ruleSetId) ?? m.ruleSetId))?.name ?? m.ruleSetId) + (m.noResolve ? ' (no-resolve)' : '');
    if (m.kind === 'rule') return m.type + ' ' + m.value + (m.noResolve ? ' (no-resolve)' : '');
    return m.kind === 'preset' ? m.preset : m.line;
  };
  const acceptedNames = (route: Route, routes: Route[]) =>
    (route.acceptedShadows ?? []).map(m => routes.find(r => r.id === m.byRouteId)?.name
      ?? main.routes.find(r => r.id === m.byRouteId)?.name ?? '已移除的分流').join('、') || '无';
  for (const item of plan.routeItems) {
    if (!item.targetMainId) continue;
    const a = main.routes.find(r => r.id === item.targetMainId)!;
    const b = plan.draft.routes.find(r => r.id === item.id)!;
    const via = b.target;
    const target = via.kind === 'policy' ? { ...via, policyId: plan.policyIdMap.get(via.policyId) ?? via.policyId }
      : via.kind === 'chain' ? { ...via, chainId: plan.chainIdMap.get(via.chainId) ?? via.chainId } : via;
    item.changes = [...field('名称', a.name, b.name), ...field('启用', a.enabled, b.enabled),
      ...field('出口', label(main, a.target), label(next, target)), ...field('说明', a.note, b.note),
      ...field('有意为之', acceptedNames(a, main.routes), acceptedNames(b, plan.draft.routes)),
      ...field('优先于', main.routes.find(r => r.id === a.priorityBeforeId)?.name,
        plan.draft.routes.find(r => r.id === b.priorityBeforeId)?.name ?? main.routes.find(r => r.id === b.priorityBeforeId)?.name),
      ...field('例外归属', a.exceptionOf, b.exceptionOf), ...compareList(a.matches.map(match), b.matches.map(match))];
  }
}

export function previewApplySandbox(
  project: Project,
  boardId: string,
  options?: { overrideByName?: boolean },
): SandboxApplyPreview {
  const board = findBoard(project, boardId);
  if (!board || board.mode !== 'sandbox' || !board.draft) {
    return {
      boardId,
      boardName: board?.name ?? '',
      policies: [],
      chains: [],
      routes: [],
      ruleSetsAdded: 0,
      finalChanged: false,
      totalChanges: 0,
    };
  }

  const overrideByName = options?.overrideByName ?? true;
  const plan = buildApplyPlan(project, board, overrideByName);
  const merged = computeMergedGraphAndTakeover(project, plan);
  describeOverrides(project, plan, merged);
  const takeoverPreview = merged.proxyTakeover?.preview;
  const takeoverHasEffect = Boolean(
    takeoverPreview &&
      (takeoverPreview.affectedRouteCount > 0 ||
        takeoverPreview.affectsFinal ||
        takeoverPreview.affectedPolicyMemberCount > 0),
  );
  const totalChanges =
    plan.policyItems.length +
    plan.chainItems.length +
    plan.routeItems.length +
    (plan.finalChanged ? 1 : 0) +
    (takeoverHasEffect ? 1 : 0);

  return {
    boardId: board.id,
    boardName: board.name,
    policies: plan.policyItems,
    chains: plan.chainItems,
    routes: plan.routeItems,
    ruleSetsAdded: plan.ruleSetsAdded,
    finalChanged: plan.finalChanged,
    ...(plan.finalChanged
      ? { previousFinal: project.final, nextFinal: plan.remappedFinal }
      : {}),
    ...(takeoverPreview ? { proxyTakeover: takeoverPreview } : {}),
    totalChanges,
  };
}

function remapCardKey(
  key: string,
  policyIdMap: Map<string, string>,
  chainIdMap: Map<string, string>,
): string {
  if (key.startsWith('policy:')) {
    const id = key.slice('policy:'.length);
    return `policy:${policyIdMap.get(id) ?? id}`;
  }
  if (key.startsWith('chain:')) {
    const id = key.slice('chain:'.length);
    return `chain:${chainIdMap.get(id) ?? id}`;
  }
  return key;
}

/**
 * Atomically merge/override a sandbox layer's draft back into the main Project in one pure step:
 * - Remaps all overridden policy, chain, route, and ruleset IDs across every reference (zero dangling IDs).
 * - Places newly added standalone routes using smart anti-shadowing placement (never blindly pushed to bottom)
 *   while preserving relative order and never reverse-shadowing finer existing rules.
 * - Places exception/split routes strictly immediately above their resolved main parent route.
 * - Applies `proxyTakeoverExit` (main PROXY routes, FINAL if PROXY, and untouched policy PROXY members in-place
 *   when `replaceProxyInPolicies === true`) with full cycle protection and without touching DIRECT/REJECT.
 * - Keeps the board (with cleared draft and remapped card keys) when `keepBoard !== false`,
 *   or removes it when `keepBoard === false`.
 */
export function applySandboxToMain(
  project: Project,
  boardId: string,
  options?: { keepBoard?: boolean; overrideByName?: boolean; replaceProxyInPolicies?: boolean },
): ApplySandboxResult {
  const board = findBoard(project, boardId);
  if (!board || board.mode !== 'sandbox' || !board.draft) {
    return { project, summary: '未找到有效的草稿图层', touchedCardKeys: [] };
  }

  const keepBoard = options?.keepBoard ?? true;
  const overrideByName = options?.overrideByName ?? true;
  const replaceProxyInPolicies = options?.replaceProxyInPolicies ?? false;
  const plan = buildApplyPlan(project, board, overrideByName);
  const merged = computeMergedGraphAndTakeover(project, plan);
  const takeover = merged.proxyTakeover;

  const takeoverApplies = Boolean(
    takeover &&
      (takeover.affectedRouteIds.size > 0 ||
        takeover.affectsFinal ||
        (replaceProxyInPolicies && takeover.affectedPolicyIds.size > 0)),
  );

  const hasChanges =
    plan.policyItems.length > 0 ||
    plan.chainItems.length > 0 ||
    plan.routeItems.length > 0 ||
    plan.ruleSetsAdded > 0 ||
    plan.finalChanged ||
    takeoverApplies;

  if (!hasChanges) {
    const nextProject = keepBoard ? project : removeBoard(project, boardId);
    return {
      project: nextProject,
      summary: keepBoard ? '草稿图层暂无变更' : `已移除空草稿图层「${board.name}」`,
      touchedCardKeys: [],
    };
  }

  const remapPolicyId = (id: string) => plan.policyIdMap.get(id) ?? id;
  const remapChainId = (id: string) => plan.chainIdMap.get(id) ?? id;
  const remapRouteId = (id: string) => plan.routeIdMap.get(id) ?? id;
  const remapRuleSetId = (id: string) => plan.ruleSetIdMap.get(id) ?? id;

  const remapExitRef = (ref: ExitRef): ExitRef => {
    if (ref.kind === 'policy') return { kind: 'policy', policyId: remapPolicyId(ref.policyId) };
    if (ref.kind === 'chain') return { kind: 'chain', chainId: remapChainId(ref.chainId) };
    return ref;
  };

  const remapRouteMatch = (m: RouteMatch): RouteMatch => {
    if (m.kind === 'ruleset') return { ...m, ruleSetId: remapRuleSetId(m.ruleSetId) };
    return m;
  };

  const nextRuleSets = merged.nextRuleSets;
  const nextChains = merged.nextChains;
  const nextPolicies =
    takeover && replaceProxyInPolicies
      ? takeover.policiesAfterMemberReplace
      : merged.nextPolicies;
  const touchedCardKeys = [...merged.touchedCardKeys];

  if (takeover) {
    if (takeoverApplies) {
      touchedCardKeys.push(exitRefCardKey(takeover.targetExit));
    }
    if (replaceProxyInPolicies) {
      for (const pid of takeover.affectedPolicyIds) {
        touchedCardKeys.push(`policy:${pid}`);
      }
    }
  }

  // 3. Merge Routes:
  //    Pass 1a: Override existing non-exception main routes in-place
  //    Pass 1b: Apply PROXY takeover to remaining untouched main PROXY routes
  //    Pass 1c: Smart anti-shadowing placement for newly added standalone draft routes (never pushed to bottom!)
  //    Pass 2:  Honor promoted exceptions before placing remaining exceptions above their parents
  let nextRoutes = [...project.routes];
  const routeItemById = new Map(plan.routeItems.map((it) => [it.id, it]));
  const ruleSetById = new Map(nextRuleSets.map((rs) => [rs.id, rs]));

  // The fingerprint includes the original upper route id. Keep that input when
  // rebinding the reference so changes to the actual shadowed lines still alert.
  const remapShadows = (route: Route) => route.acceptedShadows ? {
    acceptedShadows: route.acceptedShadows.map(mark => {
      const byRouteId = remapRouteId(mark.byRouteId);
      return byRouteId === mark.byRouteId ? mark : {
        ...mark, byRouteId, fingerprintRouteId: mark.fingerprintRouteId ?? mark.byRouteId,
      };
    }),
  } : {};
  const nonExceptionDraftRoutes = plan.draft.routes.filter((r) => !r.exceptionOf);
  const exceptionDraftRoutes = plan.draft.routes.filter((r) => Boolean(r.exceptionOf));
  const newlyAddedStandaloneRoutes: Route[] = [];

  for (const dr of nonExceptionDraftRoutes) {
    const item = routeItemById.get(dr.id)!;
    const target = remapExitRef(dr.target);
    const remapped: Route = {
      ...dr,
      ...remapShadows(dr),
      matches: dr.matches.map(remapRouteMatch),
      target,
    };
    if (item.action === 'override' && item.targetMainId) {
      const idx = nextRoutes.findIndex((r) => r.id === item.targetMainId);
      if (idx >= 0) {
        nextRoutes[idx] = { ...remapped, id: item.targetMainId };
      } else {
        newlyAddedStandaloneRoutes.push({ ...remapped, id: item.targetMainId });
      }
    } else {
      newlyAddedStandaloneRoutes.push(remapped);
    }
    touchedCardKeys.push(exitRefCardKey(target));
  }

  // Apply PROXY takeover to untouched main routes targeting PROXY
  if (takeover && takeover.affectedRouteIds.size > 0) {
    nextRoutes = nextRoutes.map((r) =>
      takeover.affectedRouteIds.has(r.id) ? { ...r, target: takeover.targetExit } : r,
    );
  }

  // Smart placement for brand-new standalone draft routes (preserving relative order & avoiding shadowing)
  if (newlyAddedStandaloneRoutes.length > 0) {
    const projectShell: Project = {
      ...project,
      policies: nextPolicies,
      chains: nextChains,
      routes: nextRoutes,
      settings: { ...project.settings, ruleSets: nextRuleSets },
    };
    nextRoutes = insertStandaloneRoutesSmart(
      nextRoutes,
      newlyAddedStandaloneRoutes,
      ruleSetById,
      projectShell,
    );
  }

  // An explicitly promoted exception may precede its usual parent block.
  for (const dr of exceptionDraftRoutes) {
    const item = routeItemById.get(dr.id)!;
    const target = remapExitRef(dr.target);
    const remappedParentId = remapRouteId(dr.exceptionOf!);
    const resolvedId = item.action === 'override' && item.targetMainId ? item.targetMainId : dr.id;

    // Remove the old copy before resolving the insertion position.
    const prevIdx = nextRoutes.findIndex((r) => r.id === resolvedId);
    if (prevIdx >= 0) {
      nextRoutes.splice(prevIdx, 1);
    }

    const parentIdx = nextRoutes.findIndex((r) => r.id === remappedParentId);
    const parentRoute = parentIdx >= 0 ? nextRoutes[parentIdx] : undefined;
    // Section 4.7: exceptions attach to top-level parent routes only; avoid dangling exceptionOf
    const effectiveExceptionOf = parentRoute
      ? (parentRoute.exceptionOf ?? parentRoute.id)
      : undefined;

    const { exceptionOf: _oldExc, priorityBeforeId, ...restRoute } = dr;
    const priority = priorityBeforeId ? nextRoutes.findIndex(r => r.id === remapRouteId(priorityBeforeId)) : -1;
    const promoted = priority >= 0 && priority < parentIdx;
    const remapped: Route = {
      ...restRoute,
      id: resolvedId,
      ...remapShadows(dr),
      matches: dr.matches.map(remapRouteMatch),
      target,
      ...(promoted ? { priorityBeforeId: nextRoutes[priority].id } : {}),
      ...(effectiveExceptionOf ? { exceptionOf: effectiveExceptionOf } : {}),
    };

    if (parentIdx >= 0) {
      nextRoutes.splice(promoted ? priority : parentIdx, 0, remapped);
    } else if (prevIdx >= 0) {
      nextRoutes.splice(Math.min(prevIdx, nextRoutes.length), 0, remapped);
    } else {
      nextRoutes.unshift(remapped);
    }
    touchedCardKeys.push(exitRefCardKey(target));
  }

  // 4. Final (explicit draft.final takes precedence; otherwise PROXY takeover rewrites PROXY FINAL)
  let nextFinal = plan.remappedFinal ?? project.final;
  if (takeover?.affectsFinal) {
    nextFinal = takeover.targetExit;
  }
  if (plan.finalChanged || takeover?.affectsFinal) {
    touchedCardKeys.push(exitRefCardKey(nextFinal));
  }

  // 5. Assemble updated main project & update/remove sandbox board
  let nextProject: Project = {
    ...project,
    updatedAt: new Date().toISOString(),
    policies: nextPolicies,
    chains: nextChains,
    routes: nextRoutes,
    final: nextFinal,
    settings: {
      ...project.settings,
      ruleSets: nextRuleSets,
    },
  };

  if (!keepBoard) {
    nextProject = removeBoard(nextProject, boardId);
  } else {
    nextProject = mapBoardInProject(nextProject, boardId, (cur) => {
      const remappedCards = [
        ...new Set(cur.cards.map((k) => remapCardKey(k, plan.policyIdMap, plan.chainIdMap))),
      ];
      const remappedLocalTargets = cur.localEntryTargets
        ? [
            ...new Set(
              cur.localEntryTargets.map((k) =>
                remapCardKey(k, plan.policyIdMap, plan.chainIdMap),
              ),
            ),
          ]
        : cur.localEntryTargets;
      const remappedPositions = cur.positions
        ? Object.fromEntries(
            Object.entries(cur.positions).map(([k, pt]) => [
              remapCardKey(k, plan.policyIdMap, plan.chainIdMap),
              pt,
            ]),
          )
        : cur.positions;
      return {
        ...cur,
        cards: remappedCards,
        ...(remappedPositions !== undefined ? { positions: remappedPositions } : {}),
        ...(remappedLocalTargets !== undefined ? { localEntryTargets: remappedLocalTargets } : {}),
        draft: emptyLayerDraft(),
      };
    });
  }

  const parts: string[] = [];
  if (plan.policyItems.length > 0) parts.push(`策略组 ${plan.policyItems.length} 个`);
  if (plan.chainItems.length > 0) parts.push(`链路 ${plan.chainItems.length} 条`);
  if (plan.routeItems.length > 0) parts.push(`分流 ${plan.routeItems.length} 条`);
  if (plan.finalChanged) parts.push('默认出口 (FINAL)');
  if (takeover && takeoverApplies) {
    const takeoverSub: string[] = [];
    if (takeover.affectedRouteIds.size > 0) {
      takeoverSub.push(`${takeover.affectedRouteIds.size} 条分流`);
    }
    if (takeover.affectsFinal) takeoverSub.push('FINAL');
    if (replaceProxyInPolicies && takeover.affectedPolicyIds.size > 0) {
      takeoverSub.push(`${takeover.affectedPolicyIds.size} 个策略组 PROXY 成员`);
    }
    parts.push(`「${takeover.preview.targetName}」接管原 PROXY（${takeoverSub.join('、')}）`);
  }
  if (parts.length === 0 && plan.ruleSetsAdded > 0) {
    parts.push(`规则集 ${plan.ruleSetsAdded} 个`);
  }

  return {
    project: nextProject,
    summary: `已将「${board.name}」应用到主图层：${parts.join('、')}`,
    touchedCardKeys: [...new Set(touchedCardKeys)],
  };
}

/** Same-id cards are explicit imports. Only new identities risk accidental name-based replacement. */
export function sandboxNameCollisions(main: Project, draft: Project) {
  const norm = (name: string) => name.trim().toLowerCase();
  return (['policies', 'chains', 'routes'] as const).flatMap((kind) => {
    const byName = new Map(main[kind].map((item) => [norm(item.name), item.id]));
    return draft[kind].flatMap(({ id, name }) => {
      const mainId = byName.get(norm(name));
      return mainId && mainId !== id ? [{ kind, name, id, mainId }] : [];
    });
  });
}
