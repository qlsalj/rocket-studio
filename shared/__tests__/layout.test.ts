import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '../model/defaults';
import { adoptNewCards } from '../analysis/overviewChanges';
import { addPolicy } from '../model/ops';
import {
  addBoard,
  addCardsToBoard,
  clearCardPositions,
  findBoard,
  nextBoardName,
  removeBoard,
  removeCardFromBoard,
  renameBoard,
  restoreBoard,
  setCardPosition,
  addOverviewAlias,
  clearOverviewPositions,
  moveOverviewAlias,
  nearestCopy,
  removeOverviewAlias,
  setOverviewPosition,
} from '../model/layout';
import { compileShadowrocket } from '../compile/shadowrocket';

describe('overview layout', () => {
  it('stores positions and copies, and 自动排版 keeps the copies', () => {
    let p = createEmptyProject('t');
    p = setOverviewPosition(p, 'policy:a', { x: 10.4, y: 20.6 });
    p = addOverviewAlias(p, 'sub:s', { x: 700, y: 900 }, 'c1');
    p = moveOverviewAlias(p, 'c1', { x: 710, y: 950 });
    expect(p.layout?.overview?.positions).toEqual({ 'policy:a': { x: 10, y: 21 } });
    expect(p.layout?.overview?.aliases).toEqual([{ id: 'c1', of: 'sub:s', x: 710, y: 950 }]);
    p = clearOverviewPositions(p);
    expect(p.layout?.overview?.positions).toBeUndefined();
    expect(p.layout?.overview?.aliases).toHaveLength(1);
    p = removeOverviewAlias(p, 'c1');
    expect(p.layout?.overview?.aliases).toEqual([]);
  });

  it('does not change compiled output', () => {
    const base = createEmptyProject('t');
    const moved = addOverviewAlias(
      setOverviewPosition(base, 'builtin:DIRECT', { x: 1, y: 2 }),
      'x',
      { x: 0, y: 0 },
      'c',
    );
    // Only the metadata line (which carries the whole project, layout included) may differ
    const body = (conf: string) => conf.split('\n').slice(1).join('\n');
    expect(body(compileShadowrocket(moved, {}).conf)).toBe(body(compileShadowrocket(base, {}).conf));
  });

  it('ends a line at the nearest copy', () => {
    const src = { key: 'exit', x: 0, y: 1000, w: 300, h: 100 };
    const top = { key: 'sub', x: 700, y: 0, w: 250, h: 100 };
    const low = { key: 'alias', x: 700, y: 980, w: 250, h: 100 };
    expect(nearestCopy(src, [top, low]).key).toBe('alias');
    expect(nearestCopy({ ...src, y: 0 }, [top, low]).key).toBe('sub');
  });
});

describe('图层', () => {
  it('keeps its own cards and positions, apart from 「全部」', () => {
    let p = createEmptyProject('t');
    p = setOverviewPosition(p, 'builtin:DIRECT', { x: 40, y: 48 });
    p = addBoard(p, { id: 'b1', name: nextBoardName(p) });
    expect(findBoard(p, 'b1')?.name).toBe('图层 1');
    expect(nextBoardName(p)).toBe('图层 2');
    p = addCardsToBoard(p, 'b1', ['builtin:DIRECT', 'policy:a', 'builtin:DIRECT']);
    p = setCardPosition(p, 'b1', 'policy:a', { x: 500.2, y: 300.7 });
    expect(findBoard(p, 'b1')).toMatchObject({
      cards: ['builtin:DIRECT', 'policy:a'],
      positions: { 'policy:a': { x: 500, y: 301 } },
    });
    expect(p.layout?.overview?.positions).toEqual({ 'builtin:DIRECT': { x: 40, y: 48 } });

    p = clearCardPositions(p, 'b1');
    expect(findBoard(p, 'b1')?.positions).toBeUndefined();
    expect(p.layout?.overview?.positions).toEqual({ 'builtin:DIRECT': { x: 40, y: 48 } });

    p = addCardsToBoard(p, 'b1', ['sub:s'], { x: 700, y: 90 });
    expect(findBoard(p, 'b1')?.positions).toEqual({ 'sub:s': { x: 700, y: 90 } });
    p = removeCardFromBoard(p, 'b1', 'sub:s');
    expect(findBoard(p, 'b1')).toMatchObject({ cards: ['builtin:DIRECT', 'policy:a'], positions: {} });

    p = renameBoard(p, 'b1', '  流媒体 ');
    expect(findBoard(p, 'b1')?.name).toBe('流媒体');
    expect(renameBoard(p, 'b1', '   ')).toBe(p);
    const kept = findBoard(p, 'b1')!;
    p = removeBoard(p, 'b1');
    expect(p.layout?.overview?.boards).toBeUndefined();
    const back = restoreBoard(p, kept, 0);
    expect(findBoard(back, 'b1')).toEqual(kept);
    expect(restoreBoard(back, kept, 0)).toBe(back);
    expect(p.layout?.overview?.positions).toEqual({ 'builtin:DIRECT': { x: 40, y: 48 } });
  });

  it('never changes what is compiled', () => {
    const base = createEmptyProject('t');
    let p = addBoard(base, { id: 'b1', name: '工作', cards: ['builtin:DIRECT'] });
    p = setCardPosition(p, 'b1', 'builtin:DIRECT', { x: 1, y: 2 });
    const body = (conf: string) => conf.split('\n').slice(1).join('\n'); // metadata line carries the layout
    expect(body(compileShadowrocket(p, {}).conf)).toBe(body(compileShadowrocket(base, {}).conf));
  });

  it('puts new cards on the layer being shown, without a position, and only once', () => {
    let p = createEmptyProject('t');
    p = addBoard(p, { id: 'b1', name: '工作', cards: ['builtin:DIRECT'] });
    const next = addPolicy(p, {
      id: 'g',
      name: 'G',
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }],
    } as never);
    const adopted = adoptNewCards(p, next, 'b1');
    expect(findBoard(adopted, 'b1')?.cards).toEqual(['builtin:DIRECT', 'policy:g']);
    expect(findBoard(adopted, 'b1')?.positions).toBeUndefined();
    expect(adoptNewCards(p, adopted, 'b1')).toBe(adopted);
    expect(adoptNewCards(p, next, null)).toBe(next);
    expect(adoptNewCards(p, next, 'gone')).toBe(next);
  });
});
