// Topology lines through a VPS (落地) card, drawn in the order traffic takes:
//
//   机场 → 前置 → VPS 落地节点 → 链路出口
//
// In the overview model a chain is a consumer of two providers: its 前置 (via) and the 落地
// subscription its landing node comes from. Drawn as is, the line from the 前置 skips over the VPS
// card and the VPS card sits out on the far left with the airports, so its lines cross the whole
// 前置 column. Here the via line is re-pointed at the landing node's row on the VPS card instead
// (the row then feeds the chain), so each 前置 → row → 出口 reads as one straight path. The line
// still stands for the same config relation: `sems` keeps the chain → via pairs behind it (two
// chains through the same 前置 and landing node share one line), for disconnect / reconnect and
// change highlighting.

import type { FlowLink } from '../../shared/analysis/overviewFlow';
import { matchNodesByFilter } from '../../shared/compile/filters';
import type { CachedNode, Project } from '../../shared/model/types';

export interface OverviewLink {
  kind?: FlowLink['kind'];
  landingNodeName?: string;
  from: string; // consumer (drawn on the right)
  to: string; // provider (drawn on the left)
}

export interface RowLink extends OverviewLink {
  /** Row of the landing card this line attaches to: on its left side (`in`) or right side (`out`). */
  row?: { side: 'in' | 'out'; index: number };
  /**
   * With an `in` row: the provider is a row of a landing card too (a chain whose 前置 is another
   * chain, both drawn as rows), so the line runs row to row.
   */
  outRow?: number;
  /** For re-pointed via lines: the config relations behind it (each chain → its 前置). */
  sems?: OverviewLink[];
}

/** A chain via another row of this card is named inline. Keep the logical
 * edge for path tracing, but never send a VPS-to-itself edge to React Flow. */
export function isExternalRowLink(link: RowLink): boolean {
  return link.from !== link.to;
}

export interface LandingChain {
  key: string; // `chain:<id>`
  landingSubKey: string | null; // `sub:<id>` when the landing node comes from a subscription
  landingNodeName: string | null;
  viaKey: string | null; // overview key of its 前置 (group / chain / the subscription of a via node)
}

/**
 * Re-point chain lines through the rows of the landing cards that are on screen.
 * `landingRows` maps a landing card key to its row names, in display order.
 */
export function routeThroughLandingRows(
  links: OverviewLink[],
  chains: LandingChain[],
  landingRows: Map<string, string[]>,
): RowLink[] {
  const byChain = new Map(chains.map((c) => [c.key, c]));
  const out: RowLink[] = [];
  for (const l of links) {
    if (l.landingNodeName) {
      const index = landingRows.get(l.to)?.indexOf(l.landingNodeName) ?? -1;
      if (index >= 0) {
        out.push({ ...l, row: { side: 'out', index } });
        continue;
      }
    }
    const c = byChain.get(l.from);
    const rows = c?.landingSubKey ? landingRows.get(c.landingSubKey) : undefined;
    const index = rows && c?.landingNodeName != null ? rows.indexOf(c.landingNodeName) : -1;
    if (!c || !rows || index < 0) {
      out.push(l);
      continue;
    }
    if (l.to === c.landingSubKey) {
      out.push({ ...l, row: { side: 'out', index } }); // row → chain
    } else if (l.to === c.viaKey && c.viaKey !== c.landingSubKey) {
      // 前置 → row, instead of 前置 → chain
      out.push({ ...l, from: c.landingSubKey!, to: l.to, row: { side: 'in', index }, sems: [{ from: l.from, to: l.to }] });
    } else {
      out.push(l);
    }
  }
  // Two chains may share a 前置 and a landing node: one line, standing for both
  const kept = new Map<string, RowLink>();
  for (const l of out) {
    const k = `${l.from}->${l.to}#${l.row ? `${l.row.side}${l.row.index}` : ''}`;
    const prev = kept.get(k);
    if (!prev || (prev.kind === 'optional' && l.kind !== 'optional')) kept.set(k, l);
    else if (l.sems) kept.set(k, { ...prev, sems: [...(prev.sems ?? []), ...l.sems] });
  }
  return [...kept.values()];
}

