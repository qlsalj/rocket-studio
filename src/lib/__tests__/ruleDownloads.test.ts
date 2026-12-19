import { describe, expect, it, vi } from 'vitest';
import { buildTesterContext, missingForTest } from '@shared/analysis/tester';
import { testRuleMatch } from '@shared/matcher';
import { createEmptyProject } from '@shared/model/defaults';
import { createSandboxBoard, commitOnBoard } from '@shared/model/layerDraft';
import { addRoute } from '@shared/model/ops';
import { createRuleDownloader, readProjectCache } from '../ruleDownloads';

const url = 'https://example.org/Google.list';
const cached = { text: 'DOMAIN-SUFFIX,google.com', sha256: 'hash', fetchedAt: '2026-01-01', changed: false };
const entry = { id: 'rs', name: 'Google', shadowrocketUrl: url };

describe('rule set downloads', () => {
  it('restores validated files from main and drafts once per URL without fetching MRS or losing other hits', async () => {
    const p = createEmptyProject('offline');
    p.settings.ruleSets = [{ ...entry, mihomo: { url: url + '.mrs', format: 'mrs', behavior: 'domain' } }];
    const draft = commitOnBoard(createSandboxBoard(p, { id: 'board', name: 'draft' }), 'board', d => ({
      ...d, settings: { ...d.settings, ruleSets: [entry, { ...entry, id: 'two', shadowrocketUrl: url + '.other' }] },
    }));
    const read = vi.fn(async (key: string) => {
      if (key !== url) throw Error('cache miss');
      return cached;
    });
    expect(await readProjectCache(draft, read)).toEqual({ [url]: cached });
    expect(read.mock.calls.flat().sort()).toEqual([url, url + '.other']);
  });

  it('shares a transient retry and does not retry forbidden downloads', async () => {
    const fetch = vi.fn().mockRejectedValueOnce({ code: 'NETWORK_ERROR', message: 'error sending request' })
      .mockResolvedValueOnce(cached).mockRejectedValue({ code: 'HTTP_ERROR', message: 'HTTP 403' });
    const get = createRuleDownloader(fetch);
    expect(await Promise.all([get(url), get(url)])).toEqual([cached, cached]);
    await expect(get(url, true)).rejects.toMatchObject({ message: 'HTTP 403' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('offers missing files only before the first match and re-evaluates a restored cache', () => {
    const p = createEmptyProject('test');
    p.settings.ruleSets = [entry, { ...entry, id: 'later', name: 'Later', shadowrocketUrl: url + '.later' }];
    const project = addRoute(p, { id: 'r', name: 'Search', enabled: true, target: { kind: 'builtin', name: 'DIRECT' },
      matches: [{ kind: 'ruleset', ruleSetId: 'rs' }, { kind: 'ruleset', ruleSetId: 'later' }] });
    function unresolved(cache: Record<string, typeof cached>) {
      const ctx = buildTesterContext(project, {}, 'shadowrocket', cache);
      const match = testRuleMatch(ctx.parsedConfig, 'www.google.com', ctx.lineCache, {});
      return missingForTest(ctx.ruleMetas, match.uncertainRules);
    }
    expect(unresolved({}).map(f => f.name)).toEqual(['Google', 'Later']);
    expect(unresolved({ [url]: cached })).toEqual([]);
  });
});
