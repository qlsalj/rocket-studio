import { ruleSetDownloadUrl } from '@shared/analysis/tester';
import { CN_ACL4SSR_URL } from '@shared/compile/presets';
import type { Project } from '@shared/model/types';
import { rulesetFetch, rulesetReadCache, toTauriCommandError, type RulesetFetchResult } from './tauri';

export async function readProjectCache(p: Project, read = rulesetReadCache) {
  const drafts = (p.layout?.overview?.boards ?? []).flatMap(b => b.draft ? [b.draft] : []);
  const rules = [...p.settings.ruleSets, ...drafts.flatMap(d => d.ruleSets)];
  const urls = new Set<string>();
  for (const rs of rules) {
    for (const target of ['shadowrocket', 'mihomo'] as const) {
      const url = ruleSetDownloadUrl(rs, target);
      if (url) urls.add(url);
    }
  }
  if ([...p.routes, ...drafts.flatMap(d => d.routes)].some(r =>
    r.matches.some(m => m.kind === 'preset' && m.preset === 'cn'))) urls.add(CN_ACL4SSR_URL);

  const entries: Record<string, RulesetFetchResult> = {};
  const queue = urls.values();
  await Promise.all(Array.from({ length: Math.min(4, urls.size) }, async () => {
    for (const url of queue) {
      const hit = await read(url).catch(() => null);
      if (hit) entries[url] = hit;
    }
  }));
  return entries;
}

// Both MCP and the UI use this queue and the native proxy settings and 20s per-attempt timeout.
export function createRuleDownloader(fetch = rulesetFetch) {
  const pending = new Map<string, Promise<RulesetFetchResult>>();
  const waiting: Array<() => void> = [];
  let running = 0;
  async function run(url: string, force: boolean) {
    if (running >= 4) await new Promise<void>(resolve => waiting.push(resolve));
    else running++;
    try {
      try {
        return await fetch({ url, force });
      } catch (err) {
        const { code, message } = toTauriCommandError(err);
        if (code !== 'NETWORK_ERROR' && code !== 'TIMEOUT' &&
          !(code === 'HTTP_ERROR' && /HTTP (?:408|502|503|504)\b/.test(message))) throw err;
        await new Promise(resolve => setTimeout(resolve, 350));
        return await fetch({ url, force });
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  }
  return (url: string, force = false) => {
    const key = url.trim();
    const existing = pending.get(key);
    if (existing) return existing;
    const task = run(key, force).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };
}
