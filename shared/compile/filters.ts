import type { CachedNode, NodeFilter, Subscription } from '../model/types';
import { compileShadowrocketRegex, infoNodePattern, isInfoNodeName } from '../shadowrocket-spec';

export interface CompiledNodeFilter {
  include: string;
  exclude?: string;
}

const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/g;
const TWO_LETTER_ASCII_RE = /^[A-Za-z]{2}$/;
const ASCII_LETTER_RE = /^[A-Za-z]$/;
const NON_LETTER_START_PREFIX = '(?:^|[^A-Za-z])';
const NON_LETTER_END_SUFFIX = '(?:[^A-Za-z]|$)';
const INLINE_FLAG_GROUP_RE = /\(\?[imsx-]+[:)]/;

export function escapeRegex(str: string): string {
  return str.replace(REGEX_META_CHARS, '\\$&');
}

/**
 * Escape a literal node name for Shadowrocket ICU / RE2 regexes without introducing `,`
 * (or line breaks) that would corrupt comma-delimited `[Proxy Group]` lines.
 */
export function escapeShadowrocketLiteral(str: string): string {
  return escapeRegex(str)
    .replace(/,/g, '\\x2c')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

type AtomCell = { kind: 'lit'; ch: string } | { kind: 'nonLetter' };

interface MatchAtom {
  cells: AtomCell[];
  needLeft: boolean;
  needRight: boolean;
}

function isTwoLetterAsciiCode(kw: string): boolean {
  return TWO_LETTER_ASCII_RE.test(kw);
}

function isGuaranteedNonLetter(cell: AtomCell): boolean {
  return cell.kind === 'nonLetter' || !ASCII_LETTER_RE.test(cell.ch);
}

function mergeCell(c1: AtomCell, c2: AtomCell): AtomCell | null {
  if (c1.kind === 'lit' && c2.kind === 'lit') {
    return c1.ch.toLowerCase() === c2.ch.toLowerCase() ? c1 : null;
  }
  if (c1.kind === 'nonLetter' && c2.kind === 'lit') {
    return !ASCII_LETTER_RE.test(c2.ch) ? c2 : null;
  }
  if (c1.kind === 'lit' && c2.kind === 'nonLetter') {
    return !ASCII_LETTER_RE.test(c1.ch) ? c1 : null;
  }
  return { kind: 'nonLetter' };
}

function keywordToAtom(kw: string): MatchAtom {
  const isTwo = isTwoLetterAsciiCode(kw);
  return {
    cells: [...kw].map((ch) => ({ kind: 'lit', ch })),
    needLeft: isTwo,
    needRight: isTwo,
  };
}

function renderAtom(atom: MatchAtom): string {
  const core = atom.cells
    .map((c) => (c.kind === 'nonLetter' ? '[^A-Za-z]' : escapeShadowrocketLiteral(c.ch)))
    .join('');
  return `${atom.needLeft ? NON_LETTER_START_PREFIX : ''}${core}${atom.needRight ? NON_LETTER_END_SUFFIX : ''}`;
}

function compileKeyword(kw: string): string {
  return renderAtom(keywordToAtom(kw));
}

function atomsEqualCaseInsensitive(a: MatchAtom, b: MatchAtom): boolean {
  if (
    a.needLeft !== b.needLeft ||
    a.needRight !== b.needRight ||
    a.cells.length !== b.cells.length
  ) {
    return false;
  }
  for (let i = 0; i < a.cells.length; i += 1) {
    const ca = a.cells[i];
    const cb = b.cells[i];
    if (ca.kind !== cb.kind) return false;
    if (ca.kind === 'lit' && cb.kind === 'lit' && ca.ch.toLowerCase() !== cb.ch.toLowerCase()) {
      return false;
    }
  }
  return true;
}

/**
 * Atoms that match strings where `a` and `b` overlap, sit immediately adjacent across a
 * consumed non-letter boundary (e.g. `US` + `01` -> `(?:^|[^A-Za-z])US01`), or share a single
 * non-letter separator between two 2-letter codes (e.g. `US` + `LA` -> `US[^A-Za-z]LA`).
 * `.*` between two groups only matches non-interacting spans, so these are added as alternatives.
 */
function mergeAtomPair(a: MatchAtom, b: MatchAtom): MatchAtom[] {
  const lenA = a.cells.length;
  const lenB = b.cells.length;
  if (lenA === 0 || lenB === 0) return [];

  const minD =
    b.needRight && a.needLeft
      ? -(lenB + 1)
      : b.needRight || a.needLeft
        ? -lenB
        : -(lenB - 1);
  const maxD =
    a.needRight && b.needLeft
      ? lenA + 1
      : a.needRight || b.needLeft
        ? lenA
        : lenA - 1;

  const out: MatchAtom[] = [];
  const seen = new Set<string>();

  for (let d = minD; d <= maxD; d += 1) {
    const start = Math.min(0, d);
    const end = Math.max(lenA, d + lenB);
    const merged: AtomCell[] = [];
    let valid = true;

    for (let p = start; p < end; p += 1) {
      const inA = p >= 0 && p < lenA;
      const inB = p >= d && p < d + lenB;
      if (inA && inB) {
        const cell = mergeCell(a.cells[p], b.cells[p - d]);
        if (!cell) {
          valid = false;
          break;
        }
        merged.push(cell);
      } else if (inA) {
        merged.push(a.cells[p]);
      } else if (inB) {
        merged.push(b.cells[p - d]);
      } else {
        merged.push({ kind: 'nonLetter' });
      }
    }
    if (!valid) continue;

    let needLeft = false;
    let needRight = false;

    if (a.needLeft) {
      if (-1 >= start) {
        if (!isGuaranteedNonLetter(merged[-1 - start])) continue;
      } else {
        needLeft = true;
      }
    }
    if (a.needRight) {
      if (lenA < end) {
        if (!isGuaranteedNonLetter(merged[lenA - start])) continue;
      } else {
        needRight = true;
      }
    }
    if (b.needLeft) {
      if (d - 1 >= start) {
        if (!isGuaranteedNonLetter(merged[d - 1 - start])) continue;
      } else {
        needLeft = true;
      }
    }
    if (b.needRight) {
      if (d + lenB < end) {
        if (!isGuaranteedNonLetter(merged[d + lenB - start])) continue;
      } else {
        needRight = true;
      }
    }

    const atom: MatchAtom = { cells: merged, needLeft, needRight };
    if (atomsEqualCaseInsensitive(atom, a)) return [a];
    if (atomsEqualCaseInsensitive(atom, b)) return [b];

    const key = renderAtom(atom);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(atom);
    }
  }

  return out;
}