/** Cards a highlight reaches from `roots`, following rows: a line into row N only continues out of row N. */
export function walkRowLinks(
  links: RowLink[],
  roots: (string | { key: string; row: number })[],
  both: boolean,
): Set<string> {
  // A root can be one row of a landing card (a chain drawn as that row): the walk keeps to that row
  const starts = roots.map((r) => (typeof r === 'string' ? { key: r, row: null as number | null } : r));
  const out = new Set(starts.map((r) => r.key));
  const step = (dir: 'down' | 'up') => {
    // state: card key + the row we arrived on (only matters on landing cards)
    const seen = new Set<string>();
    const queue: { key: string; row: number | null }[] = starts.map((r) => ({ ...r }));
    while (queue.length) {
      const { key, row } = queue.shift()!;
      const id = `${key}#${row ?? ''}`;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const l of links) {
        // down: consumer → provider (from → to); up: provider → consumer
        const here = dir === 'down' ? l.from : l.to;
        const next = dir === 'down' ? l.to : l.from;
        if (here !== key) continue;
        // The row this line has on the consumer side (from) and on the provider side (to), if any
        const fromRow = l.row?.side === 'in' ? l.row.index : null;
        const toRow = l.row?.side === 'out' ? l.row.index : (l.outRow ?? null);
        // Leaving a landing card: only through the row we came in on
        const leaveRow = dir === 'down' ? fromRow : toRow;
        if (leaveRow !== null && row !== null && leaveRow !== row) continue;
        out.add(next);
        queue.push({ key: next, row: dir === 'down' ? toRow : fromRow });
      }
    }
  };
  step('down');
  if (both) step('up');
  return out;
}

/** Where a chain drawn as a row of a VPS card sits: that card and the row. */
export interface FoldedChain {
  cardKey: string;
  index: number;
}

/**
 * Draw chains as the rows of their VPS card instead of cards of their own (DESIGN §13.6). Run after
 * `routeThroughLandingRows`: the row → chain line goes away, and whatever uses the chain (a group it
 * is a member of, …) is wired to the row's own right-hand dot. `sems` keeps the config relation
 * (consumer → chain) behind each line, for disconnect / reconnect and change highlighting.
 */
export function foldChainsIntoRows(links: RowLink[], folded: Map<string, FoldedChain>): RowLink[] {
  if (folded.size === 0) return links;
  const out: RowLink[] = [];
  for (const l of links) {
    const asConsumer = folded.get(l.from);
    if (asConsumer) {
      if (l.to === asConsumer.cardKey) continue; // row → chain: the row is the chain now
      out.push({
        ...l,
        from: asConsumer.cardKey,
        row: { side: 'in', index: asConsumer.index },
        sems: l.sems ?? [{ from: l.from, to: l.to }],
      });
      continue;
    }
    const asProvider = folded.get(l.to);
    if (asProvider && l.row?.side === 'in') {
      // row to row: a chain (drawn as a row) whose 前置 is another chain drawn as a row
      out.push({ ...l, to: asProvider.cardKey, outRow: asProvider.index, sems: l.sems ?? [{ from: l.from, to: l.to }] });
      continue;
    }
    if (asProvider) {
      out.push({
        ...l,
        to: asProvider.cardKey,
        row: { side: 'out', index: asProvider.index },
        sems: l.sems ?? [{ from: l.from, to: l.to }],
      });
      continue;
    }
    out.push(l);
  }
  const kept = new Map<string, RowLink>();
  for (const l of out) {
    const k = `${l.from}->${l.to}#${l.row ? `${l.row.side}${l.row.index}` : ''}${l.outRow != null ? `>${l.outRow}` : ''}`;
    const prev = kept.get(k);
    if (!prev || (prev.kind === 'optional' && l.kind !== 'optional')) kept.set(k, l);
    else if (l.sems) kept.set(k, { ...prev, sems: [...(prev.sems ?? []), ...l.sems] });
  }
  return [...kept.values()];
}

export interface LandingDirectRef {
  /** Overview card key of the downstream consumer (`policy:<id>`, `stack:<id>`, or `node:sub:<subId>:<nodeName>`). */
  key: string;
  /** Display name of the referencing policy group or route (or `默认出口（FINAL）`). */
  name: string;
  kind: 'policy' | 'route';
}

