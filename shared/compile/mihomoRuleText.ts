import { isMrsUrl, MIHOMO_RULESET_SUPPORTED_TYPES } from '../analysis/ruleset-parse';
import type { MihomoRuleSetSpec } from '../model/types';
import { splitRuleArgs } from '../parser';

interface RemovedRules {
  /** Count each original rule once, including a logical rule with several unsupported terms. */
  removed: Record<string, number>;
  removedCount: number;
}

export type MihomoRuleTextInspection =
  | { status: 'not-applicable' | 'unverified' | 'compatible' }
  | (RemovedRules & { status: 'unknown'; unknownCount: number })
  | (RemovedRules & { status: 'inline' | 'empty'; payload: string[] });

type Decision = 'keep' | 'unknown' | 'USER-AGENT' | 'URL-REGEX';

// Additional types in Mihomo rules/parser.go. Its classical_strategy.go explicitly
// excludes SUB-RULE, RULE-SET and MATCH, so they must not be treated as regular entries.
const extraMihomoTypes = new Set([
  'SRC-IP-SUFFIX', 'PROCESS-NAME-WILDCARD', 'PROCESS-PATH-WILDCARD', 'REMATCH-NAME',
]);

function inspectRule(line: string, depth = 0): Decision {
  const comma = line.indexOf(',');
  if (comma < 1 || depth > 16) return 'unknown';
  const type = line.slice(0, comma).trim();
  const value = line.slice(comma + 1).trim();
  if (!value || value.startsWith(',')) return 'unknown';
  if (type === 'USER-AGENT' || type === 'URL-REGEX') return type;
  if (type === 'AND' || type === 'OR' || type === 'NOT') {
    // Never promote a child of AND/OR/NOT to a standalone match. An unsupported
    // condition makes the entire expression unusable by the classical provider.
    if (!value.startsWith('(') || !value.endsWith(')')) return 'unknown';
    const children = splitRuleArgs(value.slice(1, -1));
    if (type === 'NOT' ? children.length !== 1 : children.length < 2) return 'unknown';
    let decision: Decision = 'keep';
    for (const child of children) {
      if (!child.startsWith('(') || !child.endsWith(')')) return 'unknown';
      const result = inspectRule(child.slice(1, -1), depth + 1);
      if (result === 'unknown') return result;
      if (decision === 'keep') decision = result;
    }
    return decision;
  }
  if (type === 'SUB-RULE') return 'unknown';
  return MIHOMO_RULESET_SUPPORTED_TYPES.has(type) || extraMihomoTypes.has(type) ? 'keep' : 'unknown';
}

/**
 * Inspect only classical text from the exact export URL (after pinning). The
 * caller supplies no text on a cache miss. Never infer a substitute provider
 * from a file name, nor interpret a rule as another type or expand a pattern.
 */
export function inspectMihomoRuleText(
  spec: MihomoRuleSetSpec,
  text?: string,
): MihomoRuleTextInspection {
  if (spec.behavior !== 'classical' || spec.format !== 'text' || isMrsUrl(spec.url)) {
    return { status: 'not-applicable' };
  }
  if (!spec.url.trim() || !text) return { status: 'unverified' };

  const payload: string[] = [];
  const removed: Record<string, number> = {};
  let removedCount = 0;
  let unknownCount = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith(';')) continue;
    const result = inspectRule(line);
    if (result === 'keep') payload.push(line);
    else if (result === 'unknown') unknownCount++;
    else {
      removed[result] = (removed[result] ?? 0) + 1;
      removedCount++;
    }
  }
  if (unknownCount) return { status: 'unknown', unknownCount, removed, removedCount };
  if (!removedCount) return { status: payload.length ? 'compatible' : 'unverified' };
  return { status: payload.length ? 'inline' : 'empty', payload, removed, removedCount };
}
