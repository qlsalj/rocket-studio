import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '../../../shared/model/defaults';
import { addPolicy, addRoute, addSubscription, setFinalExit } from '../../../shared/model/ops';
import {
  computeLandingNodeReferences,
  foldChainsIntoRows,
  isDirectRowHoverEdgeLit,
  isExternalRowLink,
  routeThroughLandingRows,
  walkDirectLandingRow,
  walkRowLinks,
  type LandingChain,
} from '../landingRows';

// 机场B → HK 前置 / JP 前置 → VPS C rows (中转节点1, 中转节点2) → two chains → 大部分服务
const links = [
  { from: 'policy:hk', to: 'sub:air' },
  { from: 'policy:jp', to: 'sub:air' },
  { from: 'chain:c1', to: 'policy:hk' },
  { from: 'chain:c1', to: 'sub:vps' },
  { from: 'chain:c2', to: 'policy:jp' },
  { from: 'chain:c2', to: 'sub:vps' },
  { from: 'policy:most', to: 'chain:c1' },
  { from: 'policy:most', to: 'chain:c2' },
];
const chains: LandingChain[] = [
  { key: 'chain:c1', landingSubKey: 'sub:vps', landingNodeName: '中转节点1', viaKey: 'policy:hk' },
  { key: 'chain:c2', landingSubKey: 'sub:vps', landingNodeName: '中转节点2', viaKey: 'policy:jp' },
];
const rows = new Map([['sub:vps', ['中转节点1', '中转节点2', '美国']]]);

describe('lines through VPS landing rows', () => {
  const out = routeThroughLandingRows(links, chains, rows);

  it('draws 前置 → VPS row → chain instead of 前置 → chain', () => {
    expect(out).toContainEqual({
      from: 'sub:vps',
      to: 'policy:hk',
      row: { side: 'in', index: 0 },
      sems: [{ from: 'chain:c1', to: 'policy:hk' }],
    });
    expect(out).toContainEqual({ from: 'chain:c1', to: 'sub:vps', row: { side: 'out', index: 0 } });
    expect(out).toContainEqual({
      from: 'sub:vps',
      to: 'policy:jp',
      row: { side: 'in', index: 1 },
      sems: [{ from: 'chain:c2', to: 'policy:jp' }],
    });
    expect(out.some((l) => l.from === 'chain:c1' && l.to === 'policy:hk')).toBe(false);
    // everything else is left alone
    expect(out).toContainEqual({ from: 'policy:most', to: 'chain:c1' });
    expect(out).toHaveLength(links.length);
  });

  it('keeps the plain lines when the VPS card is not on screen', () => {
    expect(routeThroughLandingRows(links, chains, new Map())).toEqual(links);
  });

  it('merges the line of two chains sharing a 前置 and a landing node', () => {
    const twin: LandingChain = { ...chains[0], key: 'chain:c3' };
    const more = [...links, { from: 'chain:c3', to: 'policy:hk' }, { from: 'chain:c3', to: 'sub:vps' }];
    const routed = routeThroughLandingRows(more, [...chains, twin], rows);
    const shared = routed.filter((l) => l.from === 'sub:vps' && l.to === 'policy:hk');
    expect(shared).toHaveLength(1);
    // The one line stands for both chains, so disconnecting it changes both
    expect(shared[0].sems).toEqual([
      { from: 'chain:c1', to: 'policy:hk' },
      { from: 'chain:c3', to: 'policy:hk' },
    ]);
  });

  it('highlights one path through the VPS, not every 前置 of it', () => {
    const fromChain = walkRowLinks(out, ['chain:c1'], false);
    expect([...fromChain].sort()).toEqual(['chain:c1', 'policy:hk', 'sub:air', 'sub:vps']);
    const fromJp = walkRowLinks(out, ['policy:jp'], true);
    expect(fromJp.has('chain:c2')).toBe(true);
    expect(fromJp.has('chain:c1')).toBe(false);
    expect(fromJp.has('policy:most')).toBe(true);
  });
});

