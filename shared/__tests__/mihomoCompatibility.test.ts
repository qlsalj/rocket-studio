import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { TextCache } from '../analysis/tester';
import { compileMihomo } from '../compile/mihomo';
import { TOOLS } from '../mcp/tools';
import { META_HEADER_PREFIX } from '../meta';
import { createEmptyProject } from '../model/defaults';
import type { RuleSetEntry } from '../model/types';

const url = 'https://rules.invalid/Surge/demo.list';
const demo = { id: 'demo', name: 'Demo', shadowrocketUrl: url };
const mixed = 'DOMAIN,first.invalid\nUSER-AGENT,App*\nIP-CIDR,192.0.2.0/24,no-resolve';
const retained = ['DOMAIN,first.invalid', 'IP-CIDR,192.0.2.0/24,no-resolve'];

function withRules(entries: RuleSetEntry[] = [demo]) {
  const project = createEmptyProject();
  project.settings.ruleSets = entries;
  project.routes.push({
    id: 'r', name: 'Synthetic rules', enabled: true, target: { kind: 'builtin', name: 'REJECT' },
    matches: entries.map(({ id }) => ({ kind: 'ruleset', ruleSetId: id, noResolve: true })),
  });
  return project;
}

describe('Mihomo rule provider export', () => {
  it('removes 33 unsupported entries across five synthetic lists without changing the 1,037 main rules', () => {
    const cache: TextCache = {};
    const lists = [32, 29, 738, 182, 372].map((count, index) => {
      const name = 'List' + index;
      const source = 'https://rules.invalid/' + name + '.list';
      const payload = Array.from({ length: count }, (_, n) => `DOMAIN,${n}.${name.toLowerCase()}.invalid`);
      const omitted = [23, 1, 3, 3, 3][index];
      const unsupported = index === 4
        ? ['URL-REGEX,^https://ads.invalid/', 'URL-REGEX,/example/', 'AND,((USER-AGENT,b*),(DOMAIN,avoid.invalid))']
        : Array.from({ length: omitted }, (_, n) => 'USER-AGENT,Demo' + n + '*');
      cache[source] = { text: [payload[0], ...unsupported, ...payload.slice(1)].join('\n') };
      return { entry: { id: name, name, shadowrocketUrl: source }, payload, omitted };
    });
    const project = withRules(lists.map(list => list.entry));
    const domains = Array.from({ length: 1031 }, (_, n) => 'route' + n + '.invalid');
    project.routes[0].matches.unshift(...domains.map(value => ({ kind: 'rule' as const, type: 'DOMAIN' as const, value })));
    const expectedRules = [
      ...domains.map(domain => 'DOMAIN,' + domain + ',REJECT'),
      ...lists.map(({ entry }) => 'RULE-SET,' + entry.name + ',REJECT,no-resolve'),
      'MATCH,DIRECT',
    ];
    const before = structuredClone(project);
    const result = compileMihomo(project, {}, { ruleSetCache: cache });
    const yaml = parse(result.yaml);
    expect(yaml.rules).toHaveLength(1037);
    expect(yaml.rules).toEqual(expectedRules);
    expect(result.ruleSnapshots).toEqual(lists.map(({ entry, payload, omitted }) =>
      ({ name: entry.name, omitted, retained: payload.length })));
    expect(result.ruleSnapshots.reduce((sum, item) => sum + item.omitted, 0)).toBe(33);
    expect(result.warnings.filter(w => w.code === 'RULESET_COMPATIBLE_SNAPSHOT')).toHaveLength(5);
    for (const { entry, payload } of lists) {
      expect(yaml['rule-providers'][entry.name]).toEqual({ type: 'inline', behavior: 'classical', payload });
    }
    expect(project).toEqual(before);
  });

  it.each([
    ['missing', undefined, 'RULESET_FALLBACK_TEXT'],
    ['failed', { text: mixed, error: 'timeout' }, 'RULESET_FALLBACK_TEXT'],
    ['unknown', { text: mixed + '\nFUTURE,opaque' }, 'RULESET_UNSUPPORTED_REMOTE'],
    ['entirely unsupported', { text: 'USER-AGENT,App*' }, 'RULESET_NO_COMPATIBLE_RULES'],
  ] as const)('keeps the original source with a diagnostic for a %s list', (_, cached, code) => {
    const result = compileMihomo(withRules(), {}, { ruleSetCache: { [url]: cached } });
    expect(result.ruleSnapshots).toEqual([]);
    expect(result.warnings.map(w => w.code)).toContain(code);
    expect(parse(result.yaml)['rule-providers'].Demo).toMatchObject({
      type: 'http', url, format: 'text', behavior: 'classical', interval: 86400,
    });
  });

  it('retains remote updates on request while reporting the available snapshot', () => {
    const result = compileMihomo(withRules(), {}, { ruleSetCache: { [url]: { text: mixed } }, keepRemoteRules: true });
    expect(result.ruleSnapshots).toEqual([{ name: demo.name, omitted: 1, retained: 2 }]);
    expect(result.warnings.map(w => w.code)).toContain('RULESET_UNSUPPORTED_REMOTE');
    const provider = parse(result.yaml)['rule-providers'].Demo;
    expect(provider).toMatchObject({ type: 'http', url, interval: 86400 });
    expect(provider).not.toHaveProperty('payload');
  });

  it('inspects explicit classical text only at its own URL, even when it is a Surge list', () => {
    const source = 'https://rules.invalid/custom/Surge/other.list';
    const project = withRules([{ ...demo, mihomo: { url: source, format: 'text', behavior: 'classical' } }]);
    const wrongCache = { [url]: { text: mixed }, [demo.id]: { text: mixed } };
    const missing = compileMihomo(project, {}, { ruleSetCache: wrongCache });
    expect(parse(missing.yaml)['rule-providers'].Demo).toMatchObject({ type: 'http', url: source });
    expect(missing.warnings.map(w => w.code)).toContain('RULESET_FALLBACK_TEXT');
    const result = compileMihomo(project, {}, { ruleSetCache: { ...wrongCache,
      [source]: { text: 'DOMAIN,custom.invalid\nUSER-AGENT,custom*' } } });
    expect(parse(result.yaml)['rule-providers'].Demo).toEqual({
      type: 'inline', behavior: 'classical', payload: ['DOMAIN,custom.invalid'],
    });
  });

  it('never substitutes an explicit YAML provider or a compatible text list', () => {
    const explicit = { url: 'https://rules.invalid/custom.yaml', format: 'yaml', behavior: 'domain' } as const;
    const project = withRules([{ ...demo, mihomo: explicit }, { id: 'b', name: 'Other', shadowrocketUrl: url }]);
    const result = compileMihomo(project, {}, { ruleSetCache: {
      [url]: { text: retained.join('\n') }, [explicit.url]: { text: mixed },
    } });
    expect(result.ruleSnapshots).toEqual([]);
    expect(parse(result.yaml)['rule-providers']).toMatchObject({
      Demo: { type: 'http', ...explicit }, Other: { type: 'http', url, format: 'text' },
    });
  });

  it('uses only the pinned revision, never an unpinned, previous, or id-keyed cache entry', () => {
    const main = 'https://raw.githubusercontent.com/synthetic-fixture/rules/refs/heads/main/Surge/test.list';
    const pinned = main.replace('refs/heads/main', 'version-2');
    const previous = main.replace('refs/heads/main', 'version-1');
    const project = withRules([{ ...demo, shadowrocketUrl: main,
      pin: { ref: 'version-2', pinnedAt: '2026-01-01', originalShadowrocketUrl: previous } }]);
    const stale = { [main]: { text: mixed }, [previous]: { text: mixed }, [demo.id]: { text: mixed } };
    const missing = compileMihomo(project, {}, { ruleSetCache: stale });
    expect(parse(missing.yaml)['rule-providers'].Demo).toMatchObject({ type: 'http', url: pinned });
    expect(missing.warnings.map(w => w.code)).toContain('RULESET_FALLBACK_TEXT');
    const current = compileMihomo(project, {}, { ruleSetCache: { ...stale,
      [pinned]: { text: 'USER-AGENT,x\nDOMAIN,pinned.invalid' } } });
    expect(parse(current.yaml)['rule-providers'].Demo.payload).toEqual(['DOMAIN,pinned.invalid']);
  });

  it('uses ctx.cache for an offline MCP preview and keeps the same rules and diagnostics as local export', async () => {
    const project = withRules();
    const cache = { [url]: { text: mixed } };
    const local = compileMihomo(project, {}, { ruleSetCache: cache });
    const tool = TOOLS.find(t => t.name === 'export_config')!;
    const offline = async (): Promise<never> => { throw new Error('Preview must not fetch anything'); };
    const { result } = await tool.run({ target: 'mihomo' }, { project, target: 'shadowrocket', cache }, {
      ensureRuleSets: offline, addSubscription: offline, refreshSubscription: offline,
    });
    const preview = result as { text: string; warnings: string[] };
    expect(preview.text).not.toContain(META_HEADER_PREFIX);
    expect(parse(preview.text)).toEqual(parse(local.yaml));
    expect(parse(preview.text)['rule-providers'].Demo.payload).toEqual(retained);
    expect(preview.warnings).toEqual(local.warnings.map(w => w.message));
  });
});
