// Edges for the topology canvas that route cleanly through gaps and corridors instead of
// running underneath cards — handles both left→right edges and same-column / backward edges.
// Pure geometry so it can be thoroughly unit-tested without a DOM canvas.

export interface Pt {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PAD = 14; // clearance kept around every obstacle
const LEAD = 16; // horizontal clearance before / after a column of obstacles
const CORNER_R = 10; // corner rounding for orthogonal corridor routes

/** Smooth path through the points, horizontal at every point (matches the canvas' bezier look). */
export function smoothPath(points: Pt[]): string {
  if (points.length === 0) return '';
  let d = `M ${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (Math.abs(a.y - b.y) < 0.5) {
      d += ` L ${b.x},${b.y}`;
      continue;
    }
    const dx = Math.max(Math.abs(b.x - a.x) / 2, 8);
    d += ` C ${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
  }
  return d;
}

/** Orthogonal polyline with smooth rounded corners (never bulges outside its bounding corridor). */
export function roundedPolylinePath(points: Pt[], radius = CORNER_R): string {
  if (points.length === 0) return '';
  // Collapse consecutive identical or collinear points
  const pts: Pt[] = [];
  for (const p of points) {
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(prev.x - p.x, prev.y - p.y) < 0.5) continue;
    pts.push(p);
  }
  if (pts.length === 1) return `M ${pts[0].x},${pts[0].y}`;
  if (pts.length === 2) return `M ${pts[0].x},${pts[0].y} L ${pts[1].x},${pts[1].y}`;

