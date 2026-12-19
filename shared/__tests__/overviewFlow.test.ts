import { describe, expect, it } from 'vitest';
import { addBoard, findBoard, setRouteExpanded } from '../model/layout';
import { buildOverview } from '../analysis/overview';
import { buildOverviewFlow, LOCAL_NET_KEY } from '../analysis/overviewFlow';
import { createEmptyProject, DEFAULT_HEALTH_CHECK } from '../model/defaults';
import type { ExitRef, Policy, PolicyMember, Route, Subscription } from '../model/types';

const direct = { kind: 'builtin', name: 'DIRECT' } as const;
const proxy = { kind: 'builtin', name: 'PROXY' } as const;
const group = (policyId: string) => ({ kind: 'policy', policyId } as const);
const chain = (chainId: string) => ({ kind: 'chain', chainId } as const);
const node = (nodeName: string, subscriptionId = 'airport') =>
  ({ kind: 'node', node: { kind: 'sub', subscriptionId, nodeName } } as const);
const filter: PolicyMember = {
  kind: 'filter', filter: { subscriptionIds: ['airport'], keywordGroups: [['HK']], excludeKeywords: [] },
};
const policy = (id: string, members: PolicyMember[], type: Policy['type'] = 'select'): Policy =>
  ({ id, name: id, type, members, healthCheck: DEFAULT_HEALTH_CHECK });
const route = (id: string, target: ExitRef): Route =>
  ({ id, name: id, matches: [], enabled: true, target });
const subscription = (id: string, kind: Subscription['kind'], names: string[]): Subscription => ({
  id, name: id, kind, urlSecretRef: id, updateIntervalHours: 24, shadowrocketMode: 'app',
  cache: { fetchedAt: '', nodes: names.map(name => ({ name, type: 'ss' })) },
});

function project() {
  const p = createEmptyProject();
  p.subscriptions = [
    subscription('airport', 'airport', ['HK 01', 'HK 02', 'US 01']),
    subscription('vps', 'landing', ['Relay', 'Direct']),
  ];
  p.chains = [{ id: 'c', name: 'Relay', via: group('front'), landing: node('Relay', 'vps').node }];
  const members = [group('hub'), proxy, group('Auto'), filter, node('HK 01')];
  p.policies = [
    policy('front', [filter], 'fallback'),
    policy('hub', [chain('c'), node('Direct', 'vps')], 'fallback'),
    policy('Auto', [node('HK 01'), node('HK 02')], 'url-test'),
    policy('Service', members),
    policy('Media', [members[0], ...members.slice(1).reverse()]),
    policy('Different', [proxy, group('hub'), ...members.slice(2)]),
    policy('Final', members),
    policy('Local', [direct, group('hub')]),
  ];
  p.routes = [
    route('Single', node('US 01')),
    ...['Service', 'Media', 'Different', 'Local', 'hub'].map(id => route(id, group(id))),
  ];
  p.final = group('Final');
  return p;
}

