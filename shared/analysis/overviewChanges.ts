// What an edit changed on the topology overview, so the canvas can show it as it happens (DESIGN §19.4):
// which cards are new, gone or different, which route chips moved or changed, and which lines are new.

import { addCardsToBoard, findBoard } from '../model/layout';
import type { Project, Route } from '../model/types';
import { buildOverview, type BuildOverviewOptions, type OverviewCard, type OverviewModel } from './overview';
import { buildOverviewFlow, type FlowLink } from './overviewFlow';

export interface OverviewChanges {
  added: Set<string>; // card keys that appear
  removed: Set<string>; // card keys that disappear
  changed: Set<string>; // card keys still there whose contents changed
  routes: Set<string>; // route ids (and '__FINAL__') that are new, edited, re-targeted or moved
  links: Set<string>; // `${from}->${to}` lines that appear
  editedPolicies?: Set<string>; // actual groups edited, even when a stack splits or changes key
}

export function isEmptyChange(c: OverviewChanges): boolean {
  return !c.added.size && !c.removed.size && !c.changed.size && !c.routes.size && !c.links.size;
}

/** Route ids that changed place: those outside a longest run kept in the same relative order. */
function movedRouteIds(before: string[], after: string[]): Set<string> {
  const kept = new Set(after.filter((id) => before.includes(id)));
  const a = before.filter((id) => kept.has(id));
  const b = after.filter((id) => kept.has(id));
  // LCS of two permutations = longest increasing subsequence of positions
  const pos = new Map(a.map((id, i) => [id, i]));
  const seq = b.map((id) => pos.get(id)!);
  const tails: number[] = [];
  const tailIdx: number[] = [];
  const prev = new Array<number>(seq.length).fill(-1);
  seq.forEach((v, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = v;
    tailIdx[lo] = i;
    prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  });
  const stay = new Set<string>();
  for (let i = tails.length ? tailIdx[tails.length - 1] : -1; i >= 0; i = prev[i]) stay.add(b[i]);
  return new Set(b.filter((id) => !stay.has(id)));
}

function objectSig(project: Project, card: OverviewCard): string {
  switch (card.kind) {
    case 'policy':
      return JSON.stringify(project.policies.find((p) => p.id === card.policyId) ?? null);
    case 'stack':
      return JSON.stringify(card.policyIds.map((id) => project.policies.find((p) => p.id === id) ?? null));
    case 'chain':
      return JSON.stringify(project.chains.find((c) => c.id === card.chainId) ?? null);
    case 'sub': {
      const sub = project.subscriptions.find((s) => s.id === card.subscriptionId);
      if (!sub) return 'null';
      const { cache, ...rest } = sub;
      // A refresh that brings the same nodes back is not a change worth pointing at
      return JSON.stringify({ ...rest, nodes: cache?.nodes.map((n) => n.name), error: cache?.error });
    }
    case 'manual':
      return JSON.stringify(project.manualNodes);
    default:
      return '';
  }
}

function cardsOf(model: OverviewModel): Map<string, OverviewCard> {
  const out = new Map<string, OverviewCard>();
  for (const ex of model.exits) out.set(ex.card.key, ex.card);
  for (const it of model.inner) out.set(it.card.key, it.card);
  for (const src of model.sources) out.set(src.key, src);
  return out;
}

/** A VPS can have several ports sharing one pair of card ids. */
export function overviewLinkKey(l: Pick<FlowLink, 'from' | 'to' | 'landingNodeName'>): string {
  return l.from + '->' + l.to + (l.landingNodeName ? '#' + l.landingNodeName : '');
}

const routeSig = (r: Route) => JSON.stringify(r);

