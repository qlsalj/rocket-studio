import type { CanvasPoint } from '../model/types';

export interface FlowLayoutItem {
  key: string;
  /** Source, front group, landing subscription, intermediate group, exit. */
  column: 0 | 1 | 2 | 3 | 4;
  width: number;
  height: number;
  singleNode?: boolean;
  pinned?: CanvasPoint;
  /** Measured row centres relative to the top of the landing card, when available. */
  rowCenters?: readonly number[];
}

export interface FlowLayoutLink {
  /** As in OverviewModel, the consumer is `from` and the upstream member is `to`. */
  from: string;
  to: string;
  fromRow?: number;
  toRow?: number;
  kind?: string;
}

const LEFT = 40;
const TOP = 48;
const CORRIDOR = 76;
const LANE = 40; // leave more than the router's two 14px clearances between cards

function port(item: FlowLayoutItem, row?: number) {
  return row == null ? item.height / 2 : item.rowCenters?.[row] ?? 76 + (row + 0.5) * 32;
}

/**
 * Keep cards in order and move colliding runs together, so that a cluster of
 * front groups stays centred around its landing rows. After subtracting the
 * packed offsets, each run just needs a nondecreasing vertical translation.
 */
function align(tops: number[], offsets: number[]) {
  const runs: { start: number; y: number; size: number }[] = [];
  tops.forEach((top, i) => {
    const run = { start: i, y: top - offsets[i], size: 1 };
    while (runs.length && runs[runs.length - 1].y > run.y) {
      const prev = runs.pop()!;
      run.y = (prev.y * prev.size + run.y * run.size) / (prev.size + run.size);
      run.start = prev.start;
      run.size += prev.size;
    }
    runs.push(run);
  });
  for (const { start, size, y } of runs) {
    for (let i = start; i < start + size; i++) tops[i] = offsets[i] + y;
  }
}