  let d = `M ${pts[0].x},${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 0.5) {
      d += ` L ${cur.x},${cur.y}`;
      continue;
    }
    const before = {
      x: cur.x - ((cur.x - prev.x) / d1) * r,
      y: cur.y - ((cur.y - prev.y) / d1) * r,
    };
    const after = {
      x: cur.x + ((next.x - cur.x) / d2) * r,
      y: cur.y + ((next.y - cur.y) / d2) * r,
    };
    d += ` L ${before.x},${before.y} Q ${cur.x},${cur.y} ${after.x},${after.y}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x},${last.y}`;
  return d;
}

function cubicAt(a: Pt, b: Pt, t: number): Pt {
  const dx = Math.max(Math.abs(b.x - a.x) / 2, 8);
  const c1 = { x: a.x + dx, y: a.y };
  const c2 = { x: b.x - dx, y: b.y };
  const u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
    y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
  };
}

function hits(p: Pt, r: Rect, pad: number): boolean {
  return p.x > r.x - pad && p.x < r.x + r.w + pad && p.y > r.y - pad && p.y < r.y + r.h + pad;
}

/** Check whether a smooth cubic path through `pts` intersects any obstacle. */
export function smoothPathHitsObstacles(pts: Pt[], obstacles: Rect[], pad = 2): boolean {
  if (obstacles.length === 0 || pts.length < 2) return false;
  for (let seg = 1; seg < pts.length; seg++) {
    const a = pts[seg - 1];
    const b = pts[seg];
    if (Math.abs(a.y - b.y) < 0.5) {
      const lo = Math.min(a.x, b.x);
      const hi = Math.max(a.x, b.x);
      for (const r of obstacles) {
        if (a.y > r.y - pad && a.y < r.y + r.h + pad && hi > r.x - pad && lo < r.x + r.w + pad) {
          return true;
        }
      }
      continue;
    }
    const steps = 40;
    for (let i = 1; i < steps; i++) {
      const p = cubicAt(a, b, i / steps);
      if (obstacles.some((r) => hits(p, r, pad))) return true;
    }
  }
  return false;
}

/** Nearest y to `want` that is clear of every rect in `rects` (with `pad` clearance). */
function freeY(want: number, rects: Rect[], pad = PAD): number {
  if (rects.length === 0) return want;
  const blocked = rects
    .map((r) => [r.y - pad, r.y + r.h + pad] as const)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [lo, hi] of blocked) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  const inside = merged.find(([lo, hi]) => want > lo && want < hi);
  if (!inside) return want;
  return want - inside[0] <= inside[1] - want ? inside[0] : inside[1];
}

/** Nearest x to `want` within `[minX, maxX]` that clears all rects overlapping `[yLo, yHi]`. */
function freeCorridorX(want: number, minX: number, maxX: number, yLo: number, yHi: number, rects: Rect[]): number {
  const relevant = rects.filter((r) => r.y + r.h + 4 > yLo && r.y - 4 < yHi);
  if (relevant.length === 0) return Math.min(maxX, Math.max(minX, want));
  const blocked = relevant
    .map((r) => [r.x - 10, r.x + r.w + 10] as const)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [lo, hi] of blocked) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  const clamped = Math.min(maxX, Math.max(minX, want));
  const inside = merged.find(([lo, hi]) => clamped > lo && clamped < hi);
  if (!inside) return clamped;
  const candidates = [inside[0], inside[1]].filter((x) => x >= minX && x <= maxX);
  if (candidates.length === 0) return clamped;
  candidates.sort((a, b) => Math.abs(a - want) - Math.abs(b - want));
  return candidates[0];
}

/** Group obstacles into horizontal column bands. */
function groupBands(rects: Rect[]): { l: number; r: number; rects: Rect[] }[] {
  const bands: { l: number; r: number; rects: Rect[] }[] = [];
  for (const r of [...rects].sort((a, b) => a.x - b.x)) {
    const last = bands[bands.length - 1];
    if (last && r.x <= last.r + 4) {
      last.r = Math.max(last.r, r.x + r.w);
      last.rects.push(r);
    } else {
      bands.push({ l: r.x, r: r.x + r.w, rects: [r] });
    }
  }
  return bands;
}

/** Give parallel lines separate tracks where they cross the same column of cards.
 * Plan from card centres, then use the measured handle coordinates for the ends.
 * Only columns strictly between the ends participate, so local links stay curved. */
export function planBypassLanes<T extends { at: string; from: string; kind?: string }>(
  boxes: Map<string, Rect>,
  wires: T[],
) {
  const result = new Map<T, Map<number, number>>();
  for (const band of groupBands([...boxes.values()])) {
    const crossing = wires.flatMap((wire) => {
      const a = boxes.get(wire.at);
      const b = boxes.get(wire.from);
      if (!a || !b || a.x + a.w >= band.l || b.x <= band.r) return [];
      const start = a.y + a.h / 2;
      const end = b.y + b.h / 2;
      // Long local and single-node paths have no intermediate stops. Keep
      // them on a level track across columns when the destination lane is clear.
      if (wire.kind === 'direct' || wire.kind === 'node') return [{ wire, y: end, end }];
      const fraction = (band.r - a.x - a.w) / (b.x - a.x - a.w);
      return [{ wire, y: start + (end - start) * fraction, end }];
    });
    if (crossing.length < 2) continue;
    crossing.sort((a, b) => a.end - b.end || a.y - b.y);
    // Reserve the closest free tracks first. Reassign them in vertical order to
    // avoid crossings introduced solely by several wires preferring one gap.
    const occupied = band.rects.map((r) => ({ ...r, y: r.y - PAD, h: r.h + 2 * PAD }));
    const tracks = crossing.map(({ y }) => {
      const track = freeY(y, occupied, 0);
      occupied.push({ x: band.l, y: track - 12, w: band.r - band.l, h: 24 });
      return track;
    }).sort((a, b) => a - b);
    crossing.forEach(({ wire }, i) => {
      const lanes = result.get(wire) ?? new Map<number, number>();
      lanes.set(band.l, tracks[i]);
      result.set(wire, lanes);
    });
  }
  return result;
}

/**
 * Waypoints that keep a left→right edge from `s` to `t` off every obstacle between them.
 * Returns [] for a clear curve without planned lanes, or a non-forward edge.
 */
export function routeAround(s: Pt, t: Pt, obstacles: Rect[], lanes?: Map<number, number>): Pt[] {
  if (t.x <= s.x) return [];
  // Only columns strictly between source handle and target handle form intermediate bands
  // (excluding nodes in the target's own column prevents a vertical wall right at `t.x - 1`).
  const between = obstacles.filter((r) => r.x < t.x - 2 && r.x + r.w > s.x + 2);
  if (between.length === 0) return [];

  if (!lanes?.size && !smoothPathHitsObstacles([s, t], between, 2)) return [];

  const bands = groupBands(between);
  const pts: Pt[] = [];
  let cur = s;
  for (const b of bands) {
    const mid = (b.l + b.r) / 2;
    const frac = Math.min(1, Math.max(0, (mid - cur.x) / Math.max(1, t.x - cur.x)));
    const y = freeY(lanes?.get(b.l) ?? cur.y + (t.y - cur.y) * frac, b.rects, PAD);
    const enterX = Math.max(b.l - LEAD, cur.x + 4);
    const exitX = Math.min(b.r + LEAD, t.x - 4);
    if (exitX <= enterX) continue;
    pts.push({ x: enterX, y }, { x: exitX, y });
    cur = { x: exitX, y };
  }
  // Arrive level with the target when there is enough corridor room
  if (t.x - cur.x > LEAD * 2.5) pts.push({ x: t.x - LEAD, y: t.y });
  return pts;
}

/**
 * Guaranteed obstacle-free path for ANY edge (`s` -> `t`, whether forward, same-column, or backward).
 * Returns `{ path, labelX, labelY }` ready for `<BaseEdge>`.
 */
export function routeEdgePath(
  s: Pt,
  t: Pt,
  obstacles: Rect[],
  lanes?: Map<number, number>,
): { path: string; labelX: number; labelY: number } {
  // Forward left→right edge
  if (t.x > s.x + 8) {
    const relevant = obstacles.filter((r) => r.x < t.x - 2 && r.x + r.w > s.x + 2);
    if (!lanes?.size && !smoothPathHitsObstacles([s, t], relevant, 2)) {
      return {
        path: smoothPath([s, t]),
        labelX: (s.x + t.x) / 2,
        labelY: (s.y + t.y) / 2,
      };
    }

    const waypoints = routeAround(s, t, obstacles, lanes);
    const smoothPts = [s, ...waypoints, t];
    // Verify the curved smoothPath genuinely clears every obstacle; if tight corridors still cause
    // a cubic curve to clip a card corner, switch cleanly to an obstacle-free rounded corridor path.
    if (!smoothPathHitsObstacles(smoothPts, relevant, 1)) {
      const a = smoothPts[smoothPts.length - 2];
      return {
        path: smoothPath(smoothPts),
        labelX: (a.x + t.x) / 2,
        labelY: (a.y + t.y) / 2,
      };
    }

    const ortho = buildForwardCorridorPath(s, t, relevant);
    const midIdx = Math.max(0, ortho.length - 2);
    return {
      path: roundedPolylinePath(ortho),
      labelX: (ortho[midIdx].x + t.x) / 2,
      labelY: (ortho[midIdx].y + t.y) / 2,
    };
  }

  // Same-column or backward edge (e.g., manually dragged card left of its source):
  // Exit right into the gutter, glide horizontally through a clear gap across all spanning obstacles,
  // drop cleanly in the left gutter of the target, and enter from the left.
  const outX = s.x + 22;
  const inX = t.x - 22;
  const spanMinX = Math.min(inX, outX) - 4;
  const spanMaxX = Math.max(inX, outX) + 4;
  const spanning = obstacles.filter((r) => r.x + r.w > spanMinX && r.x < spanMaxX);
  const channelY = freeY((s.y + t.y) / 2, spanning, PAD);

  const pts: Pt[] = [
    s,
    { x: outX, y: s.y },
    { x: outX, y: channelY },
    { x: inX, y: channelY },
    { x: inX, y: t.y },
    t,
  ];
  return {
    path: roundedPolylinePath(pts),
    labelX: (outX + inX) / 2,
    labelY: channelY,
  };
}

/** Orthogonal corridor path through inter-column vertical corridors and inter-card horizontal gaps. */
function buildForwardCorridorPath(s: Pt, t: Pt, obstacles: Rect[]): Pt[] {
  const bands = groupBands(obstacles);
  const pts: Pt[] = [s];
  let cur = s;

  for (const b of bands) {
    const mid = (b.l + b.r) / 2;
    const frac = Math.min(1, Math.max(0, (mid - cur.x) / Math.max(1, t.x - cur.x)));
    const laneY = freeY(cur.y + (t.y - cur.y) * frac, b.rects, PAD);

    const corridorMinX = cur.x + 6;
    const corridorMaxX = Math.max(corridorMinX, b.l - 10);
    const turnX = freeCorridorX(
      (corridorMinX + corridorMaxX) / 2,
      corridorMinX,
      corridorMaxX,
      Math.min(cur.y, laneY),
      Math.max(cur.y, laneY),
      obstacles,
    );
    const exitX = Math.min(b.r + 12, t.x - 8);

    pts.push({ x: turnX, y: cur.y }, { x: turnX, y: laneY }, { x: exitX, y: laneY });
    cur = { x: exitX, y: laneY };
  }

  if (Math.abs(cur.y - t.y) > 0.5) {
    const finalMinX = cur.x;
    const finalMaxX = Math.max(finalMinX, t.x - 8);
    const finalX = freeCorridorX(
      (finalMinX + finalMaxX) / 2,
      finalMinX,
      finalMaxX,
      Math.min(cur.y, t.y),
      Math.max(cur.y, t.y),
      obstacles,
    );
    pts.push({ x: finalX, y: cur.y }, { x: finalX, y: t.y });
  }
  pts.push(t);
  return pts;
}
