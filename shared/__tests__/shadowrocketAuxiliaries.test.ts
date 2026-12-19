import { describe, expect, it } from 'vitest';
import { compileShadowrocket } from '../compile/shadowrocket';
import { createEmptyProject } from '../model/defaults';
import { addPolicy, addRoute, addSubscription, setFinalExit } from '../model/ops';
import { parseShadowrocketConf } from '../parser';
import { importConfig } from '../import';
import { compileShadowrocketRegex } from '../shadowrocket-spec';

const secrets = { a: 'https://a.invalid/path?token=hidden', b: 'https://b.invalid/path?token=hidden' };
function namedGroups(conf: string) {
  expect(conf).not.toMatch(/policy-path\s*=|https:\/\/[ab]\.invalid|token=hidden/i);
  const groups = parseShadowrocketConf(conf).proxyGroups;
  for (const group of groups) {
    expect(group.policyPath).toBeUndefined();
    if (group.policyRegexFilter) expect(group.extraParams.use).toBe('true');
  }
  return groups;
}

const hk = { kind: 'filter' as const, filter: {
  subscriptionIds: ['a', 'b'], keywordGroups: [['香港', 'HK']], excludeKeywords: [],
} };

function setup() {
  let p = createEmptyProject();
  for (const id of ['a', 'b']) p = addSubscription(p, {
    id, name: id === 'a' ? 'Snail 蜗牛' : 'Sky', kind: 'airport', urlSecretRef: id,
  });
  return p;
}

describe('Shadowrocket auxiliary groups', () => {
  it('shares identical automatic pools across policies without crossing subscriptions', () => {
    let p = addPolicy(setup(), { name: '智能香港', type: 'url-test', members: [hk] });
    p = addPolicy(p, { name: '备用香港', type: 'url-test', members: [hk] });
    const result = compileShadowrocket(p, secrets);
    const [a, b, one, two] = namedGroups(result.conf);
    expect(a.members).toEqual([one.name, two.name]);
    expect(b.members).toEqual(a.members);
    expect([one.members, two.members]).toEqual([['Snail 蜗牛'], ['Sky']]);
    expect([one.extraParams.use, two.extraParams.use]).toEqual(['true', 'true']);
    expect(result.automaticSubscriptions).toEqual([]);
    expect(result.auxiliaryGroupCount).toBe(2);
    expect(result.auxiliaryGroups.map(g => g.name)).toEqual(a.members);
    expect(result.auxiliaryGroups[0]).toMatchObject({
      kind: 'pool', subscriptionName: 'Snail 蜗牛', purpose: '香港节点池', usedBy: ['智能香港', '备用香港'],
    });
    expect(JSON.stringify(result.auxiliaryGroups)).not.toContain('hidden');
  });

  it('keeps different exclusions, health checks, manual selections and balancers independent', () => {
    let p = addPolicy(setup(), { name: 'A', type: 'fallback', members: [hk] });
    p = addPolicy(p, { name: 'B', type: 'fallback', members: [hk], healthCheck: {
      ...p.policies[0].healthCheck, intervalSec: 815,
    } });
    p = addPolicy(p, { name: 'C', type: 'fallback', members: [
      { kind: 'filter', filter: { ...hk.filter, excludeKeywords: ['家宽'] } },
    ] });
    for (const type of ['select', 'load-balance'] as const) {
      for (const i of [1, 2]) p = addPolicy(p, { name: type + i, type, members: [hk] });
    }
    const result = compileShadowrocket(p, secrets);
    expect(result.auxiliaryGroupCount).toBe(p.policies.length * 2);
    expect(result.auxiliaryGroups.every(g => g.usedBy.length === 1)).toBe(true);
    const groups = namedGroups(result.conf);
    for (const group of groups.slice(0, p.policies.length)) {
      const helpers = group.members.map(name => groups.find(g => g.name === name)!);
      expect(helpers.map(h => h.members)).toEqual([['Snail 蜗牛'], ['Sky']]);
      expect(helpers.map(h => h.type)).toEqual([group.type, group.type]);
      for (const h of helpers) {
        expect(h.interval).toBe(group.interval);
        expect(compileShadowrocketRegex(h.policyRegexFilter!).test('HK 家宽')).toBe(group.name !== 'C');
      }
    }
  });

  it('reports all consumers of an exact match and keeps same-name nodes apart', () => {
    const node = (subscriptionId: string) => ({ kind: 'node' as const,
      node: { kind: 'sub' as const, subscriptionId, nodeName: 'HK 01' } });
    let p = addPolicy(setup(), { name: 'AI', type: 'select', members: [node('a'), node('b')] });
    p = addRoute(p, { name: 'Chat', enabled: true, target: node('a'),
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'chat.example' }] });
    p = setFinalExit(p, node('a'));
    const { auxiliaryGroups, conf } = compileShadowrocket(p, secrets);
    const [parent, one, two] = namedGroups(conf);
    expect(parent.members).toEqual([one.name, two.name]);
    expect([one.members, two.members]).toEqual([['Snail 蜗牛'], ['Sky']]);
    for (const helper of [one, two]) {
      const re = compileShadowrocketRegex(helper.policyRegexFilter!);
      expect(['HK 01', 'hk 01', 'HK 010', 'HK 02'].filter(n => re.test(n))).toEqual(['HK 01']);
    }
    expect(parseShadowrocketConf(conf).rules.map(r => r.policy)).toEqual([one.name, one.name]);
    expect(auxiliaryGroups).toHaveLength(2);
    expect(auxiliaryGroups[0]).toMatchObject({ kind: 'node', purpose: '指定节点「HK 01」',
      usedBy: ['AI', 'Chat（分流）', '其他（FINAL）'] });
    expect(auxiliaryGroups[1].usedBy).toEqual(['AI']);
  });
});

