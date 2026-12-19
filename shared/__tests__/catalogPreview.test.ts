import { describe, expect, it, vi } from 'vitest';
import { GITHUB_RULESET_CATALOG } from '../github-catalog';
import { catalogToRuleSetEntry, findCatalogById } from '../compile/rulesets';
import { TOOLS, type ToolContext, type ToolHost } from '../mcp/tools';
import { createEmptyProject } from '../model/defaults';

const search = TOOLS.find(t => t.name === 'search_rulesets')!;
const steam = findCatalogById('bm7-steam')!;

function setup() {
  const ctx: ToolContext = { project: createEmptyProject(), cache: {}, target: 'shadowrocket' };
  const host: ToolHost = {
    ensureRuleSets: vi.fn(),
    fetchPublicText: vi.fn(),
    addSubscription: vi.fn(),
    refreshSubscription: vi.fn(),
  };
  const query = async (query: string, online = false) => {
    const out = await search.run(online ? { query, online } : { query }, ctx, host);
    expect(out.next).toBeUndefined();
    return out.result as {
      library: { id: string; preview: string[]; previewSource?: string }[];
      inProject: { url: string; preview: string[] }[];
    };
  };
  return { ctx, host, query };
}

describe('catalog search previews', () => {
  it('finds the new services and Chinese names without any requests', async () => {
    const { host, query } = setup();
    for (const [term, id] of [
      ['Steam', 'steam'], ['Bahamut', 'bahamut'], ['动画疯', 'bahamut'], ['動畫瘋', 'bahamut'],
      ['Nintendo', 'nintendo'], ['Epic', 'epic'], ['PSN', 'playstation'], ['Twitch', 'twitch'], ['Niconico', 'niconico'],
    ]) {
      const result = (await query(term)).library[0];
      expect(result).toMatchObject({ id: 'bm7-' + id, previewSource: 'sample' });
      expect(result.preview).toHaveLength(3);
    }
    for (const item of GITHUB_RULESET_CATALOG) {
      expect(item.preview?.shadowrocket).toHaveLength(3);
      expect(item.preview?.mihomo).toHaveLength(3);
      expect(catalogToRuleSetEntry(item)).not.toHaveProperty('preview');
    }
    expect(host.ensureRuleSets).not.toHaveBeenCalled();
    expect(host.fetchPublicText).not.toHaveBeenCalled();
  });

  it('uses only the current format for previews and prefers actual cached rules', async () => {
    const { ctx, query } = setup();
    ctx.project.settings.ruleSets = [catalogToRuleSetEntry(steam)];
    ctx.cache[steam.url] = { text: '# title\nDOMAIN,one.example\nDOMAIN-SUFFIX,two.example' };
    const hit = await query('Steam');
    expect(hit.library[0]).toMatchObject({ previewSource: 'cache', preview: ['DOMAIN,one.example', 'DOMAIN-SUFFIX,two.example'] });
    expect(hit.inProject[0].preview).toEqual(hit.library[0].preview);
    expect((await query('bm7-global')).library[0].preview[0]).toBe('DOMAIN-KEYWORD,amazon');
    ctx.target = 'mihomo';
    expect((await query('bm7-global')).library[0].preview[0]).toBe('DOMAIN,1password.drift.click');
    expect((await query('Steam')).library[0].previewSource).toBe('sample');
    ctx.cache[steam.mihomo!.url] = { text: 'payload:\n  - DOMAIN,only.yaml.example\n' };
    const yaml = await query('Steam');
    expect(yaml.library[0]).toMatchObject({ previewSource: 'cache', preview: ['DOMAIN,only.yaml.example'] });
    expect(yaml.inProject[0].url).toBe(steam.mihomo!.url);
  });

  it('uses a matching public online result without disclosing custom URLs or confusing ids', async () => {
    const { ctx, query, host } = setup();
    ctx.project.settings.ruleSets = [{ id: steam.id, name: 'Steam', shadowrocketUrl: 'https://private.example/CANARY?token=CANARY' }];
    ctx.cache[steam.id] = { text: 'RULE-SET,https://private.example/CANARY/file.list\nDOMAIN,custom.example' };
    const local = await query('Steam');
    expect(local.library[0].previewSource).toBe('sample');
    expect(local.inProject[0].preview).toEqual(['DOMAIN,custom.example']);
    expect(JSON.stringify(local)).not.toContain('CANARY');
    const calls: string[] = [];
    host.fetchPublicText = async url => {
      calls.push(url);
      if (url.includes('/git/trees/')) return JSON.stringify({ tree: url.includes('/blackmatrix7/')
        ? [{ type: 'blob', path: 'rule/Shadowrocket/Steam/Steam.list' }] : [] });
      return url === steam.url ? 'DOMAIN,from-public.example' : '[]';
    };
    expect((await query('Steam', true)).library[0]).toMatchObject({
      previewSource: 'online', preview: ['DOMAIN,from-public.example'],
    });
    expect(calls.join(' ')).not.toContain('private.example');
    expect(calls.join(' ')).not.toContain('CANARY');
  });
});