function mergeAtomLists(x: MatchAtom[], y: MatchAtom[]): MatchAtom[] {
  const out: MatchAtom[] = [];
  const seen = new Set<string>();
  for (const a of x) {
    for (const b of y) {
      for (const m of mergeAtomPair(a, b)) {
        const key = renderAtom(m);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(m);
        }
      }
    }
  }
  return out;
}

/** Alternatives covering names where keywords of different groups overlap or share boundaries (Section 4.4). */
function overlapAlternatives(groups: string[][]): string[] {
  const atomGroups = groups.map((g) => g.map(keywordToAtom));
  const alt = (atoms: MatchAtom[]) => `(?:${atoms.map(renderAtom).join('|')})`;
  if (atomGroups.length === 2) {
    return mergeAtomLists(atomGroups[0], atomGroups[1]).map(renderAtom);
  }
  const out: string[] = [];
  const triples: MatchAtom[] = [];
  for (const [i, j, k] of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 2, 0],
  ]) {
    const merged = mergeAtomLists(atomGroups[i], atomGroups[j]);
    if (merged.length === 0) continue;
    out.push(`${alt(merged)}.*${alt(atomGroups[k])}`, `${alt(atomGroups[k])}.*${alt(merged)}`);
    triples.push(...mergeAtomLists(merged, atomGroups[k]));
  }
  const seenTriples = new Set<string>();
  const renderedTriples: string[] = [];
  for (const t of triples) {
    const rendered = renderAtom(t);
    if (!seenTriples.has(rendered)) {
      seenTriples.add(rendered);
      renderedTriples.push(rendered);
    }
  }
  return [...out, ...renderedTriples];
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) {
      result.push([items[i], ...tail]);
    }
  }
  return result;
}

