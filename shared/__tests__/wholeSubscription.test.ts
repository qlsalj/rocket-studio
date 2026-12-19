import { describe, expect, it } from 'vitest';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importConfig } from '../import';
import { createEmptyProject } from '../model/defaults';
import { addPolicy, addSubscription, setFinalExit } from '../model/ops';
import type { PolicyMember, Project } from '../model/types';
import { convertWholeSubscription, wholeSubscriptionMatches } from '../model/wholeSubscription';
import { parseShadowrocketConf } from '../parser';
import { compileShadowrocketRegex } from '../shadowrocket-spec';
import { refreshedCache } from '../subscription/cache';

const url = 'https://airport.invalid/sub';
const secrets = { airport: url, other: 'https://other.invalid/sub' };
function namedGroups(conf: string) {
  expect(conf).not.toMatch(/policy-path\s*=|https:\/\/(?:airport|other)\.invalid/i);
  return parseShadowrocketConf(conf).proxyGroups;
}
const explicit = (nodeName: string, subscriptionId = 's') => ({
  kind: 'node' as const, node: { kind: 'sub' as const, subscriptionId, nodeName },
});
const filter = (subscriptionId: string) => ({
  kind: 'filter' as const, filter: { subscriptionIds: [subscriptionId], keywordGroups: [], excludeKeywords: [] },
});
const prefix: PolicyMember[] = [{ kind: 'policy', policyId: 'hinet' }, { kind: 'builtin', name: 'PROXY' }];
function example(count = 3) {
  const names = Array.from({ length: count }, (_, i) => '香港 ' + (i + 1));
  let p = addSubscription(createEmptyProject(), {
    id: 's', name: 'airport', kind: 'airport', urlSecretRef: 'airport',
    cache: refreshedCache(['剩余流量：9 GB', ...names, '到期时间：2029-05-01'].map(name => ({ name, type: 'ss' }))),
  });
  p = addPolicy(p, { id: 'hinet', name: 'hinet', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
  p = addPolicy(p, { id: 'g', name: 'Google', type: 'select', members: [...prefix, ...names.map(n => explicit(n))] });
  return { p, names };
}

describe('whole subscription policies', () => {
  it('imports a provider after fixed choices and retains a restricted provider on another line', () => {
    const result = importConfig(`[Proxy Group]
hinet = select,DIRECT
Auto = url-test,policy-path=${url},policy-regex-filter=^HK-[0-9]+$
Fallback = fallback,policy-path=${url}
Google = select,hinet,PROXY,Auto,Fallback,policy-path=${url}
[Rule]
FINAL,Google`);
    const [hinet, auto, fallback, google] = result.project.policies;
    const [sub] = result.project.subscriptions;
    expect(result.project.subscriptions).toHaveLength(1);
    expect(google.members).toEqual([
      { kind: 'policy', policyId: hinet.id }, { kind: 'builtin', name: 'PROXY' },
      { kind: 'policy', policyId: auto.id }, { kind: 'policy', policyId: fallback.id }, filter(sub.id),
    ]);
    expect(fallback.members).toEqual([filter(sub.id)]);
    const compiled = compileShadowrocket(result.project, result.secrets);
    expect(compiled.auxiliaryGroupCount).toBe(1);
    const [, restricted, full, service, pool] = namedGroups(compiled.conf);
    expect(compiled.automaticSubscriptions).toEqual([]);
    expect(compiled.checklist).toContainEqual({ kind: 'add-subscription', subscriptionName: sub.name });
    const regex = compileShadowrocketRegex(restricted.policyRegexFilter!);
    expect(['HK-01', 'hk-01', 'HK-02x', 'JP-01'].filter(n => regex.test(n))).toEqual(['HK-01']);
    expect(service.members).toEqual(['hinet', 'PROXY', 'Auto', 'Fallback', pool.name]);
    expect(service.extraParams.use).toBeUndefined();
    expect(service.policyRegexFilter).toBeUndefined();
    expect(pool.type).toBe(service.type);
    for (const group of [restricted, full, pool]) {
      expect(group.members).toEqual([sub.name]);
      expect(group.extraParams.use).toBe('true');
    }
    for (const group of [full, pool]) {
      const pattern = compileShadowrocketRegex(group.policyRegexFilter!);
      expect(['HK-01', 'hk-01', 'HK-02x', 'JP-01'].every(n => pattern.test(n))).toBe(true);
    }
  });

  it('compacts the 62-node snapshot, keeps the default, and restores a filter without the cache', () => {
    const { p, names } = example(62);
    const snapshot = structuredClone(p);
    const result = compileShadowrocket(p, secrets);
    expect(result.unmergedAuxiliaryGroupCount).toBe(62);
    expect(result.auxiliaryGroupCount).toBe(1);
    expect(result.auxiliaryGroups).toMatchObject([{ subscriptionName: 'airport', usedBy: ['Google'] }]);
    expect(result.warnings.filter(w => w.severity === 'error')).toEqual([]);
    const groups = namedGroups(result.conf);
    expect(groups).toHaveLength(3);
    const [, parent, helper] = groups;
    expect(parent.members).toEqual(['hinet', 'PROXY', helper.name]);
    expect(parent.extraParams.use).toBeUndefined();
    expect(helper).toMatchObject({ type: 'select', members: ['airport'], extraParams: { use: 'true' } });
    const re = compileShadowrocketRegex(helper.policyRegexFilter!);
    expect(p.subscriptions[0].cache!.nodes.map(n => n.name).filter(name => re.test(name))).toEqual(names);
    const restored = importConfig(result.conf);
    expect(restored.project.policies[1].members).toEqual([...prefix, filter('s')]);
    expect(restored.secrets).toEqual({});
    const again = compileShadowrocket(restored.project, restored.secrets);
    expect(again.auxiliaryGroupCount).toBe(1);
    expect(namedGroups(again.conf).map(g => [g.type, g.members, g.extraParams.use]))
      .toEqual(groups.map(g => [g.type, g.members, g.extraParams.use]));
    expect(p).toEqual(snapshot);
    expect(convertWholeSubscription(p, 'g', 's').policies[1].members).toEqual([...prefix, filter('s')]);
  });

  it.each(['select', 'fallback', 'url-test'] as const)('inlines all 62 nodes in standalone %s without an auxiliary', type => {
    const { p, names } = example(62);
    p.policies[1].type = type;
    p.policies[1].members = names.map(n => explicit(n));
    const result = compileShadowrocket(p, {});
    expect(result.warnings.filter(w => w.severity === 'error')).toEqual([]);
    expect(result.unmergedAuxiliaryGroupCount).toBe(62);
    expect(result.auxiliaryGroupCount).toBe(0);
    const groups = namedGroups(result.conf);
    expect(groups).toHaveLength(2);
    expect(groups[1]).toMatchObject({ type, members: ['airport'], extraParams: { use: 'true' } });
    const re = compileShadowrocketRegex(groups[1].policyRegexFilter!);
    expect(p.subscriptions[0].cache!.nodes.map(n => n.name).filter(name => re.test(name))).toEqual(names);
  });

  it('counts each pre-existing helper once even when shared by two lines and the final exit', () => {
    const { p, names } = example();
    const two = addPolicy(p, { name: '备用', type: 'fallback', members: names.map(n => explicit(n)) });
    const result = compileShadowrocket(setFinalExit(two, explicit(names[0])), secrets);
    expect(result.unmergedAuxiliaryGroupCount).toBe(3);
    expect(result.auxiliaryGroupCount).toBe(2);
    const [, mixed, standalone, pool, exact] = namedGroups(result.conf);
    expect(mixed.members).toEqual(['hinet', 'PROXY', pool.name]);
    expect(standalone).toMatchObject({ type: 'fallback', members: ['airport'], extraParams: { use: 'true' } });
    expect(result.auxiliaryGroups.find(g => g.name === exact.name)?.usedBy).toEqual(['其他（FINAL）']);
    expect(parseShadowrocketConf(result.conf).rules.at(-1)?.policy).toBe(exact.name);
    for (const group of [standalone, pool, exact]) {
      expect(group.members).toEqual(['airport']);
      expect(group.extraParams.use).toBe('true');
      const re = compileShadowrocketRegex(group.policyRegexFilter!);
      expect(names.filter(name => re.test(name))).toEqual(group === exact ? [names[0]] : names);
    }
  });

  it('refuses partial, duplicate, reordered, interleaved, mixed-provider and unreliable snapshots', () => {
    const cases: ((p: Project) => void)[] = [
      p => { p.policies[1].members.pop(); },
      p => { p.policies[1].members.unshift(explicit('香港 1')); },
      p => { p.policies[1].members[3] = explicit('香港 1'); },
      p => { p.policies[1].members[2] = explicit('香港 2'); p.policies[1].members[3] = explicit('香港 1'); },
      p => { p.policies[1].members.splice(3, 0, { kind: 'builtin', name: 'DIRECT' }); },
      p => { p.policies[1].members[3] = explicit('香港 2', 'other'); },
      p => { p.policies[1].members.unshift(filter('s')); },
      p => { p.subscriptions[0].cache!.nodes[2].name = '香港 1'; p.policies[1].members[3] = explicit('香港 1'); },
      p => { p.subscriptions[0].kind = 'landing'; },
      p => { p.subscriptions[0].shadowrocketMode = 'app'; },
      p => { p.subscriptions[0].cache!.error = 'expired'; },
      p => { p.subscriptions[0].cache!.lastSuccessAt = null; },
      p => { p.subscriptions[0].cache = undefined; },
    ];
    for (const modify of cases) {
      const { p } = example();
      modify(p);
      expect(wholeSubscriptionMatches(p, p.policies[1])).toEqual([]);
      expect(convertWholeSubscription(p, 'g', 's')).toBe(p);
    }
  });

  it('keeps a partial selection on another source isolated by its own exact match', () => {
    const { p } = example();
    const mixed = addSubscription(p, { id: 'other', name: 'other', kind: 'airport', urlSecretRef: 'other',
      cache: refreshedCache([{ name: '香港 1', type: 'ss' }, { name: '香港 2', type: 'ss' }]) });
    mixed.policies[1].members.unshift(explicit('香港 1', 'other'));
    const result = compileShadowrocket(mixed, secrets);
    const [, line, helper, pool] = namedGroups(result.conf);
    expect(line.members).toEqual([helper.name, 'hinet', 'PROXY', pool.name]);
    expect(line.extraParams.use).toBeUndefined();
    expect(helper).toMatchObject({ members: ['other'], type: 'select', extraParams: { use: 'true' } });
    expect(pool).toMatchObject({ members: ['airport'], type: 'select', extraParams: { use: 'true' } });
    const re = compileShadowrocketRegex(helper.policyRegexFilter!);
    expect(['香港 1', '香港 2'].filter(n => re.test(n))).toEqual(['香港 1']);
    expect(result.unmergedAuxiliaryGroupCount).toBe(4);
    expect(result.auxiliaryGroupCount).toBe(2);
  });
});