describe('Shadowrocket named subscription filtering', () => {
  const home = { useHomeSubscriptions: true };
  const regions = ['香港', '日本', '新加坡', '美国', '台湾', 'Netflix'];
  const counts = [[2, 3], [1, 2], [2, 2], [1, 2], [1, 1], [1, 1]];

  function airports() {
    const p = setup();
    p.subscriptions[1].name = 'FlashNet 闪电';
    p.subscriptions.forEach((s, j) => {
      s.cache = {
        fetchedAt: '2026-01-01',
        nodes: regions.flatMap((region, i) => [
          ...Array.from({ length: counts[i][j] }, (_, k) => ({ name: region + j + k, type: 'ss' })),
          { name: region + j + ' 3x', type: 'ss' },
        ]),
      };
    });
    return p;
  }

  it('compares ordered candidates from both exported configs and round-trips the named sources', () => {
    let p = addSubscription(airports(), {
      id: 'landing', name: 'VPS', kind: 'landing', urlSecretRef: 'landing',
      cache: { fetchedAt: '2026-01-01', nodes: [{ name: '香港 VPS', type: 'ss' }] },
    });
    regions.forEach((region, i) => {
      p = addPolicy(p, {
        name: region, type: [0, 1, 3].includes(i) ? 'url-test' : 'fallback',
        members: [{ kind: 'filter', filter: {
          subscriptionIds: ['b', 'a'], keywordGroups: [[region]], excludeKeywords: ['3x'],
        } }],
      });
    });
    const original = compileShadowrocket(p, secrets);
    const merged = compileShadowrocket(p, secrets, home);
    expect(original.auxiliaryGroupCount).toBe(12);
    expect(merged.unmergedAuxiliaryGroupCount).toBe(12);
    expect(merged.auxiliaryGroupCount).toBe(0);
    expect(merged.conf).not.toContain('hidden');
    expect(merged.automaticSubscriptions).toEqual([]);
    for (const result of [original, merged]) {
      expect(result.automaticSubscriptions).toEqual([]);
      const checklist = result.checklist.flatMap(item => item.kind === 'add-subscription' ? [item.subscriptionName] : []);
      expect(checklist).toEqual(['Snail 蜗牛', 'FlashNet 闪电']);
    }
    expect(merged.homePools.map(g => g.candidateCount)).toEqual([5, 3, 4, 3, 2, 2]);
    expect(merged.warnings.filter(w => w.severity === 'error')).toEqual([]);
    const before = namedGroups(original.conf);
    const after = namedGroups(merged.conf);
    expect(after).toHaveLength(6);
    const candidates = (name: string, pattern: string) => {
      const sub = p.subscriptions.find(s => s.name === name)!;
      const re = compileShadowrocketRegex(pattern);
      return sub.cache!.nodes.filter(n => re.test(n.name)).map(n => [sub.id, n.name]);
    };
    after.forEach((g, i) => {
      expect(g.members).toEqual(['FlashNet 闪电', 'Snail 蜗牛']);
      expect(g.extraParams.use).toBe('true');
      expect(g.policyPath).toBeUndefined();
      for (const key of ['type', 'interval', 'timeout', 'url', 'tolerance'] as const) {
        expect(g[key]).toEqual(before[i][key]);
      }
      const helpers = before[i].members.map(name => before.find(h => h.name === name)!);
      expect(helpers.map(h => h.members)).toEqual([['FlashNet 闪电'], ['Snail 蜗牛']]);
      const previous = helpers.flatMap(h => candidates(h.members[0], h.policyRegexFilter!));
      const expected = [1, 0].flatMap(j => Array.from({ length: counts[i][j] }, (_, k) =>
        [p.subscriptions[j].id, regions[i] + j + k]));
      expect(previous).toEqual(expected);
      expect(g.members.flatMap(name => candidates(name, g.policyRegexFilter!))).toEqual(expected);
      for (const pool of [...helpers, g]) {
        expect(compileShadowrocketRegex(pool.policyRegexFilter!).test('香港 VPS')).toBe(false);
      }
    });
    expect(p.subscriptions[0].shadowrocketMode).toBe('policy-path');
    // Reimport changes the subscription mode to App, not the user's merge preference.
    const unmerged = importConfig(original.conf);
    expect(unmerged.secrets).toEqual({});
    const separate = compileShadowrocket(unmerged.project, unmerged.secrets);
    expect(separate.auxiliaryGroupCount).toBe(12);
    expect(namedGroups(separate.conf).map(g => [g.type, g.extraParams.use, g.members]))
      .toEqual(before.map(g => [g.type, g.extraParams.use, g.members]));
    const restored = importConfig(merged.conf);
    expect(restored.secrets).toEqual({});
    const splitAgain = compileShadowrocket(restored.project, restored.secrets, { useHomeSubscriptions: false });
    expect(splitAgain.auxiliaryGroupCount).toBe(12);
    expect(namedGroups(splitAgain.conf).map(g => [g.type, g.extraParams.use, g.members]))
      .toEqual(before.map(g => [g.type, g.extraParams.use, g.members]));
    for (const options of [undefined, home]) {
      const again = compileShadowrocket(restored.project, restored.secrets, options);
      expect(namedGroups(again.conf).map(g => [g.type, g.extraParams.use, g.members]))
        .toEqual(after.map(g => [g.type, g.extraParams.use, g.members]));
    }
  });

  it('avoids broadening a single-source line when it shares one of the merged subscriptions', () => {
    let p = addPolicy(airports(), { name: '智能香港', type: 'url-test', members: [hk] });
    p = addPolicy(p, { name: '自选香港', type: 'fallback', members: [
      { kind: 'filter', filter: { ...hk.filter, subscriptionIds: ['b'] } },
    ] });
    const { conf } = compileShadowrocket(p, secrets, home);
    const [, single] = namedGroups(conf);
    expect(single.extraParams.use).toBe('true');
    expect(single.members).toEqual(['FlashNet 闪电']);
  });

  it('keeps independent named pools when snapshots are missing or candidates collide', () => {
    for (const modify of [
      (p: ReturnType<typeof setup>) => { p.subscriptions[0].cache = undefined; },
      (p: ReturnType<typeof setup>) => { p.subscriptions[1].cache!.error = 'expired'; },
      (p: ReturnType<typeof setup>) => { p.subscriptions[1].cache!.nodes[0].name = '香港00'; },
    ]) {
      const p = addPolicy(airports(), { name: '智能香港', type: 'fallback', members: [hk] });
      modify(p);
      const result = compileShadowrocket(p, secrets, home);
      expect(result.homePools).toHaveLength(0);
      expect(result.auxiliaryGroupCount).toBe(2);
      const [parent, first, second] = namedGroups(result.conf);
      expect(parent.extraParams.use).toBeUndefined();
      expect(parent.members).toEqual([first.name, second.name]);
      expect([first.members, second.members]).toEqual([['Snail 蜗牛'], ['FlashNet 闪电']]);
      expect(result.warnings.filter(w => w.severity === 'error')).toEqual([]);
    }
  });

  it.each(['snail 蜗牛', 'A,use=true', 'DIRECT', 'https://bad.invalid/path', ''])(
    'fails closed for unusable source name %j, with or without pooling', name => {
      const p = addPolicy(airports(), { name: '智能香港', type: 'fallback', members: [hk] });
      p.subscriptions[1].name = name;
      for (const options of [{}, home]) {
        const result = compileShadowrocket(p, secrets, options);
        expect(result.warnings.some(w => w.severity === 'error')).toBe(true);
        expect(result.homePools).toHaveLength(0);
        expect(result.conf).not.toContain('https://bad.invalid/path');
        for (const group of namedGroups(result.conf)) {
          if (group.extraParams.use === 'true') expect(group.members).toEqual(['Snail 蜗牛']);
        }
      }
    });

  it('never falls back to a global match for an invalid standalone subscription', () => {
    const p = addPolicy(airports(), { name: '机场专线', type: 'url-test', members: [
      { ...hk, filter: { ...hk.filter, subscriptionIds: ['a'] } },
    ] });
    p.subscriptions[0].name = 'bad,use=true';
    const result = compileShadowrocket(p, secrets);
    expect(result.warnings.some(w => w.severity === 'error' && w.code === 'SR_INVALID_HOME_NAME')).toBe(true);
    expect(result.conf).not.toContain('bad,use=true');
    const [group] = namedGroups(result.conf);
    expect(group.members).toEqual([]);
    const pattern = compileShadowrocketRegex(group.policyRegexFilter!);
    expect(pattern.test('香港 01')).toBe(false);
  });

  it('does not reinterpret ordinary members, manual selections or balancing pools as subscriptions', () => {
    let p = addPolicy(airports(), { name: '自动', type: 'fallback', members: [hk, { kind: 'builtin', name: 'DIRECT' }] });
    p = addPolicy(p, { name: '手动', type: 'select', members: [hk] });
    p = addPolicy(p, { name: '轮询', type: 'load-balance', members: [hk] });
    const result = compileShadowrocket(p, secrets, home);
    expect(result.homePools).toHaveLength(0);
    expect(result.auxiliaryGroups).toHaveLength(6);
    const groups = namedGroups(result.conf);
    for (const [i, parent] of groups.slice(0, 3).entries()) {
      expect(parent.extraParams.use).toBeUndefined();
      const helpers = groups.slice(3 + i * 2, 5 + i * 2);
      expect(parent.members).toEqual([...helpers.map(h => h.name), ...(i === 0 ? ['DIRECT'] : [])]);
      expect(helpers.map(h => h.members)).toEqual([['Snail 蜗牛'], ['FlashNet 闪电']]);
    }
  });
});