/**
 * Compile NodeFilter into RE2-compatible include / exclude regexes (Section 4.4):
 * - Keywords in a group are literal-escaped and OR-ed: (?:a|b)
 * - Up to 3 groups are AND-ed via all permutations joined by .* and merged with |
 *   (plus alternatives for keywords of different groups that overlap, e.g. HK / HK01)
 * - Prefixed with (?i)
 * - excludeKeywords -> (?i)(?:x|y)
 * - If includeRegex is set, keywordGroups is ignored; if excludeRegex is set, excludeKeywords is ignored.
 */
export function compileNodeFilter(filter: NodeFilter): CompiledNodeFilter {
  let include: string;
  if (filter.includeRegex !== undefined && filter.includeRegex.trim() !== '') {
    include = filter.includeRegex.trim();
  } else {
    const groups = filter.keywordGroups
      .map((g) => g.filter((k) => k.length > 0))
      .filter((g) => g.length > 0)
      .slice(0, 3);

    if (groups.length === 0) {
      include = '.*';
    } else if (groups.length === 1) {
      const part = `(?:${groups[0].map(compileKeyword).join('|')})`;
      include = `(?i)${part}`;
    } else {
      const groupParts = groups.map((g) => `(?:${g.map(compileKeyword).join('|')})`);
      const perms = permutations(groupParts).map((p) => p.join('.*'));
      include = `(?i)(?:${[...perms, ...overlapAlternatives(groups)].join('|')})`;
    }
  }

  let exclude: string | undefined;
  if (filter.excludeRegex !== undefined && filter.excludeRegex.trim() !== '') {
    exclude = filter.excludeRegex.trim();
  } else {
    const excl = filter.excludeKeywords.filter((k) => k.length > 0);
    if (excl.length > 0) {
      exclude = `(?i)(?:${excl.map(compileKeyword).join('|')})`;
    }
  }

  return exclude !== undefined ? { include, exclude } : { include };
}

/**
 * Reuse the detected banner formats for the client's next refresh, where
 * quotas and dates may have changed. Never embed banner contents in config.
 * Shadowrocket app-mode filtering sees all local subscriptions at once.
 */
export function compileSubscriptionFilter(
  filter: NodeFilter,
  subscriptions: ReadonlyMap<string, Subscription>,
  global = false,
): CompiledNodeFilter {
  const compiled = compileNodeFilter(filter);
  const patterns = new Set<string>();
  const sources = global ? subscriptions.values() : filter.subscriptionIds.map(id => subscriptions.get(id));
  for (const source of sources) {
    for (const node of source?.cache?.nodes ?? []) {
      const pattern = infoNodePattern(node.name);
      if (pattern) patterns.add(pattern);
    }
  }
  if (!patterns.size) return compiled;
  const extra = [...patterns].join('|');
  const previous = compiled.exclude;
  const exclude = !previous ? '(?i)(?:' + extra + ')'
    : hasWholeCaseInsensitive(previous)
      ? '(?i)(?:' + stripLeadingCaseInsensitive(previous) + '|' + extra + ')'
      : '(?:' + wrapNonCapturing(previous) + '|(?i:' + extra + '))';
  return { ...compiled, exclude };
}