/**
 * Compute all downstream policy groups and direct single-node routes (including FINAL)
 * that reference a landing subscription node `(subscriptionId, node.name)` directly
 * without going through a chain.
 */
export function computeLandingNodeReferences(
  project: Project,
  subscriptionId: string,
  node: CachedNode,
  policyCardKeyById?: ReadonlyMap<string, string>,
): LandingDirectRef[] {
  const refs: LandingDirectRef[] = [];
  const seen = new Set<string>();
  const push = (ref: LandingDirectRef) => {
    const id = `${ref.kind}:${ref.key}:${ref.name}`;
    if (seen.has(id)) return;
    seen.add(id);
    refs.push(ref);
  };

  for (const pol of project.policies) {
    const hitsNode = pol.members.some(
      (m) =>
        (m.kind === 'node' &&
          m.node.kind === 'sub' &&
          m.node.subscriptionId === subscriptionId &&
          m.node.nodeName === node.name) ||
        (m.kind === 'filter' &&
          m.filter.subscriptionIds.includes(subscriptionId) &&
          matchNodesByFilter([node], m.filter).length > 0),
    );
    if (hitsNode) {
      push({
        key: policyCardKeyById?.get(pol.id) ?? `policy:${pol.id}`,
        name: pol.name,
        kind: 'policy',
      });
    }
  }

  const directNodeCardKey = `node:sub:${subscriptionId}:${node.name}`;
  for (const route of project.routes) {
    if (
      route.target.kind === 'node' &&
      route.target.node.kind === 'sub' &&
      route.target.node.subscriptionId === subscriptionId &&
      route.target.node.nodeName === node.name
    ) {
      push({ key: directNodeCardKey, name: route.name, kind: 'route' });
    }
  }
  if (
    project.final.kind === 'node' &&
    project.final.node.kind === 'sub' &&
    project.final.node.subscriptionId === subscriptionId &&
    project.final.node.nodeName === node.name
  ) {
    push({ key: directNodeCardKey, name: '默认出口（FINAL）', kind: 'route' });
  }

  return refs;
}

/**
 * Cards highlighted when hovering a direct-referenced (non-chain) node row on a landing card:
 * includes the landing card itself, the exact downstream consumers in `consumerKeys`, and
 * further consumers fed by them, without bleeding into unrelated rows or chain fronts.
 */
export function walkDirectLandingRow(
  links: RowLink[],
  landingCardKey: string,
  consumerKeys: string[],
): Set<string> {
  const out = new Set<string>([landingCardKey]);
  const seen = new Set<string>();
  const queue: { key: string; row: number | null }[] = [];
  for (const key of consumerKeys) {
    out.add(key);
    queue.push({ key, row: null });
  }
  while (queue.length > 0) {
    const { key, row } = queue.shift()!;
    const id = `${key}#${row ?? ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const l of links) {
      if (l.to !== key) continue;
      if (l.from === landingCardKey) continue;
      const fromRow = l.row?.side === 'in' ? l.row.index : null;
      const toRow = l.row?.side === 'out' ? l.row.index : (l.outRow ?? null);
      if (toRow !== null && row !== null && toRow !== row) continue;
      out.add(l.from);
      queue.push({ key: l.from, row: fromRow });
    }
  }
  return out;
}

/**
 * Determine whether an overview wire should light up while hovering a direct-referenced
 * (non-chain) row on `landingCardKey` whose direct consumers are `consumerKeys`.
 * Prevents unrelated pool edges (e.g. from another row on the same landing card to a
 * transitively lit consumer) and chain-row edges from lighting up falsely.
 */
export function isDirectRowHoverEdgeLit(
  edge: Pick<RowLink, 'from' | 'to' | 'row' | 'outRow'>,
  landingCardKey: string,
  consumerKeys: ReadonlySet<string>,
  lit: ReadonlySet<string>,
): boolean {
  if (!lit.has(edge.from) || !lit.has(edge.to)) return false;
  if (edge.from === landingCardKey) return false;
  if (edge.to === landingCardKey) {
    if (edge.row?.side === 'out' || edge.outRow != null) return false;
    return consumerKeys.has(edge.from);
  }
  return true;
}
