import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addChain, addPolicy, addRoute, addSubscription, setFinalExit } from '@shared/model/ops';
import { detailEdges } from '../TopologyView';
import { topologyLineStyles } from '../topologyLines';

const group = (policyId: string) => ({ kind: 'policy', policyId } as const);
const chain = (chainId: string) => ({ kind: 'chain', chainId } as const);
const direct = { kind: 'builtin', name: 'DIRECT' } as const;
const reject = { kind: 'builtin', name: 'REJECT' } as const;
const landing = { kind: 'sub', subscriptionId: 'vps', nodeName: 'HK' } as const;
const filter = { kind: 'filter' as const, filter: { subscriptionIds: ['airport'], keywordGroups: [], excludeKeywords: [] } };

function fixture() {
  let p = addSubscription(createEmptyProject(), { id: 'airport', name: 'A', kind: 'airport', urlSecretRef: 'a' });
  p = addSubscription(p, { id: 'vps', name: 'B', kind: 'landing', urlSecretRef: 'b' });
  p = addPolicy(p, { id: 'front', name: 'Front', type: 'fallback', members: [filter] });
  p = addChain(p, { id: 'first', name: 'One', via: group('front'), landing });
  p = addChain(p, { id: 'second', name: 'Two', via: chain('first'), landing: { ...landing, nodeName: 'JP' } });
  p = addPolicy(p, { id: 'pool', name: 'Pool', type: 'fallback', members: [chain('first'), chain('second')] });
  p = addPolicy(p, { id: 'service', name: 'Service', type: 'select', members: [group('pool'), direct, filter] });
  p = addRoute(p, { id: 'local', name: 'Local', enabled: true, matches: [], target: direct });
  p = addRoute(p, { id: 'block', name: 'Block', enabled: true, matches: [], target: reject, exceptionOf: 'local' });
  return setFinalExit(p, group('service'));
}

describe('detail canvas line semantics', () => {
  it('retains stable IDs and exception editing anchors, and styles automatic members as default paths', () => {
    const edges = detailEdges(fixture(), new Map(), null);
    const byId = Object.fromEntries(edges.map(e => [e.id, e.data?.lineKind]));
    expect(byId).toMatchObject({
      'e-pol-front->sub:airport': 'filter',
      'e-chain-via-first->policy:front': 'front',
      'e-chain-via-second->chain:first': 'chain',
      'e-pol-pool->chain:first': 'main',
      'e-pol-pool->chain:second': 'main',
      'e-pol-service->policy:pool': 'main',
      'e-route-__FINAL__->policy:service': 'main',
      'e-route-local->builtin:DIRECT': 'direct',
      'e-exc-block->builtin:REJECT': 'reject',
    });
    expect(edges.find(e => e.id.startsWith('e-exc-'))).toMatchObject({ source: 'route:block', target: 'builtin:REJECT', label: '例外 0 条' });
    for (const edge of edges) {
      const kind = edge.data?.lineKind as keyof typeof topologyLineStyles;
      expect(edge.className).toContain('flow-' + kind);
      expect(edge.style).toEqual(topologyLineStyles[kind]);
    }
  });

  it('draws only the actual rejected rules and arrows toward the stop', () => {
    const p = addRoute(fixture(), { id: 'ads', name: '广告拦截', enabled: true, matches: [], target: reject });
    const rejected = detailEdges(p, new Map(), null).filter(e => e.data?.lineKind === 'reject');
    expect(rejected.map(e => [e.source, e.target])).toEqual([
      ['route:ads', 'builtin:REJECT'], ['route:block', 'builtin:REJECT'],
    ]);
  });

  it('only shows the selected group’s alternatives and keeps one connection per subscription', () => {
    const p = fixture();
    const optionalIds = (selection: Parameters<typeof detailEdges>[2]) =>
      detailEdges(p, new Map(), selection).filter(e => e.data?.lineKind === 'optional').map(e => e.id);
    expect(optionalIds(null)).toEqual([]);
    expect(optionalIds({ kind: 'subscription', id: 'airport' })).toEqual([]);
    const service = { kind: 'policy', id: 'service' } as const;
    expect(optionalIds(service)).toEqual(['e-pol-service->builtin:DIRECT', 'e-pol-service->sub:airport']);
    p.policies.find(g => g.id === 'service')!.members.unshift(filter);
    expect(detailEdges(p, new Map(), service).filter(e => e.id === 'e-pol-service->sub:airport'))
      .toMatchObject([{ data: { lineKind: 'filter' } }]);
  });
});