/**
 * Check RE2 compatibility for Mihomo (Section 5.4).
 * Rejects: lookahead/lookbehind (?=, (?!, (?<=, (?<!, backreferences \1..\9,
 * atomic groups (?>, and possessive quantifiers *+, ++, ?+, {m,n}+.
 */
export function isRe2Compatible(pattern: string): boolean {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inCharClass && next !== undefined && next >= '1' && next <= '9') {
        return false;
      }
      i += 1; // skip escaped char
      continue;
    }

    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      // Handle leading ] or ^] inside character class as literal
      if (pattern[i + 1] === '^' && pattern[i + 2] === ']') {
        i += 2;
      } else if (pattern[i + 1] === ']') {
        i += 1;
      }
      continue;
    }

    if (ch === '(' && pattern[i + 1] === '?') {
      const c2 = pattern[i + 2];
      const c3 = pattern[i + 3];
      if (c2 === '=' || c2 === '!' || c2 === '>') {
        return false;
      }
      if (c2 === '<' && (c3 === '=' || c3 === '!')) {
        return false;
      }
    }

    if ((ch === '*' || ch === '+' || ch === '?') && pattern[i + 1] === '+') {
      return false;
    }

    if (ch === '}' && pattern[i + 1] === '+') {
      // Check if closing a {m,n} quantifier
      const before = pattern.slice(0, i + 1);
      if (/\{\d+(?:,\d*)?\}$/.test(before)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Returns true if `pattern` is a single top-level group starting with `prefix`
 * (e.g. `(?:` or `(?i:`) and closing at the final character of `pattern`.
 */
function isSingleGroupWithPrefix(pattern: string, prefix: string): boolean {
  if (!pattern.startsWith(prefix) || !pattern.endsWith(')')) return false;
  let depth = 0;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      if (pattern[i + 1] === '^' && pattern[i + 2] === ']') i += 2;
      else if (pattern[i + 1] === ']') i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i < pattern.length - 1) return false;
    }
  }
  return depth === 0;
}

function hasWholeCaseInsensitive(pattern: string): boolean {
  const trimmed = pattern.trim();
  return trimmed.startsWith('(?i)') || isSingleGroupWithPrefix(trimmed, '(?i:');
}

function stripLeadingCaseInsensitive(pattern: string): string {
  const trimmed = pattern.trim();
  if (trimmed.startsWith('(?i)')) return trimmed.slice(4);
  if (isSingleGroupWithPrefix(trimmed, '(?i:')) return trimmed.slice(4, -1);
  return trimmed;
}

/**
 * Returns true if `pattern` is a single top-level `(?:...)` group spanning the entire string.
 */
function isSingleNonCapturingGroup(pattern: string): boolean {
  return isSingleGroupWithPrefix(pattern, '(?:');
}

function wrapNonCapturing(pattern: string): string {
  return isSingleNonCapturingGroup(pattern) ? pattern : `(?:${pattern})`;
}

/**
 * Append exact-name exclusion branches (`^<escaped>$`) to an optional existing exclude regex
 * while preserving the case-sensitivity of the existing pattern and isolating any inline flags.
 */
