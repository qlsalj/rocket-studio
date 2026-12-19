import { parse as parseYaml } from 'yaml';
import type { ExitRef, Project, Route, RuleSetEntry } from '../model/types';
import { nameForRuleGroup } from '../model/defaults';
import { splitRuleArgs } from '../parser';
import { normalizeGitHubUrl } from '../shadowrocket-spec';

const CASE_INSENSITIVE_DOMAIN_RULE_TYPES = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
]);

function normalizeRuleKey(rawType: string, rawValue: string): string | null {
  const upperType = rawType.trim().toUpperCase();
  const type = upperType === 'DEST-PORT' ? 'DST-PORT' : upperType;
  let value = rawValue.trim();
  if (!type || !value) return null;

  if (CASE_INSENSITIVE_DOMAIN_RULE_TYPES.has(type)) {
    value = value.toLowerCase();
    if (type !== 'DOMAIN-KEYWORD') {
      value = value.replace(/\.+$/, '');
    }
    if (type === 'DOMAIN-SUFFIX') {
      value = value.replace(/^\.+/, '');
    }
  } else if (type === 'IP-CIDR' || type === 'IP-CIDR6' || type === 'GEOIP' || type === 'GEOSITE') {
    value = value.toLowerCase();
  }
  return value ? `${type}|${value}` : null;
}

function parseEntryLineIntoSet(line: string, out: Set<string>, behavior?: string): void {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('//')) {
    return;
  }

  // Strip surrounding quotes if present (e.g. YAML payload items)
  const unquoted =
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (!unquoted) return;

  if (unquoted.includes(',')) {
    const parts = splitRuleArgs(unquoted);
    if (parts.length >= 2) {
      const key = normalizeRuleKey(parts[0], parts[1]);
      if (key) out.add(key);
    }
    return;
  }

  // Domain-set / ipcidr single-token entry
  if (behavior === 'ipcidr' || unquoted.includes('/')) {
    const type = unquoted.includes(':') ? 'IP-CIDR6' : 'IP-CIDR';
    const key = normalizeRuleKey(type, unquoted);
    if (key) out.add(key);
    return;
  }

  if (unquoted.startsWith('+.')) {
    const key = normalizeRuleKey('DOMAIN-SUFFIX', unquoted.slice(2));
    if (key) out.add(key);
  } else if (unquoted.startsWith('.')) {
    const key = normalizeRuleKey('DOMAIN-SUFFIX', unquoted.slice(1));
    if (key) out.add(key);
  } else if (unquoted.startsWith('*.')) {
    const key = normalizeRuleKey('DOMAIN-WILDCARD', unquoted);
    if (key) out.add(key);
  } else {
    const key = normalizeRuleKey('DOMAIN', unquoted);
    if (key) out.add(key);
  }
}

/**
 * Parse a ruleset body (classical text, DOMAIN-SET, or Clash YAML `payload:`)
 * into a set of normalized `TYPE|value` keys for exception detection.
 */
function parseRuleSetEntries(content: string, behavior?: string): Set<string> {
  const keys = new Set<string>();
  const clean = content.replace(/^\uFEFF/, '').trim();
  if (!clean) return keys;

  if (/^\s*payload\s*:/m.test(clean)) {
    try {
      const parsed: unknown = parseYaml(clean);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const payload = (parsed as { payload?: unknown }).payload;
        if (Array.isArray(payload)) {
          for (const item of payload) {
            if (typeof item === 'string') {
              parseEntryLineIntoSet(item, keys, behavior);
            }
          }
          return keys;
        }
      }
    } catch {
      // Fall back to line-by-line parsing
    }
  }

  for (const line of clean.split(/\r?\n/)) {
    parseEntryLineIntoSet(line, keys, behavior);
  }
  return keys;
}

function lookupRuleSetContent(
  entry: RuleSetEntry,
  contents: Record<string, string>,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(contents, entry.id)) {
    return contents[entry.id];
  }
  if (entry.shadowrocketUrl) {
    if (Object.prototype.hasOwnProperty.call(contents, entry.shadowrocketUrl)) {
      return contents[entry.shadowrocketUrl];
    }
    const normSr = normalizeGitHubUrl(entry.shadowrocketUrl).normalized.trim();
    if (Object.prototype.hasOwnProperty.call(contents, normSr)) {
      return contents[normSr];
    }
  }
  if (entry.mihomo?.url) {
    if (Object.prototype.hasOwnProperty.call(contents, entry.mihomo.url)) {
      return contents[entry.mihomo.url];
    }
    const normMihomo = normalizeGitHubUrl(entry.mihomo.url).normalized.trim();
    if (Object.prototype.hasOwnProperty.call(contents, normMihomo)) {
      return contents[normMihomo];
    }
  }
  if (Object.prototype.hasOwnProperty.call(contents, entry.name)) {
    return contents[entry.name];
  }
  return undefined;
}

