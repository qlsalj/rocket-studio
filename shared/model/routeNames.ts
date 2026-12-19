import { CATEGORY_ROUTE_NAMES, GITHUB_RULESET_CATALOG, RULESET_SOURCE_CATEGORIES } from '../github-catalog';
import { normalizeGitHubUrl } from '../shadowrocket-spec';
import type { RouteMatch, RuleSetEntry } from './types';

const catalogByUrl = new Map(GITHUB_RULESET_CATALOG.flatMap(item =>
  [item.url, item.mihomo?.url].flatMap(url => url ? [[url, item] as const] : [])));

export function sourceCategory(url: string): string | undefined {
  const normalized = normalizeGitHubUrl(url).normalized;
  for (const { source, categories } of RULESET_SOURCE_CATEGORIES) {
    const file = source.exec(normalized)?.[1];
    if (file) return categories.find(c => c.files.some(f => f.toLowerCase() === file.toLowerCase()))?.category;
  }
}

function fileName(url: string): string | undefined {
  try {
    const last = new URL(url).pathname.split('/').pop();
    return last?.replace(/\.(?:list|txt|ya?ml|conf|mrs)$/i, '') || undefined;
  } catch {
    return undefined;
  }
}

/** Recompute for old projects without modifying their rule sets or user-edited route names. */
export function ruleSetNames(entries: RuleSetEntry[]) {
  return new Map(entries.map(entry => {
    const url = normalizeGitHubUrl(entry.pin?.originalShadowrocketUrl || entry.shadowrocketUrl || entry.pin?.originalMihomoUrl || entry.mihomo?.url || '').normalized;
    const catalog = catalogByUrl.get(url);
    return [entry.id, {
      name: catalog?.name || fileName(url) || entry.name,
      storedName: entry.name,
      category: entry.category?.trim() || catalog?.category || sourceCategory(url),
    }] as const;
  }));
}

export function describeRuleSets(matches: RouteMatch[], names: ReturnType<typeof ruleSetNames>, routeName?: string) {
  const entries = matches.flatMap(m => {
    if (m.kind !== 'ruleset') return [];
    const entry = names.get(m.ruleSetId);
    return entry ? [entry] : [];
  });
  if (!entries.length) return null;
  const members = entries.map(e => e.name);
  const category = entries[0].category;
  const common = category && entries.every(e => e.category === category);
  const suggestedName = members.length === 1 ? members[0]
    : common ? (CATEGORY_ROUTE_NAMES.get(category) ?? category)
    : members[0] + ' 等 ' + members.length + ' 个';
  const label = routeName?.trim().toLowerCase();
  const mismatch = members.length >= 2 && label && suggestedName.toLowerCase() !== label &&
    entries.filter(e => [e.name, e.storedName].some(n => n.trim().toLowerCase() === label)).length === 1;
  return { members, suggestedName, mismatch: Boolean(mismatch) };
}

/** A display name only. Never use this suffix heuristic for rule matching. */
export function domainRouteName(match: RouteMatch): string | null {
  if (match.kind !== 'rule' || !['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-WILDCARD'].includes(match.type)) return null;
  const host = match.value.trim().replace(/^(?:\*|\+)?\./, '').replace(/\.$/, '');
  if (!host || /[*?/:]/.test(host) || /^\d+(?:\.\d+)+$/.test(host)) return null;
  const labels = host.split('.');
  const publicPair = /^[a-z]{2}$/i.test(labels.at(-1)!) && /^(?:ac|co|com|edu|gov|net|org|or|ne)$/i.test(labels.at(-2) ?? '');
  return labels.slice(publicPair ? -3 : -2).join('.');
}

/** Keep contiguous domain runs together without changing match order. */
export function domainRuns(matches: RouteMatch[]) {
  const runs: { name: string; matches: RouteMatch[] }[] = [];
  for (const match of matches) {
    const name = domainRouteName(match);
    if (!name) return [];
    const last = runs.at(-1);
    if (last?.name.toLowerCase() === name.toLowerCase()) last.matches.push(match);
    else runs.push({ name, matches: [match] });
  }
  return runs;
}