export function appendExactExcludesToRegex(
  existingExclude: string | undefined,
  nodeNames: string[],
  options?: { preferCaseInsensitive?: boolean; exactCaseOnly?: boolean },
): string | undefined {
  const uniqueNames = [...new Set(nodeNames.filter((n) => n.length > 0))];
  const trimmed = existingExclude?.trim() || '';
  if (uniqueNames.length === 0) return trimmed || undefined;

  const autoAlts = uniqueNames.map((n) => `^${escapeShadowrocketLiteral(n)}$`).join('|');
  const exactCaseOnly = Boolean(options?.exactCaseOnly);

  if (!trimmed) {
    const preferCi = Boolean(options?.preferCaseInsensitive) && !exactCaseOnly;
    return preferCi ? `(?i)(?:${autoAlts})` : `(?:${autoAlts})`;
  }

  const existingIsCi = hasWholeCaseInsensitive(trimmed);
  const preferCi =
    options?.preferCaseInsensitive === undefined
      ? existingIsCi && !exactCaseOnly
      : Boolean(options.preferCaseInsensitive) && !exactCaseOnly;

  if (existingIsCi) {
    const existingBody = stripLeadingCaseInsensitive(trimmed);
    if (preferCi) {
      if (isSingleNonCapturingGroup(existingBody) && !INLINE_FLAG_GROUP_RE.test(existingBody)) {
        return `(?i)(?:${existingBody.slice(3, -1)}|${autoAlts})`;
      }
      return `(?i)(?:${wrapNonCapturing(existingBody)}|${autoAlts})`;
    }
    return `(?:(?i:${existingBody})|${autoAlts})`;
  }

  if (isSingleNonCapturingGroup(trimmed) && !INLINE_FLAG_GROUP_RE.test(trimmed)) {
    return `(?:${trimmed.slice(3, -1)}|${autoAlts})`;
  }
  return `(?:${wrapNonCapturing(trimmed)}|${autoAlts})`;
}

export function isWholeCaseInsensitiveRegex(pattern: string): boolean {
  const trimmed = pattern.trim();
  return hasWholeCaseInsensitive(trimmed) || trimmed.toLowerCase() === trimmed.toUpperCase();
}

/**
 * Compile include + optional exclude into Shadowrocket's ICU policy-regex-filter (Section 6.3).
 * - Without exclude: (?i)(?:<include without (?i)>)
 * - With exclude:    (?i)^(?!.*(?:<exclude without (?i)>)).*(?:<include without (?i)>)
 * Each part keeps its own case rule: the global (?i) is used only when both parts are
 * case-insensitive (or contain no cased letters, like `.*` or 香港). Two case-sensitive
 * parts get no flag; a mix scopes it with (?i:...) on the case-insensitive part.
 * Avoids redundant double-wrapping when the stripped pattern is already a single `(?:...)` group,
 * matching Section 7.5 golden output.
 */
export function compileShadowrocketFilterRegex(include: string, exclude?: string): string {
  const hasCi = (p: string) => hasWholeCaseInsensitive(p);
  const caseless = (p: string) => p.toLowerCase() === p.toUpperCase();
  const okUnderCi = (p: string) => hasCi(p) || caseless(p);
  const incBody = stripLeadingCaseInsensitive(include.trim());
  const incWrapped = wrapNonCapturing(incBody);

  if (!exclude || !exclude.trim()) {
    return okUnderCi(include) ? `(?i)${incWrapped}` : incWrapped;
  }

  const excBody = stripLeadingCaseInsensitive(exclude.trim());
  const excWrapped = wrapNonCapturing(excBody);
  if (okUnderCi(include) && okUnderCi(exclude)) {
    return `(?i)^(?!.*${excWrapped}).*${incWrapped}`;
  }
  const scoped = (raw: string, body: string, wrapped: string) => (hasCi(raw) ? `(?i:${body})` : wrapped);
  return `^(?!.*${scoped(exclude, excBody, excWrapped)}).*${scoped(include, incBody, incWrapped)}`;
}

/**
 * Match cached nodes against a NodeFilter using Shadowrocket-compatible regex compilation (Section 4.4).
 */
export function matchNodesByFilter(nodes: CachedNode[], filter: NodeFilter): CachedNode[] {
  const { include, exclude } = compileNodeFilter(filter);
  let incRe: RegExp;
  let excRe: RegExp | null = null;
  try {
    incRe = compileShadowrocketRegex(include);
    if (exclude) excRe = compileShadowrocketRegex(exclude);
  } catch {
    return [];
  }
  return nodes.filter((n) => !isInfoNodeName(n.name) && incRe.test(n.name) && (!excRe || !excRe.test(n.name)));
}