describe('foldChainsIntoRows', () => {
  const folded = new Map([['chain:us', { cardKey: 'sub:vps', index: 5 }]]);

  it('drops the row → chain line and wires what uses the chain to the row', () => {
    const out = foldChainsIntoRows(
      [
        { from: 'chain:us', to: 'sub:vps', row: { side: 'out', index: 5 } },
        { from: 'sub:vps', to: 'policy:us-front', row: { side: 'in', index: 5 }, sems: [{ from: 'chain:us', to: 'policy:us-front' }] },
        { from: 'policy:ai', to: 'chain:us' },
        { from: 'policy:ai', to: 'sub:air' },
      ],
      folded,
    );
    expect(out).toEqual([
      { from: 'sub:vps', to: 'policy:us-front', row: { side: 'in', index: 5 }, sems: [{ from: 'chain:us', to: 'policy:us-front' }] },
      { from: 'policy:ai', to: 'sub:vps', row: { side: 'out', index: 5 }, sems: [{ from: 'policy:ai', to: 'chain:us' }] },
      { from: 'policy:ai', to: 'sub:air' },
    ]);
  });

  it('keeps a highlight on the row: from the group it reaches only that row’s 前置', () => {
    const links = foldChainsIntoRows(
      [
        { from: 'sub:vps', to: 'policy:us-front', row: { side: 'in', index: 5 }, sems: [{ from: 'chain:us', to: 'policy:us-front' }] },
        { from: 'sub:vps', to: 'policy:hk-front', row: { side: 'in', index: 0 }, sems: [{ from: 'chain:hk', to: 'policy:hk-front' }] },
        { from: 'policy:ai', to: 'chain:us' },
      ],
      folded,
    );
    const lit = walkRowLinks(links, ['policy:ai'], false);
    expect(lit.has('policy:us-front')).toBe(true);
    expect(lit.has('policy:hk-front')).toBe(false);
  });

  it('leaves links alone when nothing is folded', () => {
    const links = [{ from: 'policy:ai', to: 'chain:us' }];
    expect(foldChainsIntoRows(links, new Map())).toBe(links);
  });
});

describe('foldChainsIntoRows: chains through chains', () => {
  // chain B (row 2) goes via chain A (row 0); both are rows of the same VPS card
  const folded = new Map([
    ['chain:a', { cardKey: 'sub:vps', index: 0 }],
    ['chain:b', { cardKey: 'sub:vps', index: 2 }],
  ]);
  const links = foldChainsIntoRows(
    [
      { from: 'sub:vps', to: 'chain:a', row: { side: 'in', index: 2 }, sems: [{ from: 'chain:b', to: 'chain:a' }] },
      { from: 'sub:vps', to: 'policy:front', row: { side: 'in', index: 0 }, sems: [{ from: 'chain:a', to: 'policy:front' }] },
      { from: 'sub:vps', to: 'policy:other', row: { side: 'in', index: 1 }, sems: [{ from: 'chain:x', to: 'policy:other' }] },
      { from: 'policy:ai', to: 'chain:b' },
    ],
    folded,
  );

  it('keeps both row ends of a row-to-row line', () => {
    expect(links[0]).toEqual({
      from: 'sub:vps',
      to: 'sub:vps',
      row: { side: 'in', index: 2 },
      outRow: 0,
      sems: [{ from: 'chain:b', to: 'chain:a' }],
    });
  });

  it('draws no same-card loop but preserves the dependency for tracing and cross-subscription wires', () => {
    expect(links.filter(isExternalRowLink)).toEqual(links.slice(1));
    expect(isExternalRowLink({ ...links[0], to: 'sub:other-vps' })).toBe(true);
    expect(walkRowLinks(links, [{ key: 'sub:vps', row: 2 }], false).has('policy:front')).toBe(true);
  });

  it('follows the rows: AI → row B → row A → A’s 前置, not the other rows', () => {
    const lit = walkRowLinks(links, ['policy:ai'], false);
    expect(lit.has('policy:front')).toBe(true);
    expect(lit.has('policy:other')).toBe(false);
  });

  it('a search can start from one row only', () => {
    const lit = walkRowLinks(links, [{ key: 'sub:vps', row: 1 }], false);
    expect(lit.has('policy:other')).toBe(true);
    expect(lit.has('policy:front')).toBe(false);
  });
});