describe('default topology flow', () => {
  it('stacks only matching defaults, leaves a dedicated FINAL visible, and keeps node chips last', () => {
    const p = project();
    const classic = buildOverview(p);
    const ov = buildOverview(p, { defaultFlow: true });
    expect(classic.exits[0].card.kind).toBe('node');
    expect(classic.exits[1].card).toMatchObject({ policyIds: ['Service', 'Media', 'Different', 'Final'] });
    expect(ov.exits.filter(e => e.card.kind === 'stack')).toHaveLength(1);
    expect(ov.exits[0].card).toMatchObject({ policyIds: ['Service', 'Media'] });
    expect(ov.exits[0].routes.map(r => r.targetPolicyId)).toEqual(['Service', 'Media']);
    expect(ov.exits.find(e => e.card.key === 'policy:Final')?.routes[0].isFinal).toBe(true);
    expect(ov.exits.at(-1)?.routes[0].routeId).toBe('Single');
    expect(buildOverview(p, { defaultFlow: true, disableStacking: true }).exits.some(e => e.card.kind === 'stack')).toBe(false);
  });

  it('places referenced exits in the middle and routes automatic members to chains and actual landing rows', () => {
    const p = project();
    const ov = buildOverview(p, { defaultFlow: true });
    const { columns, links } = buildOverviewFlow(p, ov);
    expect(['sub:airport', LOCAL_NET_KEY, 'policy:front', 'sub:vps', 'policy:hub', 'stack:Service']
      .map(k => columns.get(k))).toEqual([0, 0, 1, 2, 3, 4]);
    expect(ov.exits.find(e => e.card.key === 'policy:hub')?.routes[0].routeId).toBe('hub');
    expect(links.filter(l => l.from === 'policy:hub')).toEqual([
      { from: 'policy:hub', to: 'chain:c', kind: 'default' },
      { from: 'policy:hub', to: 'sub:vps', kind: 'fallback', landingNodeName: 'Direct' },
    ]);
    expect(links).toContainEqual({ from: 'chain:c', to: 'policy:front', kind: 'default' });
    expect(links).toContainEqual({ from: 'policy:Local', to: LOCAL_NET_KEY, kind: 'direct' });
    expect(links.filter(l => l.to === 'sub:airport' && l.kind !== 'optional')).toEqual(expect.arrayContaining([
      { from: 'policy:front', to: 'sub:airport', kind: 'default' },
      { from: 'node:sub:airport:US 01', to: 'sub:airport', kind: 'node' },
    ]));
  });

  it('keeps directly routed airport filters beside the subscriptions, including multi-airport groups and stacks', () => {
    const p = project();
    p.subscriptions.push(subscription('other', 'airport', ['HK 03']));
    const airports: PolicyMember = {
      kind: 'filter', filter: { subscriptionIds: ['airport', 'other'], keywordGroups: [['HK']], excludeKeywords: [] },
    };
    const landing: PolicyMember = {
      kind: 'filter', filter: { ...airports.filter, subscriptionIds: ['vps'] },
    };
    p.policies.push(
      policy('Streaming', [airports], 'fallback'),
      policy('Telegram', [airports], 'load-balance'),
      policy('Video', [airports], 'fallback'),
      policy('Mixed', [chain('c'), airports], 'fallback'),
      policy('Landing', [landing], 'fallback'),
    );
    p.routes.push(...['Streaming', 'Telegram', 'Video', 'Mixed', 'Landing'].map(id => route(id, group(id))));
    const ov = buildOverview(p, { defaultFlow: true });
    const flow = buildOverviewFlow(p, ov);
    for (const key of ['stack:Streaming', 'policy:Telegram']) {
      expect(flow.columns.get(key)).toBe(1);
      expect(flow.links.filter(l => l.from === key).map(l => l.to)).toEqual(['sub:airport', 'sub:other']);
      expect(ov.exits.find(e => e.card.key === key)?.routes.length).toBeGreaterThan(0);
    }
    expect(flow.columns.get('policy:Mixed')).toBe(4);
    expect(flow.columns.get('policy:Landing')).toBe(4);
  });

  it('hides unused PROXY and REJECT on the canvas while keeping referenced or explicitly placeable targets', () => {
    const p = createEmptyProject();
    p.final = direct;
    const keys = (hideUnusedBuiltins = true) => buildOverview(p, { defaultFlow: true, hideUnusedBuiltins })
      .exits.map(e => e.card.key);
    expect(keys()).toEqual(['builtin:DIRECT']);
    expect(keys(false)).toEqual(['builtin:DIRECT', 'builtin:PROXY', 'builtin:REJECT']);
    p.routes = [route('Ads', { kind: 'builtin', name: 'REJECT' })];
    expect(keys()).toContain('builtin:REJECT');
    expect(keys()).not.toContain('builtin:PROXY');
    p.policies = [policy('Manual', [direct, proxy])];
    expect(keys()).toContain('builtin:PROXY');
    p.policies = [];
    p.final = proxy;
    expect(keys()).toContain('builtin:PROXY');
    p.final = direct;
    p.chains = [{ id: 'via', name: 'via', via: proxy, landing: node('Relay', 'vps').node }];
    expect(keys()).toContain('builtin:PROXY');
  });

  it('keeps rejected routes as chips unless explicitly expanded, with no wire from the network', () => {
    const p = createEmptyProject();
    const reject = { kind: 'builtin', name: 'REJECT' } as const;
    p.policies = [policy('Manual', [direct, reject])];
    p.final = group('Manual');
    const links = () => buildOverviewFlow(p, buildOverview(p, { defaultFlow: true, hideUnusedBuiltins: true })).links;
    expect(links()).toContainEqual({ from: 'policy:Manual', to: 'builtin:REJECT', kind: 'optional' });
    expect(links().some(l => l.kind === 'reject')).toBe(false);
    p.routes = [route('Ads', reject), { ...route('Trackers', reject), exceptionOf: 'Ads' }];
    p.final = reject;
    expect(links().filter(l => l.kind === 'reject')).toEqual([]);
    const { columns, links: expanded } = buildOverviewFlow(p, buildOverview(p, { defaultFlow: true }), ['Ads']);
    expect(expanded.filter(l => l.kind === 'reject')).toEqual([
      { from: 'builtin:REJECT', to: 'route:Ads', kind: 'reject' },
    ]);
    expect(columns.has('route:Trackers')).toBe(false);
    expect(columns.get('route:Ads')).toBeLessThan(columns.get('builtin:REJECT')!);
    expect(links().filter(l => l.to === LOCAL_NET_KEY).every(l => l.kind === 'direct')).toBe(true);
    expect(links()).toContainEqual({ from: 'policy:Manual', to: LOCAL_NET_KEY, kind: 'direct' });
  });

  it('expands only the selected chips, independently per board, with stable linkage to chains and groups', () => {
    const p = project();
    p.policies.push(policy('AI', [chain('c')]));
    p.routes.push(route('ai-service', group('AI')),route('chain-service',chain('c')));
    const ov = buildOverview(p, { defaultFlow:true });
    const base = buildOverviewFlow(p, ov);
    expect(ov.exits.find(e => e.card.key === 'policy:AI')?.routes[0].routeId).toBe('ai-service');
    expect(base.columns.get('policy:AI')).toBe(3);
    expect([...base.columns.keys()].some(k => k.startsWith('route:'))).toBe(false);
    const main = setRouteExpanded(p, null, 'ai-service', true);
    const other = setRouteExpanded(addBoard(main, { id: 'view', name: 'view' }), 'view', 'chain-service', true);
    const mainFlow = buildOverviewFlow(other, ov, other.layout?.overview?.expandedRoutes);
    const boardFlow = buildOverviewFlow(other, ov, findBoard(other,'view')?.expandedRoutes);
    expect(mainFlow.links).toContainEqual({ from:'route:ai-service', to:'policy:AI', kind:'default' });
    expect(boardFlow.links).toContainEqual({ from:'route:chain-service', to:'chain:c', kind:'default' });
    expect(boardFlow.columns.has('route:ai-service')).toBe(false);
    const collapsed = setRouteExpanded(other, null, 'ai-service', false);
    expect(collapsed.routes).toBe(p.routes);
    expect(collapsed.layout?.overview?.expandedRoutes).toBeUndefined();
    expect(findBoard(collapsed,'view')?.expandedRoutes).toEqual(['chain-service']);
  });

  it('retains all fallback paths and distinguishes the first from the remaining members', () => {
    const p = project();
    p.policies.push(policy('Airport', [group('front'), group('Auto'), chain('c')], 'fallback'));
    p.final = group('Airport');
    const flow = buildOverviewFlow(p, buildOverview(p, { defaultFlow: true }));
    expect(flow.links.filter(l => l.from === 'policy:Airport')).toEqual([
      { from: 'policy:Airport', to: 'policy:front', kind: 'default' },
      { from: 'policy:Airport', to: 'policy:Auto', kind: 'fallback' },
      { from: 'policy:Airport', to: 'chain:c', kind: 'fallback' },
    ]);
  });

  it('collapses overlapping node choices and follows an optional automatic group only when active', () => {
    const p = project();
    const flow = () => buildOverviewFlow(p, buildOverview(p, { defaultFlow: true }));
    const { links, options } = flow();
    expect(options.get('stack:Service')).toBe('PROXY · Auto · 2 个节点');
    expect(links.filter(l => l.from === 'stack:Service' && l.kind !== 'optional')).toEqual([
      { from: 'stack:Service', to: 'policy:hub', kind: 'default' },
    ]);
    expect(links.filter(l => l.from === 'policy:Auto')).toEqual([
      { from: 'policy:Auto', to: 'sub:airport', kind: 'optional' },
    ]);
    expect(links.filter(l => l.to === 'sub:airport' && l.kind !== 'optional')).toHaveLength(2);
    p.policies.push(policy('Group', [group('Auto'), chain('c')], 'load-balance'));
    p.routes.push(route('Added', group('Group')));
    const active = flow();
    expect(active.links.filter(l => l.from === 'policy:Group').map(l => l.to)).toEqual(['policy:Auto', 'chain:c']);
    expect(active.links.filter(l => l.from === 'policy:Auto')).toEqual([
      { from: 'policy:Auto', to: 'sub:airport', kind: 'default' },
    ]);
    expect(active.links).toContainEqual({ from: 'stack:Service', to: 'policy:Auto', kind: 'optional' });
  });
});