// ---------- Regex Decompilation (Sections 8.2 & 8.3) ----------

function splitTopLevel(pattern: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inCharClass = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      current += ch;
      if (i + 1 < pattern.length) {
        current += pattern[i + 1];
        i += 1;
      }
      continue;
    }
    if (inCharClass) {
      current += ch;
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      current += ch;
      continue;
    }
    if (depth === 0 && pattern.startsWith(delimiter, i)) {
      parts.push(current);
      current = '';
      i += delimiter.length - 1;
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

const UNESCAPED_META = new Set(['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']']);

/**
 * Unescape a regex fragment ONLY if it represents pure literal text (no unescaped regex metacharacters).
 */
function unescapePureLiteral(fragment: string): string | null {
  if (!fragment) return null;
  let out = '';
  for (let i = 0; i < fragment.length; i += 1) {
    const ch = fragment[i];
    if (ch === '\\') {
      if (i + 1 >= fragment.length) return null;
      const next = fragment[i + 1];
      // Decode comma/line-break escapes emitted by escapeShadowrocketLiteral
      if (
        next === 'x' &&
        i + 3 < fragment.length &&
        fragment.slice(i + 2, i + 4).toLowerCase() === '2c'
      ) {
        out += ',';
        i += 3;
        continue;
      }
      if (next === 'r') {
        out += '\r';
        i += 1;
        continue;
      }
      if (next === 'n') {
        out += '\n';
        i += 1;
        continue;
      }
      // Only allow escaped metacharacters (not \d, \s, \w, \b, \1, etc.)
      if (!UNESCAPED_META.has(next) && next !== '\\') return null;
      out += next;
      i += 1;
    } else if (UNESCAPED_META.has(ch)) {
      return null;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripSingleOuterGroup(pattern: string): string {
  if (!pattern.startsWith('(') || !pattern.endsWith(')')) return pattern;
  let depth = 0;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i < pattern.length - 1) return pattern;
    }
  }
  if (depth !== 0) return pattern;
  if (pattern.startsWith('(?:')) return pattern.slice(3, -1);
  if (pattern[1] !== '?') return pattern.slice(1, -1);
  return pattern;
}

function tryParseKeywordBranch(branch: string): string | null {
  if (
    branch.startsWith(NON_LETTER_START_PREFIX) &&
    branch.endsWith(NON_LETTER_END_SUFFIX)
  ) {
    const inner = branch.slice(
      NON_LETTER_START_PREFIX.length,
      branch.length - NON_LETTER_END_SUFFIX.length,
    );
    if (isTwoLetterAsciiCode(inner)) {
      return inner;
    }
  }
  return unescapePureLiteral(branch);
}

function tryParseKeywordList(pattern: string): string[] | null {
  const body = stripSingleOuterGroup(stripLeadingCaseInsensitive(pattern.trim()));
  if (!body) return null;
  const branches = splitTopLevel(body, '|');
  if (branches.length === 0) return null;
  const keywords: string[] = [];
  for (const b of branches) {
    const lit = tryParseKeywordBranch(b);
    if (lit === null) return null;
    keywords.push(lit);
  }
  return keywords;
}

function tryExtractShadowrocketLookahead(pattern: string): { include?: string; exclude: string } | null {
  const trimmed = pattern.trim();
  const hasCaseInsensitive = trimmed.startsWith('(?i)');
  const body = hasCaseInsensitive ? trimmed.slice(4) : trimmed;
  if (!body.startsWith('^(?!.*')) return null;

  // Find the matching ')' for '(?!'
  let depth = 0;
  let inCharClass = false;
  let closeIdx = -1;
  for (let i = 1; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }

  if (closeIdx < 0) return null;
  const exclInner = body.slice('^(?!.*'.length, closeIdx);
  const rest = body.slice(closeIdx + 1);
  if (!rest.startsWith('.*')) return null;

  const afterDotStar = rest.slice(2).replace(/\$$/, '');
  const prefix = hasCaseInsensitive ? '(?i)' : '';
  const exclude = `${prefix}${exclInner}`;

  if (!afterDotStar || afterDotStar === '.*' || afterDotStar === '(?:.*)') {
    return { exclude };
  }
  return { include: `${prefix}${afterDotStar}`, exclude };
}

function tryParseCanonicalIncludeGroups(pattern: string): string[][] | null {
  const trimmed = pattern.trim();
  const body = stripLeadingCaseInsensitive(trimmed);

  // Match-all patterns -> empty keywordGroups
  if (!body || body === '.*' || body === '(?:.*)') {
    return [];
  }

  // Case 1: single group (?:a|b) or a|b
  const single = tryParseKeywordList(trimmed);
  if (single) {
    return [single];
  }

  // Case 2: multi-group permutations (Section 4.4: 2! = 2 or 3! = 6 permutations)
  const unwrapped = stripSingleOuterGroup(body);
  const perms = splitTopLevel(unwrapped, '|');
  if (perms.length < 2) return null;

  // Overlap alternatives may follow the permutations; the recompile check below
  // confirms the whole pattern is canonical.
  const firstParts = splitTopLevel(perms[0], '.*');
  if (firstParts.length !== 2 && firstParts.length !== 3) return null;

  const candidateGroups: string[][] = [];
  for (const part of firstParts) {
    const kws = tryParseKeywordList(part);
    if (!kws) return null;
    candidateGroups.push(kws);
  }

  // Verify exact round-trip equivalence with compileNodeFilter
  const recompiled = compileNodeFilter({
    subscriptionIds: [],
    keywordGroups: candidateGroups,
    excludeKeywords: [],
  }).include;

  if (stripLeadingCaseInsensitive(recompiled) === body) {
    return candidateGroups;
  }

  return null;
}

/**
 * Keyword lists always compile with (?i). A pattern without it is case-sensitive, so it
 * only becomes keywords when case can't matter (no letter has another case, e.g. 香港 / 01).
 */
function caseSafe(pattern: string, keywords: string[]): boolean {
  if (hasWholeCaseInsensitive(pattern)) return true;
  return keywords.every((k) => k.toLowerCase() === k.toUpperCase());
}

/**
 * Attempt to reverse compiled include/exclude regexes back into structured
 * keywordGroups / excludeKeywords (Sections 8.2 & 8.3).
 * Falls back to includeRegex / excludeRegex when the pattern is non-canonical.
 */
export function tryDecompileFilterRegex(include?: string, exclude?: string): Partial<NodeFilter> {
  let effectiveInclude = include?.trim() || undefined;
  let effectiveExclude = exclude?.trim() || undefined;

  // Handle Shadowrocket combined lookahead form when exclude is embedded inside include
  if (effectiveInclude && !effectiveExclude) {
    const extracted = tryExtractShadowrocketLookahead(effectiveInclude);
    if (extracted) {
      effectiveInclude = extracted.include;
      effectiveExclude = extracted.exclude;
    }
  }

  const result: Partial<NodeFilter> = {
    keywordGroups: [],
    excludeKeywords: [],
  };

  if (effectiveInclude) {
    const groups = tryParseCanonicalIncludeGroups(effectiveInclude);
    if (groups !== null && caseSafe(effectiveInclude, groups.flat())) {
      result.keywordGroups = groups;
    } else {
      result.includeRegex = effectiveInclude;
    }
  }

  if (effectiveExclude) {
    const exclKeywords = tryParseKeywordList(effectiveExclude);
    if (exclKeywords !== null && caseSafe(effectiveExclude, exclKeywords)) {
      result.excludeKeywords = exclKeywords;
    } else {
      result.excludeRegex = effectiveExclude;
    }
  }

  return result;
}
