import { addCardsToSandbox, applySandboxToMain, commitOnBoard, previewApplySandbox, setSandboxProxyTakeover, type SandboxApplyItem } from '@shared/model/layerDraft';
import { addCardsToBoard, findBoard, updateBoardDraft } from '@shared/model/layout';
import type { ExitRef, Project, RuleSetEntry } from '@shared/model/types';
import { normalizeGitHubUrl } from '@shared/shadowrocket-spec';

const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Preview the same main configuration as Apply, without clearing the real draft. */
export function studioView(main: Project, boardId: string | null): Project {
  if (!boardId || findBoard(main, boardId)?.mode !== 'sandbox') return main;
  const applied = applySandboxToMain(main, boardId).project;
  return applied === main ? main : { ...applied, layout: main.layout, updatedAt: main.updatedAt };
}

// The apply planner can map a draft object onto an existing main id, by
// name or by route contents. Keep the original ids in the sparse draft.
function inverse(items: SandboxApplyItem[]) {
  const ids = new Map(items.map(item => [item.targetMainId ?? item.id, item.id]));
  return (id: string) => ids.get(id) ?? id;
}

// The inspector can select a main object even when its card is absent in the draft.
export function setStudioTakeover(main: Project, boardId: string, ref: ExitRef | null): Project {
  if (!ref || (ref.kind !== 'policy' && ref.kind !== 'chain')) return setSandboxProxyTakeover(main, boardId, ref);
  const preview = previewApplySandbox(main, boardId);
  const mapped = ref.kind === 'policy'
    ? { ...ref, policyId: inverse(preview.policies)(ref.policyId) }
    : { ...ref, chainId: inverse(preview.chains)(ref.chainId) };
  const changed = setSandboxProxyTakeover(main, boardId, mapped);
  if (changed !== main) return changed;
  const key = mapped.kind === 'policy' ? 'policy:' + mapped.policyId : 'chain:' + mapped.chainId;
  const imported = addCardsToSandbox(main, boardId, [key]);
  const result = setSandboxProxyTakeover(imported, boardId, mapped);
  return result === imported ? main : result;
}

function inverseRules(main: RuleSetEntry[], draft: RuleSetEntry[]) {
  const normalize = (s?: string) => s ? normalizeGitHubUrl(s.trim()).normalized.trim().toLowerCase() : '';
  const ids = new Map<string, string>();
  for (const d of draft) {
    if (main.some(r => r.id === d.id)) continue;
    const sr = normalize(d.shadowrocketUrl);
    const mh = normalize(d.mihomo?.url);
    const match = main.find(r => (sr && normalize(r.shadowrocketUrl) === sr) || (mh && normalize(r.mihomo?.url) === mh));
    if (match) ids.set(match.id, d.id);
  }
  return (id: string) => ids.get(id) ?? id;
}

type Entity = { id: string };
function delta<T extends Entity>(before: T[], after: T[], main: T[], remap: (item: T) => T) {
  const old = new Map(before.map(item => [item.id, item]));
  const changed = new Map<string, T>();
  for (const item of after) {
    if (!equal(item, old.get(item.id))) {
      const d = remap(item);
      changed.set(d.id, d);
    }
    old.delete(item.id);
  }
  const originals = new Map(main.map(item => [item.id, item]));
  // Apply has no main-object tombstones. Only draft additions can be deleted.
  const removed = new Set([...old.keys()].filter(id => !originals.has(id)));
  return {
    dirty: !!(removed.size || changed.size),
    patch(items: T[]) {
      const entries = new Map(items.map(item => [item.id, item]));
      for (const id of removed) entries.delete(id);
      for (const [id, item] of changed) entries.set(id, item);
      return [...entries.values()];
    },
    // An explicit override restored to its original value no longer needs a copy.
    keep: (item: T) => !changed.has(item.id) || !equal(item, originals.get(item.id)),
  };
}