// Compare individual policies, then map the result to the visible cards. Otherwise
// splitting a stack lights up every unchanged member and all of its old wires.
function diffView(project: Project, options?: BuildOverviewOptions) {
  const view = { defaultFlow: true, ...options };
  const display = buildOverview(project, view);
  const stacks = new Map<string, string>();
  for (const { card } of display.exits) {
    if (card.kind === 'stack') for (const id of card.policyIds) stacks.set(`policy:${id}`, card.key);
  }
  return {
    model: stacks.size ? buildOverview(project, { ...view, disableStacking: true }) : display,
    cards: cardsOf(display),
    key: (key: string) => stacks.get(key) ?? key,
  };
}

export function diffOverview(
  before: Project, after: Project, options?: BuildOverviewOptions, expandedRoutes?: readonly string[],
): OverviewChanges {
  const prev = diffView(before, options);
  const next = diffView(after, options);
  const a = prev.model;
  const b = next.model;
  const editedPolicies = new Set<string>();
  const out: OverviewChanges = {
    added: new Set(),
    removed: new Set(),
    changed: new Set(),
    routes: new Set(),
    links: new Set(),
    editedPolicies,
  };

  // Route chips: new, edited (name, matches, exit…) or moved
  const oldRoutes = new Map(before.routes.map((r) => [r.id, routeSig(r)]));
  for (const r of after.routes) if (oldRoutes.get(r.id) !== routeSig(r)) out.routes.add(r.id);
  for (const id of movedRouteIds(
    before.routes.map((r) => r.id),
    after.routes.map((r) => r.id),
  ))
    out.routes.add(id);
  if (JSON.stringify(before.final) !== JSON.stringify(after.final)) out.routes.add('__FINAL__');

  // Cards
  const oldCards = cardsOf(a);
  const newCards = cardsOf(b);
  // A chip moving onto a card never edits the card itself. Built-in and node
  // exits are projections of references, not objects created by the agent.
  const editedObjects = new Set<string>();
  for (const [key, card] of newCards) {
    if (card.kind === 'builtin' || card.kind === 'node') continue;
    const was = oldCards.get(key);
    if (was && objectSig(before, was) === objectSig(after, card)) continue;
    editedObjects.add(key);
    if (card.kind === 'policy') editedPolicies.add(card.policyId);
    const shown = next.key(key);
    (prev.cards.has(shown) ? out.changed : out.added).add(shown);
  }
  for (const [key, card] of oldCards) {
    if (newCards.has(key) || card.kind === 'builtin' || card.kind === 'node') continue;
    const shown = prev.key(key);
    if (!next.cards.has(shown)) out.removed.add(shown);
  }

  // Compare actual visible flow semantics, not all membership references.
  // A renamed policy keeps its lines. A select changing its first member
  // promotes an existing optional line and changes the default path.
  const oldLinks = new Map(buildOverviewFlow(before, a, expandedRoutes).links.map(l => [overviewLinkKey(l), l.kind]));
  for (const link of buildOverviewFlow(after, b, expandedRoutes).links) {
    const route = link.from.startsWith('route:') ? link.from : link.to.startsWith('route:') ? link.to : undefined;
    if (route ? !out.routes.has(route.slice(6)) : !editedObjects.has(link.from)) continue;
    if (oldLinks.get(overviewLinkKey(link)) === link.kind) continue;
    out.links.add(overviewLinkKey({ ...link, from: next.key(link.from), to: next.key(link.to) }));
  }
  return out;
}

/**
 * Cards that appear with an edit also go on the layer being looked at (they are on 「全部」 anyway).
 * Unplaced, so the layer's own layout finds them a spot around what the user arranged. Returns
 * `after` itself when there is nothing to add, so applying it twice changes nothing.
 */
export function adoptNewCards(before: Project, after: Project, boardId: string | null): Project {
  if (!boardId || before === after || !findBoard(after, boardId)) return after;
  const then = cardsOf(buildOverview(before, { defaultFlow: true }));
  const added = [...cardsOf(buildOverview(after, { defaultFlow: true })).keys()].filter((k) => !then.has(k));
  return added.length ? addCardsToBoard(after, boardId, added) : after;
}
