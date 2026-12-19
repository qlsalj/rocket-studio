import { describe, expect, it } from 'vitest';
import { sidebarLines } from '../lineSidebar';
import { createEmptyProject, DEFAULT_HEALTH_CHECK } from '@shared/model/defaults';
import type { ExitRef, Policy, PolicyMember, Route } from '@shared/model/types';
import {
  applyDefaultLine, defaultGroups, defaultLineCount, getDefaultLine, lineInfo, lineRows,
} from '../lineModel';

const group = (policyId: string) => ({ kind: 'policy', policyId } as const);
const chain = (chainId: string) => ({ kind: 'chain', chainId } as const);
const direct = { kind: 'builtin', name: 'DIRECT' } as const;
const proxy = { kind: 'builtin', name: 'PROXY' } as const;
const policy = (id: string, members: PolicyMember[], type: Policy['type'] = 'select'): Policy =>
  ({ id, name: id, type, members, healthCheck: DEFAULT_HEALTH_CHECK });
const route = (id: string, target: ExitRef): Route =>
  ({ id, name: id, matches: [{ kind: 'rule', type: 'DOMAIN', value: id + '.example.org' }], enabled: true, target });

function sample() {
  const p = createEmptyProject();
  const services = Array.from({ length: 17 }, (_, i) => 'service-' + i);
  p.subscriptions.push({
    id: 'vps', name: 'Landing', kind: 'landing', shadowrocketMode: 'app', updateIntervalHours: 24, urlSecretRef: 'ref',
    cache: { fetchedAt: '', nodes: [{ name: 'HK', type: 'ss' }, { name: 'US', type: 'ss' }] },
  });
  p.chains = [
    { id: 'hk', name: 'HiNet 香港中转 出口', via: group('front'), landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'HK' } },
    { id: 'us', name: '🇺🇸 AT&T 美西 出口', via: direct, landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'US' } },
  ];
  p.policies = [
    policy('front', [direct], 'fallback'),
    policy('hinet', [chain('hk'), chain('us')], 'fallback'),
    policy('AI', [chain('us'), proxy]),
    policy('Apple', [direct, proxy]),
    ...[...services, 'Final'].map(id => policy(id, [group('hinet'), proxy, direct])),
  ];
  p.routes = [
    route('Fixed', group('hinet')), route('AI', group('AI')), route('Apple', group('Apple')),
    ...services.map(id => route(id, group(id))),
  ];
  p.final = group('Final');
  return p;
}

describe('default line and route table', () => {
  it('shows the selected FINAL group itself, counts direct route uses, and edits its preferred member', () => {
    const p = createEmptyProject();
    const pool = group('机场兜底');
    p.policies = [
      policy('机场兜底', [proxy], 'fallback'),
      policy('默认', [pool, direct]),
      policy('单独设置', [pool, direct]),
    ];
    p.final = group('默认');
    p.routes = [route('广告白名单', p.final), route('单独设置', group('单独设置')), route('固定', pool)];
    expect(getDefaultLine(p)).toEqual(p.final);
    expect(lineInfo(p, getDefaultLine(p))).toEqual({ name: '默认', type: '手动选择', steps: ['机场兜底'] });
    expect(sidebarLines(p).primary[0]).toMatchObject({ title: '默认', detail: '手动选择 · 机场兜底', current: true });
    expect(defaultLineCount(p)).toBe(2);
    expect(lineRows(p, p, false).rows.map(row => row.follows)).toEqual([true, false, false]);
    expect(applyDefaultLine(p, pool)).toBe(p);

    const next = applyDefaultLine(p, proxy);
    expect(next.final).toEqual(p.final);
    expect(next.policies[1].members).toEqual([proxy, direct]);
    expect(next.policies[2]).toBe(p.policies[2]);
    expect(defaultLineCount(next)).toBe(2);
    expect(lineRows(next, p, true).rows.map(row => row.changed)).toEqual([true, false, false]);
    expect(lineRows(next, p, true).final.changed).toBe(true);
    expect(applyDefaultLine(p, p.final)).toBe(p);
  });

  it('counts routes rather than unused selectors and preserves their reference to a named default group', () => {
    const p = createEmptyProject();
    p.final = group('出口');
    p.policies = [policy('出口', [proxy]), policy('社交', [p.final]), policy('未用', [p.final])];
    p.routes = [route('白名单', p.final), route('社交 A', group('社交')), route('社交 B', group('社交'))];
    expect(defaultLineCount(p)).toBe(4);
    const next = applyDefaultLine(p, direct);
    expect(next.policies[1]).toBe(p.policies[1]);
    expect(defaultLineCount(next)).toBe(4);
  });

  it('counts FINAL once and distinguishes followers from routes targeting the same pool directly', () => {
    const p = sample();
    expect(getDefaultLine(p)).toEqual(group('hinet'));
    expect(defaultLineCount(p)).toBe(18);
    expect(lineInfo(p, getDefaultLine(p))).toEqual({ name: 'hinet', type: '故障转移', steps: ['香港中转', 'AT&T 美西'] });
    const { rows } = lineRows(p, p, false);
    expect(rows.filter(r => r.merge)).toHaveLength(17);
    expect(rows[0]).toMatchObject({ label: 'hinet → 香港中转', follows: false, merge: false });
    expect(rows[1].label).toBe('AI → AT&T 美西');
    expect(rows[2].category).toBe('直连');
  });

  it('only replaces the first choice, keeping the FINAL wrapper, other choices and front and landing intact', () => {
    const p = sample();
    const next = applyDefaultLine(p, group('AI'));
    expect(next.final).toEqual(p.final);
    expect(next.routes).toBe(p.routes);
    expect(next.chains).toBe(p.chains);
    for (const g of next.policies) {
      if (defaultGroups(p).has(g.id)) expect(g.members).toEqual([group('AI'), proxy, direct]);
      else expect(g).toBe(p.policies.find(item => item.id === g.id));
    }
    expect(applyDefaultLine(p, group('hinet'))).toBe(p);
    expect(applyDefaultLine(p, proxy).policies.at(-1)?.members).toEqual([proxy, direct]);
  });

  it('rejects a cycle through the proposed first member', () => {
    const p = sample();
    p.policies.push(policy('cycle', [group('service-1')], 'fallback'));
    expect(applyDefaultLine(p, group('cycle'))).toBe(p);
  });

  it('computes a draft diff without marking fixed exits as changed or hiding altered service rows', () => {
    const p = sample();
    const next = applyDefaultLine(p, group('AI'));
    const { rows, final } = lineRows(next, p, true);
    expect(final).toMatchObject({ changed: true, previous: 'hinet → 香港中转', label: 'AI → AT&T 美西' });
    expect(rows[0].changed).toBe(false);
    expect(rows.filter(r => r.changed)).toHaveLength(17);
    expect(rows.filter(r => r.merge)).toHaveLength(0);
    const renamed = structuredClone(p);
    renamed.routes.at(-1)!.name = 'New name';
    renamed.routes.push(route('Added', proxy));
    const changed = lineRows(renamed, p, true).rows.filter(r => r.changed);
    expect(changed.map(r => r.added)).toEqual([false, true]);
    expect(changed[0].merge).toBe(false);
  });

  it('changes a plain FINAL without converting direct node references into followers', () => {
    const p = sample();
    p.final = group('hinet');
    p.policies = p.policies.filter(g => g.id !== 'Final');
    expect(defaultLineCount(p)).toBe(18);
    expect(applyDefaultLine(p, chain('us')).final).toEqual(chain('us'));
    expect(applyDefaultLine(p, chain('us')).routes[0].target).toEqual(group('hinet'));
  });
});