/** Lay out only the overview. Optional wires are revealed without moving cards. */
export function buildFlowLayout(
  items: readonly FlowLayoutItem[],
  links: readonly FlowLayoutLink[],
): Map<string, CanvasPoint> {
  const pos = new Map<string, CanvasPoint>();
  const consumers = new Map(items.map(c => [c.key, [] as FlowLayoutLink[]]));
  const inputs = new Map(items.map(c => [c.key, [] as FlowLayoutLink[]]));
  const byKey = new Map(items.map(c => [c.key, c]));
  for (const link of links) {
    if (link.kind === 'optional' || link.from === link.to || !byKey.has(link.from) || !byKey.has(link.to)) continue;
    consumers.get(link.to)!.push(link);
    inputs.get(link.from)!.push(link);
  }
  const pinned = items.filter(c => c.pinned).sort((a, b) => a.pinned!.y - b.pinned!.y);
  for (const c of pinned) pos.set(c.key, c.pinned!);

  // Carry landing row order through any intermediate groups to their exits.
  // An early rule using a lower VPS row should not cross the entire fan-out
  // of a group using higher rows. Ties retain their original route order.
  const rowOrder = new Map<string, number>();
  const lanes = [];
  let x = LEFT;
  for (let i = 0; i < 5; i++) {
    const column = items.filter(c => c.column === i);
    if (!column.length) continue;
    if (i === 2) column.forEach((c, index) => rowOrder.set(c.key, index));
    if (i > 2) {
      for (const c of column) {
        const rows: number[] = [];
        for (const { to, toRow } of inputs.get(c.key)!) {
          const source = byKey.get(to)!;
          const order = rowOrder.get(to);
          if (order === undefined || source.column >= i) continue;
          rows.push(source.column === 2 ? order + port(source, toRow) / source.height : order);
        }
        if (rows.length) rowOrder.set(c.key, rows.reduce((a, b) => a + b, 0) / rows.length);
      }
    }
    lanes.push({ x, column: column.filter(c => !c.pinned) });
    x += Math.max(...column.map(c => c.width)) + CORRIDOR;
  }

  // Intermediates sit level with the exits they feed. The same calculation
  // uses the ports on either side of a folded VPS row instead of its card centre.
  const target = (c: FlowLayoutItem) => {
    let sum = 0;
    let weight = 0;
    const users = consumers.get(c.key)!;
    // A single-node exit at the bottom shouldn't pull an airport away from its fronts.
    const hasPrimary = users.some(l => pos.has(l.from) && !byKey.get(l.from)!.singleNode);
    for (const link of users) {
      const at = pos.get(link.from);
      const other = byKey.get(link.from)!;
      if (!at || (hasPrimary && other.singleNode)) continue;
      const w = 1 / Math.max(1, other.column - c.column) ** 2;
      sum += (at.y + port(other, link.fromRow) - port(c, link.toRow) + c.height / 2) * w;
      weight += w;
    }
    return weight ? sum / weight : undefined;
  };

  let bottom = TOP;
  for (const { x, column } of lanes.reverse()) {
    // Keep same-column dependencies adjacent. Their wires can then use the
    // nearest gap instead of having to loop around unrelated groups.
    const pending = new Set(column);
    const groups = [];
    for (const first of column) {
      if (!pending.delete(first)) continue;
      const members = [first];
      for (const c of members) {
        for (const link of [...inputs.get(c.key)!, ...consumers.get(c.key)!]) {
          const peer = byKey.get(link.from === c.key ? link.to : link.from)!;
          if (!!peer.singleNode === !!first.singleNode && pending.delete(peer)) members.push(peer);
        }
      }
      const anchors = first.singleNode ? [] : members.map(target).filter((n): n is number => n !== undefined);
      const center = anchors.length ? anchors.reduce((a, b) => a + b, 0) / anchors.length : undefined;
      const feeds = members.flatMap(c => inputs.get(c.key)!);
      const priority = first.singleNode ? 4 : center !== undefined ? 0 :
        !feeds.length ? 3 : feeds.every(l => l.kind === 'direct') ? 2 : 1;
      const order = center ?? rowOrder.get(first.key) ?? Number.MAX_SAFE_INTEGER;
      groups.push({ members, center, priority, order });
    }
    groups.sort((a, b) => a.priority - b.priority || a.order - b.order);

    const ordered: FlowLayoutItem[] = [];
    const offsets: number[] = [];
    const tops: number[] = [];
    let height = 0;
    let lastPriority: number | undefined;
    for (const { members, center, priority } of groups) {
      const gap = members[0].column === 4 ? 18 : LANE;
      if (ordered.length) height += priority === lastPriority ? gap : LANE;
      lastPriority = priority;
      const groupHeight = members.reduce((h, c) => h + c.height + gap, -gap);
      const start = center === undefined ? undefined : center - groupHeight / 2 - height;
      for (const c of members) {
        ordered.push(c);
        offsets.push(height);
        if (start !== undefined) tops.push(start + height);
        height += c.height + gap;
      }
      height -= gap;
    }
    if (!ordered.length) continue;
    align(tops, offsets);
    // Keep isolated cards close without pulling the aligned section off its rows.
    const start = tops.length ? tops[tops.length - 1] - offsets[tops.length - 1]
      : TOP + Math.max(0, (bottom - TOP - height) / 2);
    while (tops.length < ordered.length) tops.push(start + offsets[tops.length]);

    let push = 0;
    ordered.forEach((c, i) => {
      let y = Math.round(tops[i]) + push;
      for (const p of pinned) {
        const at = p.pinned!;
        if (x >= at.x + p.width || at.x >= x + c.width || y >= at.y + p.height + LANE || at.y >= y + c.height + LANE) continue;
        const clear = at.y + p.height + LANE;
        push += clear - y;
        y = clear;
      }
      pos.set(c.key, { x, y });
      bottom = Math.max(bottom, y + c.height);
    });
  }

  // A tall set of upstream cards can extend above the first exit. Translate
  // the entire drawing together, unless the user already placed a card.
  if (!pinned.length) {
    const shift = TOP - Math.min(TOP, ...Array.from(pos.values(), p => p.y));
    if (shift) for (const p of pos.values()) p.y += shift;
  }
  return pos;
}