/** Diff the edited post-Apply view before handing only those edits to commitOnBoard. */
export function changeStudioProject(main: Project, boardId: string | null, updater: (p: Project) => Project): Project {
  if (!boardId) return updater(main);
  const board = findBoard(main, boardId);
  if (!board) return main; // stale drawer
  if (board.mode !== 'sandbox') return updater(main);
  const draft = board.draft;
  if (!draft) return main;
  const before = studioView(main, boardId);
  const after = updater(before);
  if (before === after) return main;

  const plan = previewApplySandbox(main, boardId);
  const policyId = inverse(plan.policies);
  const chainId = inverse(plan.chains);
  const routeId = inverse(plan.routes);
  const ruleId = inverseRules(main.settings.ruleSets, draft.ruleSets);
  const exit = (ref: ExitRef): ExitRef => {
    if (ref.kind === 'policy') return { ...ref, policyId: policyId(ref.policyId) };
    if (ref.kind === 'chain') return { ...ref, chainId: chainId(ref.chainId) };
    return ref;
  };
  const policies = delta(before.policies, after.policies, main.policies, g => ({
    ...g, id: policyId(g.id), members: g.members.map(m => m.kind === 'filter' ? m : exit(m)),
    ...(g.autoForRouteId && { autoForRouteId: routeId(g.autoForRouteId) }),
  }));
  const chains = delta(before.chains, after.chains, main.chains, c => ({
    ...c, id: chainId(c.id), via: exit(c.via),
  }));
  const routes = delta(before.routes, after.routes, main.routes, r => ({
    ...r, id: routeId(r.id), target: exit(r.target),
    matches: r.matches.map(m => m.kind === 'ruleset' ? { ...m, ruleSetId: ruleId(m.ruleSetId) } : m),
    ...(r.priorityBeforeId && { priorityBeforeId: routeId(r.priorityBeforeId) }),
    ...(r.exceptionOf && { exceptionOf: routeId(r.exceptionOf) }),
    ...(r.acceptedShadows && { acceptedShadows: r.acceptedShadows.map(mark => {
      const byRouteId = routeId(mark.byRouteId);
      return byRouteId === mark.byRouteId ? mark : {
        ...mark, byRouteId, fingerprintRouteId: mark.fingerprintRouteId ?? mark.byRouteId,
      };
    }) }),
  }));
  const rules = delta(before.settings.ruleSets, after.settings.ruleSets, main.settings.ruleSets,
    rs => ({ ...rs, id: ruleId(rs.id) }));
  const finalChanged = !equal(before.final, after.final);
  if (!(policies.dirty || chains.dirty || routes.dirty || rules.dirty || finalChanged) &&
      equal(before.subscriptions, after.subscriptions) && equal(before.manualNodes, after.manualNodes)) return main;

  const final = exit(after.final);
  const committed = commitOnBoard(main, boardId, sparse => ({
    ...sparse,
    policies: policies.patch(sparse.policies),
    chains: chains.patch(sparse.chains),
    routes: routes.patch(sparse.routes),
    final: finalChanged ? final : sparse.final,
    settings: { ...sparse.settings, ruleSets: rules.patch(sparse.settings.ruleSets) },
    subscriptions: after.subscriptions,
    manualNodes: after.manualNodes,
  }));
  const cleaned = updateBoardDraft(committed, boardId, d => {
    const next = {
      ...d,
      policies: d.policies.filter(policies.keep),
      chains: d.chains.filter(chains.keep),
      routes: d.routes.filter(r => routes.keep(r) ||
        (d.proxyTakeoverExit && r.target.kind === 'builtin' && r.target.name === 'PROXY')),
      ruleSets: d.ruleSets.filter(rules.keep),
    };
    // The isolated projection defaults to PROXY. Explicitly choosing PROXY
    // in the merged view still needs to override an active takeover.
    if (finalChanged) {
      if (equal(final, main.final) && !d.proxyTakeoverExit) delete next.final;
      else next.final = final;
    }
    return next;
  });
  if (finalChanged && (final.kind === 'policy' || final.kind === 'chain')) {
    return addCardsToBoard(cleaned, boardId, [final.kind === 'policy' ? 'policy:' + final.policyId : 'chain:' + final.chainId]);
  }
  return cleaned;
}