function exitRefKey(ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return `builtin:${ref.name}`;
    case 'policy':
      return `policy:${ref.policyId}`;
    case 'chain':
      return `chain:${ref.chainId}`;
    case 'node':
      return ref.node.kind === 'manual'
        ? `node:manual:${ref.node.manualNodeId}`
        : `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`;
  }
}

/**
 * Strip the Shadowrocket compiler's `（例外：<父路由名>）` suffix from an imported route name
 * when lifting it back into an exception route (Section 6.5 & 8.3).
 */
function cleanExceptionRouteName(route: Route, parentName: string): string {
  const suffix = route.name.match(/（例外：[^）]+）$/)?.[0];
  if (suffix) {
    const stripped = route.name.slice(0, -suffix.length).trim();
    if (stripped) return stripped;
  }
  if (route.name === '自定义规则' || route.name === nameForRuleGroup(route.matches)) {
    return `${parentName} 例外`;
  }
  return route.name;
}

/**
 * Infer route exceptions per Section 4.7 & 8.3:
 * When a route containing only single `rule` matches sits immediately above a `RULE-SET` route
 * with a DIFFERENT target AND every one of its rules appears in that ruleset's cached content,
 * mark the single-rule route with `exceptionOf = parentRoute.id`.
 * If `ruleSetContents` is omitted or lacks the ruleset's content, routes stay normal routes.
 */
export function inferRouteExceptions(
  project: Project,
  ruleSetContents?: Record<string, string>,
): void {
  if (!ruleSetContents || Object.keys(ruleSetContents).length === 0) return;

  const ruleSetById = new Map(project.settings.ruleSets.map((rs) => [rs.id, rs]));
  const parsedCache = new Map<string, Set<string>>();

  const getEntriesForRuleSet = (ruleSetId: string): Set<string> | null => {
    const cached = parsedCache.get(ruleSetId);
    if (cached) return cached;
    const entry = ruleSetById.get(ruleSetId);
    if (!entry) return null;
    const content = lookupRuleSetContent(entry, ruleSetContents);
    if (content === undefined) return null;
    const parsed = parseRuleSetEntries(content, entry.mihomo?.behavior);
    parsedCache.set(ruleSetId, parsed);
    return parsed;
  };

  for (let parentIdx = 0; parentIdx < project.routes.length; parentIdx += 1) {
    const parent = project.routes[parentIdx];
    const ruleSetIds = parent.matches
      .filter((m): m is Extract<typeof m, { kind: 'ruleset' }> => m.kind === 'ruleset')
      .map((m) => m.ruleSetId);

    if (ruleSetIds.length === 0) continue;

    // Collect union of all parsed rules in the parent's rulesets that have content
    const parentEntries = new Set<string>();
    for (const rsId of ruleSetIds) {
      const set = getEntriesForRuleSet(rsId);
      if (set) {
        for (const k of set) parentEntries.add(k);
      }
    }
    if (parentEntries.size === 0) continue;

    const parentTargetKey = exitRefKey(parent.target);

    // Walk immediately upward to tag one or more contiguous exception routes for this parent
    for (let j = parentIdx - 1; j >= 0; j -= 1) {
      const cand = project.routes[j];
      if (cand.exceptionOf) break;
      if (cand.matches.length === 0) break;
      if (exitRefKey(cand.target) === parentTargetKey) break;

      const allSingleRulesInParent = cand.matches.every((m) => {
        if (m.kind !== 'rule') return false;
        const key = normalizeRuleKey(m.type, m.value);
        return key !== null && parentEntries.has(key);
      });

      if (!allSingleRulesInParent) break;

      cand.exceptionOf = parent.id;
      // A catalog display name can differ from the original provider/exception label.
      const sourceName = ruleSetIds.length === 1 ? ruleSetById.get(ruleSetIds[0])?.name : undefined;
      cand.name = cleanExceptionRouteName(cand, sourceName ?? parent.name);
    }
  }
}