describe('ordered Shadowrocket filter positions', () => {
  const fixed = [{ kind: 'builtin', name: 'DIRECT' }, { kind: 'builtin', name: 'REJECT' }] as const;
  const pool = { ...hk, filter: { ...hk.filter, subscriptionIds: ['a'] } };

  it.each(['select', 'fallback'] as const)('keeps the first and middle pools in place for %s', type => {
    let p = addPolicy(setup(), { name: '首位', type, members: [pool, ...fixed] });
    p = addPolicy(p, { name: '中间', type, members: [fixed[0], pool, fixed[1]] });
    p = addPolicy(p, { name: '末尾', type, members: [...fixed, pool] });
    const result = compileShadowrocket(p, secrets);
    const [first, middle, last, helper, second, third] = namedGroups(result.conf);
    expect(result.warnings.filter(w => w.severity === 'error')).toEqual([]);
    expect(first.members).toEqual([helper.name, 'DIRECT', 'REJECT']);
    expect(middle.members).toEqual(['DIRECT', (second ?? helper).name, 'REJECT']);
    expect(first.policyPath).toBeUndefined();
    expect(middle.policyPath).toBeUndefined();
    expect(last.members).toEqual(['DIRECT', 'REJECT', (third ?? helper).name]);
    expect(result.unmergedAuxiliaryGroupCount).toBe(3);
    for (const parent of [first, middle, last]) expect(parent.extraParams.use).toBeUndefined();
    // Each manual pool has independent selection state. Identical failover
    // pools may still share a single helper with the same health settings.
    expect(result.auxiliaryGroupCount).toBe(type === 'select' ? 3 : 1);
    for (const group of [helper, second, third].filter(Boolean)) {
      expect(group.type).toBe(type);
      expect(group.members).toEqual(['Snail 蜗牛']);
      expect(group.extraParams.use).toBe('true');
      const re = compileShadowrocketRegex(group.policyRegexFilter!);
      expect(['香港 01', 'HK 02', 'JP 01'].filter(n => re.test(n))).toEqual(['香港 01', 'HK 02']);
    }
    expect(importConfig(result.conf).project.policies.map(g => g.members)).toEqual(p.policies.map(g => g.members));
  });

  it('keeps distinct filters on the same source in their original slots', () => {
    const jp = { ...pool, filter: { ...pool.filter, keywordGroups: [['日本', 'JP']] } };
    const p = addPolicy(setup(), { name: '有序候选', type: 'fallback', members: [jp, fixed[0], pool] });
    const result = compileShadowrocket(p, {}, { useHomeSubscriptions: true });
    const [parent, first, last] = namedGroups(result.conf);
    expect(result.auxiliaryGroupCount).toBe(2);
    expect(parent.members).toEqual([first.name, 'DIRECT', last.name]);
    expect([first, last].map(g => g.members)).toEqual([['Snail 蜗牛'], ['Snail 蜗牛']]);
    expect([first, last].map(g => {
      const re = compileShadowrocketRegex(g.policyRegexFilter!);
      return ['JP 01', 'HK 02', '香港 03', '日本 04'].filter(name => re.test(name));
    })).toEqual([['JP 01', '日本 04'], ['HK 02', '香港 03']]);
  });

  it('keeps the sole matching provider first instead of adding a preceding empty candidate', () => {
    const p = addPolicy(setup(), { name: '香港', type: 'select', members: [hk, fixed[0]] });
    p.subscriptions[0].cache = { fetchedAt: '2026-01-01', nodes: [{ name: 'JP 01', type: 'ss' }] };
    p.subscriptions[1].cache = { fetchedAt: '2026-01-01', nodes: [{ name: 'HK 02', type: 'ss' }] };
    const result = compileShadowrocket(p, secrets);
    const [parent, helper] = namedGroups(result.conf);
    expect(result.auxiliaryGroupCount).toBe(1);
    expect(parent.members).toEqual([helper.name, 'DIRECT']);
    expect(helper.members).toEqual(['Sky']);
    expect(helper.extraParams.use).toBe('true');
  });
});

