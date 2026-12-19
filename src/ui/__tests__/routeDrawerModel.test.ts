import { trafficPath } from '../trafficPath';
import { describe, expect, it } from 'vitest';
import { applyDefaultLine, defaultGroups } from '../lineModel';
import { createEmptyProject } from '@shared/model/defaults';
import { addChain, addPolicy, addRoute, addSubscription } from '@shared/model/ops';
import type { ExitRef, RuleSetEntry } from '@shared/model/types';
import { appendDrawerRule, drawerPreviewHost, drawerRuleDescription, saveDrawerRoute, type DrawerRules } from '../routeDrawerModel';

const direct: ExitRef = { kind: 'builtin', name: 'DIRECT' };
const blank: DrawerRules = { matches: [], additions: [] };
const entry: RuleSetEntry = { id: 'gem', name: 'Google Gemini', shadowrocketUrl: 'https://example.org/Gemini.list' };

describe('route drawer', () => {
  it('recognizes domains and IPs, rejects malformed batches and prevents repeated chips', () => {
    const state = appendDrawerRule(blank, [], 'Example.org, 1.2.3.4, ::1', 'shadowrocket');
    expect(state.matches).toMatchObject([
      { type: 'DOMAIN-SUFFIX', value: 'example.org' }, { type: 'IP-CIDR', value: '1.2.3.4/32' },
      { type: 'IP-CIDR6', value: '::1/128' },
    ]);
    expect(() => appendDrawerRule(state, [], 'example.org', 'shadowrocket')).toThrow('已添加');
    expect(() => appendDrawerRule(state, [], 'test.local, broken', 'shadowrocket')).toThrow('请输入');
    expect(blank.matches).toHaveLength(0);
  });

  it('only registers retained rule sets, reuses project IDs and keeps target-specific URLs', () => {
    const project = createEmptyProject('drawer');
    project.settings.ruleSets = [entry];
    const first = appendDrawerRule(blank, [entry], entry.shadowrocketUrl!, 'shadowrocket');
    expect(first.matches).toEqual([{ kind: 'ruleset', ruleSetId: 'gem' }]);
    const second = appendDrawerRule(first, [entry], 'https://example.org/more.list', 'shadowrocket');
    expect(project.settings.ruleSets).toEqual([entry]);
    const kept = saveDrawerRoute(project, null, 'Test', second, direct);
    expect(kept.settings.ruleSets).toHaveLength(2);
    expect(kept.routes[0].matches).toEqual(second.matches);
    expect(saveDrawerRoute(project, null, 'Test', { ...second, matches: first.matches }, direct).settings.ruleSets).toEqual([entry]);
    expect(() => appendDrawerRule(blank, [], 'https://example.org/test.yaml', 'shadowrocket')).toThrow('Shadowrocket');
    expect(appendDrawerRule(blank, [], 'https://example.org/test.yaml', 'mihomo').additions[0].mihomo?.format).toBe('yaml');
  });

  it('only previews an example from the edited route', () => {
    const match = { kind: 'ruleset', ruleSetId: 'gem' } as const;
    const cache = { gem: { text: '# Header\nDOMAIN,gemini.google.com\nDOMAIN-SUFFIX,ai.google.dev\n' } };
    const info = drawerRuleDescription(match, [entry], 'shadowrocket', cache);
    expect(info).toEqual({ text: 'Google Gemini 规则集 · 2 条', example: 'gemini.google.com' });
    expect(drawerRuleDescription(match, [entry], 'shadowrocket', {}).text).toContain('未下载');
    expect(drawerPreviewHost([undefined, info.example])).toBe('gemini.google.com');
    expect(drawerPreviewHost(['https://name:pass@example.org/path?key=a'])).toBeUndefined();
  });

  it('retains route options and service wrappers when editing without changing the selected line', () => {
    let p = addPolicy(createEmptyProject('drawer'), { id: 'group', name: 'Google', type: 'select', members: [direct] });
    const target: ExitRef = { kind: 'policy', policyId: 'group' };
    const rules = appendDrawerRule(blank, [], 'google.com', 'shadowrocket');
    p = addRoute(p, { id: 'route', name: 'old', enabled: false, note: 'note', matches: rules.matches, target });
    expect(saveDrawerRoute(p, 'route', 'new', rules, target).routes[0]).toMatchObject({ name: 'new', enabled: false, note: 'note', target });
    expect(saveDrawerRoute(p, 'route', 'new', rules, direct).routes[0].target).toEqual(direct);
    expect(saveDrawerRoute(p, 'absent', 'new', rules, direct)).toBe(p);
  });

  it('keeps default followers separate from fixed references without an existing Final group', () => {
    const p = createEmptyProject('drawer');
    p.final = direct;
    const rules = appendDrawerRule(blank, [], 'example.org', 'shadowrocket');
    const one = saveDrawerRoute(p, null, 'follow', rules, direct, true);
    const two = saveDrawerRoute(one, null, 'follow 2', rules, direct, true);
    const three = saveDrawerRoute(two, null, 'fixed', rules, direct);
    expect(three.policies).toHaveLength(1);
    const next = applyDefaultLine(three, { kind: 'builtin', name: 'PROXY' });
    expect(defaultGroups(next).has(three.policies[0].id)).toBe(true);
    expect(next.routes[0].target).toEqual(next.routes[1].target);
    expect(next.routes[2].target).toEqual(direct);
  });

  it('shows the preferred fallback chain in traffic order without repeating the landing provider', () => {
    let project = addSubscription(createEmptyProject('drawer'), { id: 'vps', name: 'hinet-edge.example.org', kind: 'landing', urlSecretRef: 'key' });
    project = addPolicy(project, { id: 'front', name: '香港前置', type: 'url-test', members: [direct] });
    project = addChain(project, { id: 'exit', name: '🇹🇼 HiNet 香港中转 出口',
      landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'HiNet 香港中转' }, via: { kind: 'policy', policyId: 'front' } });
    project = addPolicy(project, { id: 'main', name: 'hinet', type: 'fallback', members: [{ kind: 'chain', chainId: 'exit' }, direct] });
    expect(trafficPath(project, { kind: 'policy', policyId: 'main' })).toMatchObject([
      { label: '香港前置', role: '入口' },
      { label: 'HiNet 香港中转', role: '落地', choice: '故障转移 · 首选 HiNet 香港中转' },
    ]);
  });
});
