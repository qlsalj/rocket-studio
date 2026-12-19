import type { CompileTarget } from '../model/types';

export type FetchPublicText = (url: string, maxBytes: number) => Promise<string>;
export interface PublicRuleSet {
  name: string;
  repo: string;
  url: string;
  updatedAt: string | null;
  preview: string[];
  matchedRule?: string;
}
export interface SearchResult {
  results: PublicRuleSet[];
  warnings: string[];
}

const sources = [
  { repo: 'blackmatrix7/ios_rule_script', ref: 'master', files: /^rule\/(Shadowrocket|Surge|Clash)\/[^/]+\/[^/]+\.(list|yaml)$/i },
  { repo: 'ACL4SSR/ACL4SSR', ref: 'master', files: /^Clash\/(?:Providers\/)?Ruleset\/[^/]+\.(list|yaml)$/i },
  { repo: 'Loyalsoldier/surge-rules', ref: 'release', files: /^[^/]+\.txt$/i },
];
type Source = typeof sources[number];
const api = 'https://api.github.com/repos/';
const raw = 'https://raw.githubusercontent.com/';

export function previewRules(text: string | undefined, limit = 6, contains?: string) {
  const lines: string[] = [];
  if (!text) return lines;
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim().replace(/^-\s+/, '').replace(/^['"]|['"]$/g, '');
    if (!value || /^(?:#|;|\/\/|payload:|---)/i.test(value)) continue;
    if (!/^(?:[a-z][a-z\d-]*,|[+.\w-]+\.[\w-]+(?:\/\d+)?$|[a-f\d:]+\/\d+$)/i.test(value)) continue;
    if (contains && !normalize(value.split(',')[1] ?? value).includes(contains)) continue;
    lines.push(value.slice(0, 180));
    if (lines.length >= limit) break;
  }
  return lines;
}

// Cache public filenames only. Neither the query nor project data is sent to GitHub.
const indexes = new WeakMap<FetchPublicText, Map<string, { expires: number; paths: Promise<string[]> }>>();
function getIndex(source: Source, fetchText: FetchPublicText): Promise<string[]> {
  const cache = indexes.get(fetchText) ?? new Map<string, { expires: number; paths: Promise<string[]> }>();
  indexes.set(fetchText, cache);
  const hit = cache.get(source.repo);
  if (hit && hit.expires > Date.now()) return hit.paths;
  const paths = fetchText(api + source.repo + '/git/trees/' + source.ref + '?recursive=1', 10 * 1024 * 1024)
    .then(text => {
      const data = JSON.parse(text);
      if (!Array.isArray(data.tree) || data.truncated) throw new Error('索引不完整');
      const result: string[] = [];
      for (const item of data.tree) {
        if (item?.type !== 'blob' || typeof item.path !== 'string' || !source.files.test(item.path)) continue;
        if (item.path.split('/').some((part: string) => !part || part === '.' || part === '..' || /[\\?#%\x00-\x1f]/.test(part))) continue;
        result.push(item.path);
      }
      return result;
    }).catch(err => { cache.delete(source.repo); throw err; });
  cache.set(source.repo, { expires: Date.now() + 600_000, paths });
  return paths;
}

const normalize = (s: string) => s.toLowerCase().replace(/[\s_-]/g, '');

// A single insertion, deletion, substitution or adjacent transposition.
function closeName(key: string, q: string) {
  if (q.length < 4 || Math.abs(key.length - q.length) > 1) return false;
  let i = 0;
  while (i < key.length && key[i] === q[i]) i++;
  const tail = key.slice(i + 1);
  return tail === q.slice(i + 1) || tail === q.slice(i) || key.slice(i) === q.slice(i + 1) ||
    (key[i] === q[i + 1] && key[i + 1] === q[i] && key.slice(i + 2) === q.slice(i + 2));
}

// Bound the fallback to a small set of multi-service lists, never crawl the entire repository.
const aggregateNames = ['ai', 'google', 'gemini', 'openai', 'global', 'proxy', 'microsoft', 'apple'];

export async function searchPublicRulesets(query: string, target: CompileTarget, fetchText: FetchPublicText): Promise<SearchResult> {
  const q = normalize(query.trim().replace(/\.(list|txt|yaml)$/i, ''));
  if (!q || q.length > 100) return { results: [], warnings: ['请输入简短的规则集名称'] };
  const warnings = new Set<string>();
  const all = await Promise.all(sources.map(async source => {
    const files = await getIndex(source, fetchText).catch(() => {
      warnings.add(source.repo + ' 暂时无法读取索引，请检查网络或 GitHub 请求限额。');
      return [];
    });
    return files.flatMap(path => {
      const yaml = path.endsWith('.yaml');
      if (target === 'shadowrocket' && yaml) return [];
      const name = path.split('/').pop()!.replace(/\.[^.]+$/, '');
      const key = normalize(name);
      const aggregateRank = aggregateNames.indexOf(key);
      const byContent = !key.includes(q) && !closeName(key, q);
      if (byContent && (q.length < 3 || aggregateRank === -1)) return [];
      const preferred = target === 'mihomo' ? yaml : path.startsWith('rule/Shadowrocket/');
      const score = (byContent ? 40 + 5 * aggregateRank : key === q ? 0 : key.startsWith(q) ? 10 : key.includes(q) ? 20 : 30) +
        (preferred ? 0 : path.includes('Surge/') ? 2 : 3);
      return [{ source, path, name, score, byContent }];
    });
  }));
  const seen = new Set<string>();
  const byContentOnly = all.every(files => files.every(f => f.byContent));
  const candidates = all.flat().filter(f => f.byContent === byContentOnly).sort((a, b) => a.score - b.score || a.path.length - b.path.length)
    .filter(({ source, name }) => {
      const id = source.repo + '/' + normalize(name);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0, byContentOnly ? 8 : 5);

  const rows = await Promise.all(candidates.map(async ({ source: { repo, ref }, path, name, byContent }): Promise<PublicRuleSet | null> => {
    const url = raw + repo + '/' + ref + '/' + path.split('/').map(encodeURIComponent).join('/');
    const metadata = api + repo + '/commits?sha=' + ref + '&path=' + encodeURIComponent(path) + '&per_page=1';
    const body = await fetchText(url, 4 * 1024 * 1024).catch(() => null);
    if (!body) {
      warnings.add(repo + ' 的部分文件暂时无法读取。');
      return null;
    }
    const matchedRule = byContent ? previewRules(body, 1, q)[0] : undefined;
    if (byContent && !matchedRule) return null;
    const preview = previewRules(body);
    if (!preview.length) return null;
    const updatedAt = await fetchText(metadata, 512 * 1024).then(text => {
      const date = JSON.parse(text)?.[0]?.commit?.committer?.date;
      if (typeof date !== 'string' || !Number.isFinite(Date.parse(date))) throw new Error();
      return new Date(date).toISOString();
    }).catch(() => {
      warnings.add(repo + ' 部分文件的更新时间不可用。');
      return null;
    });
    return { name, repo, url, updatedAt, preview, ...(matchedRule ? { matchedRule } : {}) };
  }));
  return { results: rows.filter((r): r is PublicRuleSet => r !== null), warnings: [...warnings] };
}