describe('name-only Shadowrocket imports', () => {
  const names = Array.from({ length: 62 }, (_, n) => '香港 [' + (n + 1) + ']');
  function original() {
    const groups = Array.from({ length: 25 }, (_, n) =>
      '线路 ' + n + ' = select,' + [n ? '线路 0' : 'PROXY', ...names.slice(n), 'DIRECT', ...names.slice(0, n)].join(','));
    return ['[Proxy Group]', ...groups, '[Rule]', 'DOMAIN,example.org,' + names[2], 'FINAL,' + names[4]].join('\n');
  }

  it('keeps every ordered member and rule without inventing URLs or 62 exact filters', () => {
    const input = original();
    const expected = parseShadowrocketConf(input);
    const imported = importConfig(input);
    expect(imported.project.subscriptions[0].cache!.nodes).toHaveLength(62);
    const result = compileShadowrocket(imported.project, imported.secrets);
    const restored = importConfig(result.conf);
    for (const output of [result, compileShadowrocket(restored.project, restored.secrets)]) {
      expect(output.auxiliaryGroupCount).toBe(0);
      expect(output.unmergedAuxiliaryGroupCount).toBe(0);
      expect(output.conf).not.toMatch(/policy-path=|policy-regex-filter=|use=true/);
      expect(output.warnings.filter(w => w.severity === 'error')).toEqual([]);
      const parsed = parseShadowrocketConf(output.conf);
      expect(parsed.proxyGroups.map(g => g.members)).toEqual(expected.proxyGroups.map(g => g.members));
      expect(parsed.rules.map(r => r.policy)).toEqual(expected.rules.map(r => r.policy));
    }
  });

  it('does not use bare names once linked or refreshed', () => {
    const { project } = importConfig('[Proxy Group]\n测试 = select,HK 01,DIRECT\n[Rule]\nFINAL,测试');
    const sub = project.subscriptions[0];
    const linked = compileShadowrocket(project, { [sub.urlSecretRef]: secrets.a });
    const [parent, helper] = namedGroups(linked.conf);
    expect(parent.members).toEqual([helper.name, 'DIRECT']);
    expect(helper.members).toEqual([sub.name]);
    expect(helper.extraParams.use).toBe('true');
    sub.cache!.lastSuccessAt = '2026-01-01';
    const refreshed = compileShadowrocket(project, {});
    expect(refreshed.auxiliaryGroupCount).toBe(1);
    expect(namedGroups(refreshed.conf)[1]).toMatchObject({ members: [sub.name], extraParams: { use: 'true' } });
  });

  it('does not interpret an unsafe placeholder member as a group option', () => {
    const { project } = importConfig('[Proxy Group]\n测试 = select,HK 01,DIRECT\n[Rule]\nFINAL,测试');
    const member = project.policies[0].members[0];
    if (member.kind !== 'node' || member.node.kind !== 'sub') throw new Error('missing test node');
    member.node.nodeName = project.subscriptions[0].cache!.nodes[0].name = 'HK 01,use=true';
    const blocked = compileShadowrocket(project, {});
    expect(blocked.warnings.some(w => w.severity === 'error' && w.code === 'SR_INVALID_HOME_NAME')).toBe(true);
    expect(blocked.auxiliaryGroupCount).toBe(0);
    expect(namedGroups(blocked.conf)[0].members).toEqual(['DIRECT']);
    expect(blocked.conf).not.toContain('use=true');
    expect(blocked.conf).not.toContain('HK 01,use=true');
    project.subscriptions[0].name = '实际订阅';
    const { conf } = compileShadowrocket(project, {});
    const [parent, helper] = namedGroups(conf);
    expect(parent.members).toEqual([helper.name, 'DIRECT']);
    expect(parent.extraParams.use).toBeUndefined();
    expect(helper.extraParams.use).toBe('true');
    expect(helper.members).toEqual([project.subscriptions[0].name]);
    expect(helper.policyRegexFilter).not.toContain(',');
    const pattern = compileShadowrocketRegex(helper.policyRegexFilter!);
    expect(['HK 01', 'HK 01,use=true', 'HK 01,use=false'].filter(name => pattern.test(name))).toEqual(['HK 01,use=true']);
  });

  it('refuses ambiguous home-screen nodes and isolates group-name collisions', () => {
    const { project } = importConfig('[Proxy Group]\n测试 = select,HK 01,DIRECT\n[Rule]\nFINAL,测试');
    const collision = addSubscription(project, {
      name: '其他机场', kind: 'airport', shadowrocketMode: 'app', urlSecretRef: 'another',
      cache: { fetchedAt: '2026-01-01', nodes: [{ name: 'hk 01', type: 'ss' }] },
    });
    expect(compileShadowrocket(collision, {}).warnings.some(w => w.severity === 'error')).toBe(true);
    const renamed = addPolicy(project, { name: 'hk 01', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    const blocked = compileShadowrocket(renamed, {});
    expect(blocked.warnings.some(w => w.severity === 'error' && w.code === 'SR_INVALID_HOME_NAME')).toBe(true);
    expect(namedGroups(blocked.conf)[0].members).toEqual(['DIRECT']);
    renamed.subscriptions[0].name = '实际订阅';
    const out = compileShadowrocket(renamed, {});
    expect(out.auxiliaryGroupCount).toBe(1);
    const [parent, , helper] = namedGroups(out.conf);
    expect(parent.members).toEqual([out.auxiliaryGroups[0].name, 'DIRECT']);
    expect(helper).toMatchObject({ members: ['实际订阅'], extraParams: { use: 'true' } });
    expect(compileShadowrocketRegex(helper.policyRegexFilter!).test('HK 01')).toBe(true);
  });
});
