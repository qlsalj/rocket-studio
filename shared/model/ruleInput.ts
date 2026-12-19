// Turning what a person pastes into the 新建分流 box into rules:
//   - a rule-set link (…/Twitter.list) → a rule set entry
//   - a batch of domains / IPs / CIDRs / "TYPE,VALUE" lines, separated by commas, spaces or new lines

import { sha256Hex } from '../meta';
import {
  isValidDomain,
  isValidIpv4,
  isValidIpv4Cidr,
  isValidIpv6,
  isValidIpv6Cidr,
  normalizeGitHubUrl,
} from '../shadowrocket-spec';
import { findCatalogByUrl } from '../compile/rulesets';
import type { CatalogRuleSet } from '../types';
import type { RuleSetEntry, RuleType } from './types';

export type RuleMatch = { kind: 'rule'; type: RuleType; value: string; noResolve?: boolean };

const RULE_TYPES = new Set<string>([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'DOMAIN-REGEX',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
  'GEOSITE',
  'DST-PORT',
  'PROCESS-NAME',
  'USER-AGENT',
  'URL-REGEX',
]);

/** One value with no type: a domain (suffix match), an IP or a CIDR. */
export function ruleFromValue(raw: string): RuleMatch | null {
  const v = raw.trim();
  if (!v) return null;
  if (isValidIpv6Cidr(v)) return { kind: 'rule', type: 'IP-CIDR6', value: v, noResolve: true };
  if (isValidIpv6(v)) return { kind: 'rule', type: 'IP-CIDR6', value: `${v}/128`, noResolve: true };
  if (isValidIpv4Cidr(v)) return { kind: 'rule', type: 'IP-CIDR', value: v, noResolve: true };
  if (isValidIpv4(v)) return { kind: 'rule', type: 'IP-CIDR', value: `${v}/32`, noResolve: true };
  const domain = v
    .replace(/^https?:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/^\*?\./, '')
    .toLowerCase();
  if (isValidDomain(domain)) return { kind: 'rule', type: 'DOMAIN-SUFFIX', value: domain };
  return null;
}

/**
 * Comparison key for a rule value. Domains, IPs and keywords compare without case; a regex
 * (DOMAIN-REGEX, URL-REGEX) is syntax, where `\d` and `\D` differ, so it keeps its case.
 */
export function ruleValueKey(type: string, value: string): string {
  const v = value.trim();
  return /REGEX$/i.test(type.trim()) ? v : v.toLowerCase();
}

/**
 * Split a pasted batch into rules. "TYPE,VALUE[,no-resolve]" keeps its type; bare values are guessed
 * (domain → DOMAIN-SUFFIX, IP → IP-CIDR /32 …). Duplicates are dropped; anything unrecognised is returned.
 */
export function parseRuleBatch(text: string): { rules: RuleMatch[]; unknown: string[] } {
  const rules: RuleMatch[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  const push = (r: RuleMatch) => {
    const key = `${r.type}:${ruleValueKey(r.type, r.value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    rules.push(r);
  };
  // "DOMAIN-SUFFIX, a.com" → "DOMAIN-SUFFIX,a.com" so that a space never splits a typed rule
  const tokens = text
    .replace(/[，、；;]/g, ',')
    .replace(/\s*,\s*/g, ',')
    .split(/\s+/)
    .filter(Boolean);
  for (const token of tokens) {
    const parts = token.split(',').filter(Boolean);
    let i = 0;
    while (i < parts.length) {
      const head = parts[i].toUpperCase();
      if (RULE_TYPES.has(head) && parts[i + 1]) {
        const noResolve = parts[i + 2]?.toLowerCase() === 'no-resolve';
        push({ kind: 'rule', type: head as RuleType, value: parts[i + 1], ...(noResolve ? { noResolve: true } : {}) });
        i += noResolve ? 3 : 2;
        continue;
      }
      // In a batch a bare word ("music") is a typo or a search term, not a top-level domain
      const r = ruleFromValue(parts[i]);
      if (r && (r.type !== 'DOMAIN-SUFFIX' || r.value.includes('.'))) push(r);
      else if (parts[i].toLowerCase() !== 'no-resolve') unknown.push(parts[i]);
      i += 1;
    }
  }
  return { rules, unknown };
}

/** A link that points at a rule list (not just a site). */
export function looksLikeRuleSetUrl(text: string): boolean {
  const t = text.trim();
  if (!/^https?:\/\/\S+$/i.test(t)) return false;
  try {
    const u = new URL(t);
    return u.pathname.length > 1 && /\.(list|txt|conf|yaml|yml|mrs)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * A rule set for a pasted link. Catalog links come back as the catalog entry (with its Mihomo source);
 * anything else becomes a new entry named after the file, with an id derived from the link so the same
 * link always maps to the same rule set.
 */
export function ruleSetFromUrl(raw: string): { catalog?: CatalogRuleSet; entry: RuleSetEntry } | null {
  if (!looksLikeRuleSetUrl(raw)) return null;
  const url = normalizeGitHubUrl(raw.trim()).normalized.trim();
  const catalog = findCatalogByUrl(url);
  const parsed = new URL(url);
  const rawFile = parsed.pathname.split('/').pop() ?? '规则集';
  let file = rawFile;
  try {
    file = decodeURIComponent(rawFile);
  } catch {
    file = rawFile;
  }
  const name = file.replace(/\.(list|txt|conf|yaml|yml|mrs)$/i, '') || '规则集';
  const id = `url-${sha256Hex(url).slice(0, 12)}`;
  if (catalog) {
    return {
      catalog,
      entry: {
        id: catalog.id,
        name,
        ...(catalog.category ? { category: catalog.category } : {}),
        shadowrocketUrl: catalog.url,
        ...(catalog.mihomo ? { mihomo: { ...catalog.mihomo } } : {}),
      },
    };
  }
  // The extension is read from the path: a query (…/list.yaml?token=x) or fragment must not hide it.
  const path = parsed.pathname;
  const isYaml = /\.ya?ml$/i.test(path);
  const isMrs = /\.mrs$/i.test(path);
  // blackmatrix7 publishes the same list for Clash next to the Shadowrocket one
  let bm7Clash: string | null = null;
  if (path.includes('/rule/Shadowrocket/') && /\.list$/i.test(path)) {
    const clashUrl = new URL(url);
    clashUrl.pathname = clashUrl.pathname
      .replace('/rule/Shadowrocket/', '/rule/Clash/')
      .replace(/\.list$/i, '.yaml');
    bm7Clash = clashUrl.toString();
  }
  const entry: RuleSetEntry = {
    id,
    name,
    ...(isYaml || isMrs ? {} : { shadowrocketUrl: url }),
    mihomo: bm7Clash
      ? { url: bm7Clash, behavior: 'classical', format: 'yaml' }
      : { url, behavior: 'classical', format: isMrs ? 'mrs' : isYaml ? 'yaml' : 'text' },
  };
  return { entry };
}