describe('foldChainsIntoRows: 本机 entry', () => {
  it('moves a 本机 → chain line onto the chain’s row, keeping what it stands for', () => {
    const out = foldChainsIntoRows(
      [{ from: 'chain:us', to: 'local:device' }],
      new Map([['chain:us', { cardKey: 'sub:vps', index: 5 }]]),
    );
    expect(out).toEqual([
      { from: 'sub:vps', to: 'local:device', row: { side: 'in', index: 5 }, sems: [{ from: 'chain:us', to: 'local:device' }] },
    ]);
  });
});

describe('Section III.1: landing node direct references & isolated row hover', () => {
  it('computes direct policy, stacked-policy, filter, single-node route, and FINAL references for a landing node', () => {
    let p = createEmptyProject('LandingRefs');
    p = addSubscription(p, {
      id: 'sub-hinet',
      name: 'hinet-edge',
      kind: 'landing',
      urlSecretRef: 'sec-hinet',
      cache: {
        fetchedAt: '2026-01-01T00:00:00Z',
        nodes: [
          { name: '🇹🇼 HiNet 香港三网入口', type: 'hy2' },
          { name: '🇹🇼 HiNet CF 备用', type: 'hy2' },
          { name: '🇹🇼 HiNet 闲置节点', type: 'hy2' },
        ],
      },
    });
    p = addPolicy(p, {
      id: 'pol-hinet-auto',
      name: 'HiNet 自动',
      type: 'fallback',
      members: [
        { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-hinet', nodeName: '🇹🇼 HiNet 香港三网入口' } },
      ],
    });
    p = addPolicy(p, {
      id: 'pol-gemini',
      name: 'Gemini',
      type: 'select',
      members: [
        { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-hinet', nodeName: '🇹🇼 HiNet 香港三网入口' } },
      ],
    });
    p = addPolicy(p, {
      id: 'pol-filter',
      name: 'HiNet 筛选组',
      type: 'url-test',
      members: [
        { kind: 'filter', filter: { subscriptionIds: ['sub-hinet'], keywordGroups: [['CF']], excludeKeywords: [] } },
      ],
    });
    p = addRoute(p, {
      id: 'r-direct',
      name: '直连台湾',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'tw.test' }],
      target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-hinet', nodeName: '🇹🇼 HiNet 香港三网入口' } },
      enabled: true,
    });
    p = setFinalExit(p, {
      kind: 'node',
      node: { kind: 'sub', subscriptionId: 'sub-hinet', nodeName: '🇹🇼 HiNet CF 备用' },
    });

    const stackMap = new Map<string, string>([['pol-gemini', 'stack:ai-stack']]);
    const nodes = p.subscriptions[0].cache!.nodes;

    expect(computeLandingNodeReferences(p, 'sub-hinet', nodes[0], stackMap)).toEqual([
      { key: 'policy:pol-hinet-auto', name: 'HiNet 自动', kind: 'policy' },
      { key: 'stack:ai-stack', name: 'Gemini', kind: 'policy' },
      { key: 'node:sub:sub-hinet:🇹🇼 HiNet 香港三网入口', name: '直连台湾', kind: 'route' },
    ]);
    expect(computeLandingNodeReferences(p, 'sub-hinet', nodes[1], stackMap)).toEqual([
      { key: 'policy:pol-filter', name: 'HiNet 筛选组', kind: 'policy' },
      { key: 'node:sub:sub-hinet:🇹🇼 HiNet CF 备用', name: '默认出口（FINAL）', kind: 'route' },
    ]);
    expect(computeLandingNodeReferences(p, 'sub-hinet', nodes[2], stackMap)).toEqual([]);
  });

  it('walkDirectLandingRow + isDirectRowHoverEdgeLit highlight only hovered row’s consumers and exact pool edges', () => {
    const graphLinks = [
      // Chain on row 0 of sub:hinet via policy:hk-front -> policy:chain-consumer
      { from: 'sub:hinet', to: 'policy:hk-front', row: { side: 'in' as const, index: 0 } },
      { from: 'policy:chain-consumer', to: 'sub:hinet', row: { side: 'out' as const, index: 0 } },
      // Pool edges leaving sub:hinet: Row 1 -> policy:hinet-auto; Row 2 -> policy:ai; Row 3 -> policy:unrelated
      { from: 'policy:hinet-auto', to: 'sub:hinet' },
      { from: 'policy:ai', to: 'sub:hinet' },
      { from: 'policy:unrelated', to: 'sub:hinet' },
      // Downstream parent policy:ai ALSO consumes policy:hinet-auto
      { from: 'policy:ai', to: 'policy:hinet-auto' },
    ];
    // Hovering Row 1 (direct consumer: policy:hinet-auto ONLY, NOT policy:ai directly)
    const directConsumers = new Set(['policy:hinet-auto']);
    const lit = walkDirectLandingRow(graphLinks, 'sub:hinet', [...directConsumers]);
    expect([...lit].sort()).toEqual(['policy:ai', 'policy:hinet-auto', 'sub:hinet']);
    expect(lit.has('policy:unrelated')).toBe(false);
    expect(lit.has('policy:hk-front')).toBe(false);
    expect(lit.has('policy:chain-consumer')).toBe(false);

    // Pool edge sub:hinet -> policy:hinet-auto lights up, and downstream policy:hinet-auto -> policy:ai lights up
    expect(isDirectRowHoverEdgeLit(graphLinks[2], 'sub:hinet', directConsumers, lit)).toBe(true);
    expect(isDirectRowHoverEdgeLit(graphLinks[5], 'sub:hinet', directConsumers, lit)).toBe(true);
    // Unrelated pool edge sub:hinet -> policy:ai (belonging to Row 2!) must NOT light up!
    expect(isDirectRowHoverEdgeLit(graphLinks[3], 'sub:hinet', directConsumers, lit)).toBe(false);
    // Unrelated chain-row edges must NOT light up!
    expect(isDirectRowHoverEdgeLit(graphLinks[0], 'sub:hinet', directConsumers, lit)).toBe(false);
    expect(isDirectRowHoverEdgeLit(graphLinks[1], 'sub:hinet', directConsumers, lit)).toBe(false);
    // Unrelated incoming edge to sub:hinet (even without row) must NOT light up!
    expect(
      isDirectRowHoverEdgeLit({ from: 'sub:hinet', to: 'policy:ai' }, 'sub:hinet', directConsumers, lit),
    ).toBe(false);
  });
});

it('retains default, optional and direct styles through the specific landing rows', () => {
  const routed = routeThroughLandingRows([
    { from: 'chain:c1', to: 'policy:hk', kind: 'default' },
    { from: 'chain:c1', to: 'sub:vps', kind: 'default' },
    { from: 'policy:service', to: 'chain:c1', kind: 'optional' },
    { from: 'policy:hub', to: 'sub:vps', kind: 'default', landingNodeName: '美国' },
    { from: 'chain:c2', to: 'local:network', kind: 'direct' },
  ], [chains[0], { ...chains[1], viaKey: 'local:network' }], rows);
  const folded = foldChainsIntoRows(routed, new Map([['chain:c1', { cardKey: 'sub:vps', index: 0 }]]));
  expect(folded).toMatchObject([
    { from: 'sub:vps', kind: 'default', row: { side: 'in', index: 0 } },
    { to: 'sub:vps', kind: 'optional', row: { side: 'out', index: 0 } },
    { to: 'sub:vps', kind: 'default', row: { side: 'out', index: 2 } },
    { from: 'sub:vps', kind: 'direct', row: { side: 'in', index: 1 } },
  ]);
});
