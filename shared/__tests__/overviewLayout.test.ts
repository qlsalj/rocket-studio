import { describe, expect, it } from 'vitest';
import { buildFlowLayout, type FlowLayoutItem, type FlowLayoutLink } from '../analysis/overviewLayout';

const card = (key: string, column: FlowLayoutItem['column'], extra?: Partial<FlowLayoutItem>): FlowLayoutItem =>
  ({ key, column, width: 256, height: 70, ...extra });

describe('default flow overview layout', () => {
  it('aligns folded landing rows with fronts and intermediate groups, leaving single-node routes at the bottom', () => {
    const items = [
      card('airport', 0), card('local', 0),
      card('us', 1), card('hk', 1), card('jp', 1),
      card('vps', 2, { width: 280, height: 380, rowCenters: [85, 135, 185, 235, 285, 335] }),
      card('hinet', 3), card('AI', 3, { width: 320 }),
      card('github', 4, { singleNode: true }), card('AI service', 4), card('apple', 4), card('google', 4),
      card('steam', 4), card('final', 4), card('twimg', 4, { singleNode: true }),
    ];
    const links: FlowLayoutLink[] = [
      ...['hk', 'jp', 'us'].map(from => ({ from, to: 'airport' })),
      ...['hk', 'jp', 'us'].map((to, i) => ({ from: 'vps', fromRow: i * 2, to })),
      { from: 'hinet', to: 'vps', toRow: 0 }, { from: 'AI', to: 'vps', toRow: 5 },
      ...['google', 'steam', 'final'].map(from => ({ from, to: 'hinet' })),
      { from: 'AI service', to: 'AI' }, { from: 'apple', to: 'local', kind: 'direct' },
      ...['github', 'twimg'].map(from => ({ from, to: 'airport', kind: 'node' })),
    ];
    const pos = buildFlowLayout(items, links);
    const y = (k: string) => pos.get(k)!.y;
    const x = (k: string) => pos.get(k)!.x;
    for (const link of links) {
      const provider = items.find(c => c.key === link.to)!;
      expect(x(link.from)).toBeGreaterThan(x(link.to) + provider.width + 40);
    }
    expect(new Set([...pos.values()].map(p => p.x)).size).toBe(5);
    expect(y('github')).toBeGreaterThan(y('apple'));
    expect(y('twimg')).toBeGreaterThan(y('github'));
    expect(y('final')).toBeLessThan(y('AI service'));
    expect(y('hinet')).toBe(y('steam'));
    expect(y('AI')).toBe(y('AI service'));
    expect(y('apple')).toBe(y('local'));
    expect(y('hk')).toBeLessThan(y('jp'));
    expect(y('jp')).toBeLessThan(y('us'));
    expect(y('jp') + 35).toBe(y('vps') + 185);
    expect(y('airport')).toBe(y('jp'));
  });

  it('keeps the active path fixed on hover and selection and places unrelated groups below it', () => {
    const items = [card('other', 3), card('source', 0), card('a', 3), card('service', 4)];
    const links = [{ from: 'service', to: 'a' }, { from: 'a', to: 'source' }];
    const pos = buildFlowLayout(items, links);
    expect(pos).toEqual(buildFlowLayout(items, [
      ...links, { from: 'service', to: 'other', kind: 'optional' },
      { from: 'other', to: 'source', kind: 'optional' }, { from: 'other', to: 'offboard' },
    ]));
    expect(pos.get('a')!.y).toBe(pos.get('service')!.y);
    expect(pos.get('a')!.y).toBe(pos.get('source')!.y);
    expect(pos.get('other')!.y).toBeGreaterThan(pos.get('a')!.y + 2 * 14 + 70);
    expect(pos.get('a')!.x - pos.get('source')!.x).toBeLessThan(400);
  });

  it('keeps same-column dependencies together and tolerates cycles', () => {
    const items = [card('a', 3), card('unrelated', 3), card('b', 3), card('exit', 4)];
    const pos = buildFlowLayout(items, [
      { from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'exit', to: 'a' },
    ]);
    expect(pos.get('b')!.y).toBeLessThan(pos.get('unrelated')!.y);
    expect(pos.get('a')!.x).toEqual(pos.get('b')!.x);
    expect(pos.get('b')!.y - pos.get('a')!.y).toBeGreaterThan(70 + 28);
  });

  it('preserves pinned positions and keeps variable-height automatic cards clear of them and each other', () => {
    const items = [
      card('moved', 3, { pinned: { x: 130, y: 36 } }), card('copy', 0, { pinned: { x: 402, y: 40 } }),
      ...Array.from({ length: 34 }, (_, i) => card('exit' + i, 4, { height: 39 + i * 3 })),
      ...Array.from({ length: 12 }, (_, i) => card('sub' + i, 0, { height: 53 + i * 2 })),
    ];
    const links = Array.from({ length: 34 }, (_, i) => ({ from: 'exit' + i, to: 'sub' + i % 12 }));
    const pos = buildFlowLayout(items, links);
    expect(pos.size).toBe(items.length);
    for (const [i, a] of items.entries()) {
      const p = pos.get(a.key)!;
      if (a.pinned) expect(p).toEqual(a.pinned);
      for (const b of items.slice(i + 1)) {
        const q = pos.get(b.key)!;
        expect(p.x + a.width <= q.x || q.x + b.width <= p.x ||
          p.y + a.height < q.y || q.y + b.height < p.y).toBe(true);
      }
    }
    expect(buildFlowLayout([], [])).toEqual(new Map());
  });
});
