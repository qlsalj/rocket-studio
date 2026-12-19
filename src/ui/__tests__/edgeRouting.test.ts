import { describe, expect, it } from 'vitest';
import {
  planBypassLanes,
  roundedPolylinePath,
  routeAround,
  routeEdgePath,
  smoothPath,
  smoothPathHitsObstacles,
  type Rect,
} from '../edgeRouting';

describe('topology edge routing', () => {
  it('gives bypass wires ordered, separate lanes and leaves adjacent cards alone', () => {
    const boxes = new Map([
      ['source', { x: 0, y: 100, w: 200, h: 100 }],
      ['mid', { x: 280, y: 50, w: 220, h: 200 }],
      ['top', { x: 580, y: 50, w: 200, h: 80 }],
      ['bottom', { x: 580, y: 135, w: 200, h: 80 }],
    ]);
    const top = { at: 'source', from: 'top' };
    const bottom = { at: 'source', from: 'bottom' };
    const local = { at: 'source', from: 'mid' };
    const lanes = planBypassLanes(boxes, [bottom, local, top]);
    expect(lanes.has(local)).toBe(false);
    const first = lanes.get(top)!.get(280)!;
    const second = lanes.get(bottom)!.get(280)!;
    expect(second - first).toBeGreaterThanOrEqual(12);
    for (const [wire, y] of [[top, first], [bottom, second]] as const) {
      const obstacle = boxes.get('mid')!;
      const a = { x: 200, y: 150 };
      const b = { x: 580, y: boxes.get(wire.from)!.y + 40 };
      const pts = routeAround(a, b, [obstacle], lanes.get(wire));
      expect(pts[0].y).toBe(y);
      expect(smoothPathHitsObstacles([a, ...pts, b], [obstacle])).toBe(false);
    }
    expect(planBypassLanes(boxes, [top, local]).size).toBe(0);
  });

  it('keeps the plain curve when nothing is in the way', () => {
    expect(routeAround({ x: 0, y: 100 }, { x: 600, y: 100 }, [{ x: 300, y: 300, w: 200, h: 80 }])).toEqual([]);
  });

  it('goes around a node that sits on the straight line', () => {
    const block = { x: 300, y: 60, w: 200, h: 80 };
    const pts = routeAround({ x: 0, y: 100 }, { x: 700, y: 100 }, [block]);
    expect(pts).toHaveLength(3);
    expect(pts[2].y).toBe(100);
    for (const p of pts.slice(0, 2)) expect(p.y <= block.y - 12 || p.y >= block.y + block.h + 12).toBe(true);
    expect(pts[0].x).toBeLessThan(block.x);
    expect(pts[1].x).toBeGreaterThan(block.x + block.w);
  });

  it('threads the gap between two stacked nodes', () => {
    const top = { x: 300, y: 0, w: 200, h: 90 };
    const bottom = { x: 300, y: 150, w: 200, h: 90 };
    const pts = routeAround({ x: 0, y: 80 }, { x: 700, y: 80 }, [top, bottom]);
    expect(pts[0].y).toBeGreaterThanOrEqual(102);
    expect(pts[0].y).toBeLessThanOrEqual(138);
  });

  it('does not clip intermediate cards on steep cross-column edges', () => {
    const obstacles: Rect[] = [
      { x: 450, y: 100, w: 260, h: 110 },
      { x: 450, y: 254, w: 260, h: 110 },
      { x: 450, y: 408, w: 260, h: 110 },
      { x: 450, y: 562, w: 260, h: 110 },
      // Target column sibling card
      { x: 790, y: 100, w: 280, h: 200 },
    ];
    const s = { x: 370, y: 620 };
    const t = { x: 790, y: 160 };
    const routed = routeEdgePath(s, t, obstacles);
    expect(routed.path.startsWith('M 370,620')).toBe(true);
    expect(routed.path.endsWith('790,160')).toBe(true);
    // If smoothPath was used, ensure it does not hit any obstacle
    if (routed.path.includes(' C ')) {
      const pts = [s, ...routeAround(s, t, obstacles), t];
      expect(smoothPathHitsObstacles(pts, obstacles.slice(0, 4), 1)).toBe(false);
    }
  });

  it('routes same-column and backward edges through a clear horizontal channel instead of through cards', () => {
    const obstacles: Rect[] = [
      { x: 450, y: 200, w: 260, h: 100 },
      { x: 450, y: 344, w: 260, h: 100 },
    ];
    // Same-column edge from card below (y=500, right handle x=710) to card above (y=120, left handle x=450)
    const routed = routeEdgePath({ x: 710, y: 500 }, { x: 450, y: 120 }, obstacles);
    expect(routed.path.startsWith('M 710,500')).toBe(true);
    expect(routed.path.endsWith('450,120')).toBe(true);
    // The horizontal channel y (labelY) must clear every spanning obstacle
    for (const r of obstacles) {
      expect(routed.labelY <= r.y - 10 || routed.labelY >= r.y + r.h + 10).toBe(true);
    }
  });

  it('builds smooth and rounded polyline paths starting and ending at the given points', () => {
    const d = smoothPath([{ x: 0, y: 0 }, { x: 50, y: 20 }, { x: 100, y: 20 }]);
    expect(d.startsWith('M 0,0')).toBe(true);
    expect(d.endsWith('100,20')).toBe(true);

    const p = roundedPolylinePath([{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 80 }, { x: 100, y: 80 }]);
    expect(p.startsWith('M 0,0')).toBe(true);
    expect(p.endsWith('100,80')).toBe(true);
    expect(p.includes(' Q ')).toBe(true);
  });
});

it('keeps direct and single-node routes level across unobstructed columns', () => {
  const boxes = new Map([
    ['source', { x: 0, y: 100, w: 200, h: 100 }],
    ['front', { x: 280, y: 100, w: 200, h: 80 }],
    ['vps', { x: 560, y: 50, w: 200, h: 200 }],
    ['apple', { x: 840, y: 300, w: 200, h: 80 }],
    ['node', { x: 840, y: 500, w: 200, h: 80 }],
  ]);
  const direct = { at: 'source', from: 'apple', kind: 'direct' };
  const single = { at: 'source', from: 'node', kind: 'node' };
  const lanes = planBypassLanes(boxes, [direct, single]);
  expect([...lanes.get(direct)!.values()]).toEqual([340, 340]);
  expect([...lanes.get(single)!.values()]).toEqual([540, 540]);
});
