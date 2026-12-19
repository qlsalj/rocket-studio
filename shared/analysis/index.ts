import { defaultExitResolver, sameExitRef } from '../model/defaultExit';
export { sameExitRef } from '../model/defaultExit';
import { CN_ACL4SSR_URL, LAN_CIDRS } from '../compile/presets';
import { sha256Hex } from '../meta';
import type {
  CompileTarget,
  ExitRef,
  ModelIssue,
  Project,
  Route,
  RouteMatch,
  RuleSetEntry,
} from '../model/types';
import { splitRuleArgs } from '../parser';
import {
  compileDomainRegex,
  compileWildcardRegex,
  covers,
  isOpaqueRuleType,
  normalizeDomain,
  normalizeDomainSuffix,
  normalizeRuleKey,
  normalizeRuleType,
  normalizeRuleValue,
  parseIpv4CidrRange,
  parseIpv6CidrRange,
} from './covers';
import {
  isMrsUrl,
  isRuleTypeSupportedByTarget,
  parseRuleSet,
  type ParsedRuleSet,
  type RuleSetBehavior,
  type RuleSetInputFormat,
  type UnsupportedRuleLine,
} from './ruleset-parse';

export * from './covers';
export * from './ruleset-parse';

export const MAX_OVERLAP_SAMPLES = 50;
const KEYWORD_AC_THRESHOLD = 500;
const KEYWORD_PENDING_FLUSH = 64;
const CIDR_MAX_BLOCK_SIZE = 512;

// ---------- Public Types ----------

export interface RuleSetContentObject {
  text?: string;
  error?: string;
  format?: RuleSetInputFormat;
  behavior?: RuleSetBehavior;
  sha256?: string;
}

export type RuleSetContentInput = string | RuleSetContentObject;

/**
 * Rule-set cached contents keyed by either `RuleSetEntry.id` or target URL.
 */
export type RuleSetContentMap = Record<string, RuleSetContentInput>;

export interface AnalysisEntrySource {
  kind: 'rule' | 'ruleset' | 'preset' | 'raw';
  ruleSetId?: string;
  ruleSetName?: string;
  preset?: 'cn' | 'lan';
  lineNumber?: number;
}

export interface OverlapSample {
  kind: 'full' | 'partial';
  lowerRaw: string;
  lowerType: string;
  lowerValue: string;
  lowerSource: AnalysisEntrySource;
  earlierRaw: string;
  earlierType: string;
  earlierValue: string;
  earlierSource: AnalysisEntrySource;
}

export interface RoutePairOverlap {
  /** All enabled, analyzable matches of this exception share the same earlier winner. */
  coversEntireException?: boolean;
  /** Individually removable inline rules. Samples are capped and can also describe parts of a list. */
  coveredExceptionRules?: RouteMatch[];
  lowerRouteId: string;
  lowerRouteName: string;
  earlierRouteId: string;
  earlierRouteName: string;
  sameExit: boolean;
  sameDefault: boolean;
  important: boolean;
  isException: boolean;
  fullCount: number;
  partialCount: number;
  fullSamples: OverlapSample[];
  partialSamples: OverlapSample[];
  fingerprint: string;
  accepted: boolean;
}

export interface UnsupportedRuleSetBreakdown {
  ruleSetId: string;
  ruleSetName: string;
  count: number;
  types: string[];
}

export interface AnalysisIssue extends ModelIssue {
  important?: boolean;
  byRouteId?: string;
  byRouteName?: string;
  fullCount?: number;
  partialCount?: number;
  fingerprint?: string;
  accepted?: boolean;
  samples?: OverlapSample[];
  unsupportedLines?: UnsupportedRuleLine[];
  unsupportedRuleSets?: UnsupportedRuleSetBreakdown[];
  lineCount?: number;
  staleRaw?: string;
}

export type RuleSetEntryStatusKind = 'effective' | 'shadowed' | 'exception' | 'unsupported';

export interface EntryOverrideStatus {
  status: 'shadowed' | 'exception';
  byRouteId: string;
  byRouteName: string;
  byRaw: string;
  bySource: AnalysisEntrySource;
  overlapKind: 'full' | 'partial';
  sameExit: boolean;
  exceptionTarget?: ExitRef;
}

export interface RuleSetAnalysisSummary {
  ruleSetId: string;
  name: string;
  format?: ParsedRuleSet['format'];
  opaque: boolean;
  opaqueReason?: string;
  totalLines: number;
  unsupportedCount: number;
  tooLarge: boolean;
  fetchError?: string;
  missingCache?: boolean;
}

export interface AnalysisResult {
  target: CompileTarget;
  issues: AnalysisIssue[];
  overlaps: RoutePairOverlap[];
  ruleSets: Record<string, RuleSetAnalysisSummary>;
  /**
   * Non-effective per-line status overrides for RuleSet Browser (Section 13.11):
   * keyed by `${routeId}\0${ruleSetId}` -> `{ [lineNumber]: EntryOverrideStatus }`.
   */
  entryStatuses: Record<string, Record<number, EntryOverrideStatus>>;
  /** Total analyzable entries processed across all enabled routes */
  totalAnalyzedEntries: number;
}

export interface AnalyzeOptions {
  /** Record per-line statuses for RuleSet Browser (default: true) */
  recordEntryStatuses?: boolean;
  /** Maximum overlap samples collected per route pair (default: MAX_OVERLAP_SAMPLES = 50). */
  maxOverlapSamples?: number;
}

export interface RuleSetBrowserEntry {
  lineNumber: number;
  raw: string;
  type: string;
  value: string;
  status: RuleSetEntryStatusKind;
  byRouteId?: string;
  byRouteName?: string;
  byRaw?: string;
  bySource?: AnalysisEntrySource;
  overlapKind?: 'full' | 'partial';
  sameExit?: boolean;
  exceptionTarget?: ExitRef;
  unsupportedReason?: string;
}

export interface RuleSetBrowserCounts {
  total: number;
  effective: number;
  shadowed: number;
  exception: number;
  unsupported: number;
}

// ---------- Internal Types ----------

interface IndexedEntry {
  exceptionRule?: RouteMatch;
  routeId: string;
  routeName: string;
  routeIndex: number;
  source: AnalysisEntrySource;
  type: string;
  /** Normalized value (domain/suffix lowercased & stripped, keyword lowercased, CIDR original) */
  value: string;
  key: string;
  raw: string;
  ipv4Range?: { start: number; end: number };
  ipv6Range?: { start: bigint; end: bigint };
}

// ---------- Fingerprint Helper ----------

export function computeShadowFingerprint(shadowedRawLines: string[], byRouteId: string): string {
  const sorted = [...shadowedRawLines].sort();
  return sha256Hex(`${sorted.join('\n')}\n${byRouteId}`);
}

// ---------- Reversed-Label Suffix Trie ----------

const MULTI_ROUTE = Symbol('MULTI_ROUTE');

interface SuffixTrieNode {
  children: Map<string, SuffixTrieNode> | null;
  suffixOccupant: IndexedEntry | null;
  domainOccupant: IndexedEntry | null;
  descendantState: IndexedEntry | typeof MULTI_ROUTE | null;
}

function createTrieNode(): SuffixTrieNode {
  return {
    children: null,
    suffixOccupant: null,
    domainOccupant: null,
    descendantState: null,
  };
}

class ReversedLabelTrie {
  private readonly root: SuffixTrieNode = createTrieNode();

  private updateDescendant(node: SuffixTrieNode, entry: IndexedEntry): void {
    if (node.descendantState === null) {
      node.descendantState = entry;
    } else if (
      node.descendantState !== MULTI_ROUTE &&
      node.descendantState.routeId !== entry.routeId
    ) {
      node.descendantState = MULTI_ROUTE;
    }
  }

  insert(domainOrSuffix: string, entry: IndexedEntry, isSuffix: boolean): void {
    if (!domainOrSuffix) return;
    let curr = this.root;
    let end = domainOrSuffix.length;

    while (end > 0) {
      const dot = domainOrSuffix.lastIndexOf('.', end - 1);
      const label = domainOrSuffix.slice(dot + 1, end);
      if (label.length > 0) {
        this.updateDescendant(curr, entry);
        if (curr.children === null) {
          curr.children = new Map();
        }
        let next = curr.children.get(label);
        if (!next) {
          next = createTrieNode();
          curr.children.set(label, next);
        }
        curr = next;
      }
      if (dot < 0) break;
      end = dot;
    }

    if (isSuffix) {
      if (curr.suffixOccupant === null) {
        curr.suffixOccupant = entry;
      }
    } else if (curr.domainOccupant === null) {
      curr.domainOccupant = entry;
    }
  }

  /**
   * Find the earliest-route DOMAIN-SUFFIX covering `domainOrSuffix` (exact or ancestor suffix).
   */
  findCoveringSuffix(domainOrSuffix: string): IndexedEntry | null {
    if (!domainOrSuffix) return null;
    let curr = this.root;
    let best: IndexedEntry | null = null;
    let end = domainOrSuffix.length;

    while (end > 0) {
      const dot = domainOrSuffix.lastIndexOf('.', end - 1);
      const label = domainOrSuffix.slice(dot + 1, end);
      if (label.length > 0) {
        if (curr.children === null) return best;
        const next = curr.children.get(label);
        if (!next) return best;
        curr = next;
        if (curr.suffixOccupant !== null) {
          if (best === null || curr.suffixOccupant.routeIndex < best.routeIndex) {
            best = curr.suffixOccupant;
          }
        }
      }
      if (dot < 0) break;
      end = dot;
    }

    return best;
  }

  /**
   * For a lower DOMAIN-SUFFIX `t`, find all distinct earlier routes that have:
   * - a DOMAIN equal to `t`
   * - a DOMAIN strictly under `t`
   * - a DOMAIN-SUFFIX strictly under `t`
   */
  findPartialForSuffix(suffix: string): IndexedEntry[] {
    if (!suffix) return [];
    let curr = this.root;
    let end = suffix.length;

    while (end > 0) {
      const dot = suffix.lastIndexOf('.', end - 1);
      const label = suffix.slice(dot + 1, end);
      if (label.length > 0) {
        if (curr.children === null) return [];
        const next = curr.children.get(label);
        if (!next) return [];
        curr = next;
      }
      if (dot < 0) break;
      end = dot;
    }

    const byRoute = new Map<string, IndexedEntry>();
    if (curr.domainOccupant !== null) {
      byRoute.set(curr.domainOccupant.routeId, curr.domainOccupant);
    }
    this.collectDescendants(curr, byRoute);
    return [...byRoute.values()];
  }

  private collectDescendants(node: SuffixTrieNode, byRoute: Map<string, IndexedEntry>): void {
    const state = node.descendantState;
    if (state === null) return;
    if (state !== MULTI_ROUTE) {
      if (!byRoute.has(state.routeId)) {
        byRoute.set(state.routeId, state);
      }
      return;
    }
    if (node.children === null) return;
    for (const child of node.children.values()) {
      if (child.suffixOccupant !== null && !byRoute.has(child.suffixOccupant.routeId)) {
        byRoute.set(child.suffixOccupant.routeId, child.suffixOccupant);
      }
      if (child.domainOccupant !== null && !byRoute.has(child.domainOccupant.routeId)) {
        byRoute.set(child.domainOccupant.routeId, child.domainOccupant);
      }
      if (child.descendantState !== null) {
        this.collectDescendants(child, byRoute);
      }
    }
  }
}

// ---------- Aho-Corasick Keyword Index ----------

interface AcNode {
  children: Map<number, number>;
  fail: number;
  bestMatch: IndexedEntry | null;
}

class AhoCorasickEarliest {
  private readonly nodes: AcNode[] = [{ children: new Map(), fail: 0, bestMatch: null }];

  constructor(entries: IndexedEntry[]) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const word = entry.value;
      if (!word) continue;
      let curr = 0;
      for (let j = 0; j < word.length; j += 1) {
        const ch = word.charCodeAt(j);
        let next = this.nodes[curr].children.get(ch);
        if (next === undefined) {
          next = this.nodes.length;
          this.nodes.push({ children: new Map(), fail: 0, bestMatch: null });
          this.nodes[curr].children.set(ch, next);
        }
        curr = next;
      }
      const prev = this.nodes[curr].bestMatch;
      if (prev === null || entry.routeIndex < prev.routeIndex) {
        this.nodes[curr].bestMatch = entry;
      }
    }

    // Build failure links via BFS
    const queue: number[] = [];
    for (const child of this.nodes[0].children.values()) {
      this.nodes[child].fail = 0;
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      const uNode = this.nodes[u];
      for (const [ch, v] of uNode.children) {
        let f = uNode.fail;
        while (f !== 0 && !this.nodes[f].children.has(ch)) {
          f = this.nodes[f].fail;
        }
        const failState = this.nodes[f].children.get(ch) ?? 0;
        const vNode = this.nodes[v];
        vNode.fail = failState;
        const failBest = this.nodes[failState].bestMatch;
        if (failBest !== null && (vNode.bestMatch === null || failBest.routeIndex < vNode.bestMatch.routeIndex)) {
          vNode.bestMatch = failBest;
        }
        queue.push(v);
      }
    }
  }

  findEarliest(text: string): IndexedEntry | null {
    let state = 0;
    let best: IndexedEntry | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      while (state !== 0 && !this.nodes[state].children.has(ch)) {
        state = this.nodes[state].fail;
      }
      state = this.nodes[state].children.get(ch) ?? 0;
      const m = this.nodes[state].bestMatch;
      if (m !== null && (best === null || m.routeIndex < best.routeIndex)) {
        best = m;
      }
    }
    return best;
  }
}

interface AcMultiNode {
  children: Map<number, number>;
  fail: number;
  outputs: number[] | null;
}

/**
 * Multi-pattern Aho-Corasick for batching many lower DOMAIN-KEYWORD entries
 * against earlier DOMAIN / DOMAIN-SUFFIX entries.
 */
class AhoCorasickMulti {
  private readonly nodes: AcMultiNode[] = [{ children: new Map(), fail: 0, outputs: null }];

  constructor(patterns: string[]) {
    for (let i = 0; i < patterns.length; i += 1) {
      const word = patterns[i];
      if (!word) continue;
      let curr = 0;
      for (let j = 0; j < word.length; j += 1) {
        const ch = word.charCodeAt(j);
        let next = this.nodes[curr].children.get(ch);
        if (next === undefined) {
          next = this.nodes.length;
          this.nodes.push({ children: new Map(), fail: 0, outputs: null });
          this.nodes[curr].children.set(ch, next);
        }
        curr = next;
      }
      if (this.nodes[curr].outputs === null) {
        this.nodes[curr].outputs = [i];
      } else {
        this.nodes[curr].outputs!.push(i);
      }
    }

    const queue: number[] = [];
    for (const child of this.nodes[0].children.values()) {
      this.nodes[child].fail = 0;
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      const uNode = this.nodes[u];
      for (const [ch, v] of uNode.children) {
        let f = uNode.fail;
        while (f !== 0 && !this.nodes[f].children.has(ch)) {
          f = this.nodes[f].fail;
        }
        const failState = this.nodes[f].children.get(ch) ?? 0;
        const vNode = this.nodes[v];
        vNode.fail = failState;
        const failOut = this.nodes[failState].outputs;
        if (failOut !== null) {
          if (vNode.outputs === null) {
            vNode.outputs = [...failOut];
          } else {
            for (let k = 0; k < failOut.length; k += 1) {
              vNode.outputs.push(failOut[k]);
            }
          }
        }
        queue.push(v);
      }
    }
  }

  forEachMatch(text: string, cb: (patternIndex: number) => void): void {
    let state = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      while (state !== 0 && !this.nodes[state].children.has(ch)) {
        state = this.nodes[state].fail;
      }
      state = this.nodes[state].children.get(ch) ?? 0;
      const out = this.nodes[state].outputs;
      if (out !== null) {
        for (let k = 0; k < out.length; k += 1) {
          cb(out[k]);
        }
      }
    }
  }
}

class KeywordIndex {
  private readonly all: IndexedEntry[] = [];
  private readonly seen = new Set<string>();
  private ac: AhoCorasickEarliest | null = null;
  private pending: IndexedEntry[] = [];

  get size(): number {
    return this.all.length;
  }

  insert(entry: IndexedEntry): void {
    if (!entry.value || this.seen.has(entry.value)) return;
    this.seen.add(entry.value);
    this.all.push(entry);
    if (this.ac !== null) {
      this.pending.push(entry);
      if (this.pending.length >= KEYWORD_PENDING_FLUSH) {
        this.ac = new AhoCorasickEarliest(this.all);
        this.pending = [];
      }
    }
  }

  findEarliestCovering(text: string): IndexedEntry | null {
    if (this.all.length === 0 || !text) return null;

    if (this.all.length <= KEYWORD_AC_THRESHOLD) {
      for (let i = 0; i < this.all.length; i += 1) {
        const kw = this.all[i];
        if (text.includes(kw.value)) {
          // `all` is inserted in routeIndex ascending order, so first match is earliest
          return kw;
        }
      }
      return null;
    }

    if (this.ac === null) {
      this.ac = new AhoCorasickEarliest(this.all);
      this.pending = [];
    }

    let best = this.ac.findEarliest(text);
    for (let i = 0; i < this.pending.length; i += 1) {
      const kw = this.pending[i];
      if (best !== null && kw.routeIndex >= best.routeIndex) break;
      if (text.includes(kw.value)) {
        best = kw;
        break;
      }
    }
    return best;
  }
}

// ---------- Chunked Sorted Non-Overlapping CIDR Interval Table ----------

interface CidrInterval<T extends number | bigint> {
  start: T;
  end: T;
  occupant: IndexedEntry;
}

interface CidrBlock<T extends number | bigint> {
  items: CidrInterval<T>[];
  maxEnd: T;
}

interface CidrQueryResult {
  kind: 'full' | 'partial' | 'none';
  /** True if every IP in the queried CIDR is covered by earlier interval(s) combined */
  completelyCovered: boolean;
  hits: IndexedEntry[];
}

class CidrIntervalTable<T extends number | bigint> {
  private readonly blocks: CidrBlock<T>[] = [];
  private readonly one: T;

  constructor(one: T) {
    this.one = one;
  }

  private addOne(x: T): T {
    return (typeof x === 'bigint' ? x + (this.one as bigint) : (x as number) + (this.one as number)) as T;
  }

  private subOne(x: T): T {
    return (typeof x === 'bigint' ? x - (this.one as bigint) : (x as number) - (this.one as number)) as T;
  }

  private findFirstBlockWithEndGte(qStart: T): number {
    let lo = 0;
    let hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.blocks[mid].maxEnd < qStart) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private findFirstItemWithEndGte(items: CidrInterval<T>[], qStart: T): number {
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (items[mid].end < qStart) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  query(qStart: T, qEnd: T): CidrQueryResult {
    const bStart = this.findFirstBlockWithEndGte(qStart);
    if (bStart >= this.blocks.length) {
      return { kind: 'none', completelyCovered: false, hits: [] };
    }

    let bIdx = bStart;
    let iIdx = this.findFirstItemWithEndGte(this.blocks[bIdx].items, qStart);
    if (iIdx >= this.blocks[bIdx].items.length) {
      return { kind: 'none', completelyCovered: false, hits: [] };
    }

    const first = this.blocks[bIdx].items[iIdx];
    if (first.start > qEnd) {
      return { kind: 'none', completelyCovered: false, hits: [] };
    }

    // Fast path: single interval covers the entire query range
    if (first.start <= qStart && first.end >= qEnd) {
      return { kind: 'full', completelyCovered: true, hits: [first.occupant] };
    }

    let expected: T = qStart;
    let complete = true;
    const byRoute = new Map<string, IndexedEntry>();

    outer: while (bIdx < this.blocks.length) {
      const items = this.blocks[bIdx].items;
      while (iIdx < items.length) {
        const iv = items[iIdx];
        if (iv.start > qEnd) break outer;

        if (iv.start > expected) {
          complete = false;
        }
        if (iv.end >= qEnd) {
          expected = this.addOne(qEnd);
        } else if (iv.end >= expected) {
          expected = this.addOne(iv.end);
        }

        const prev = byRoute.get(iv.occupant.routeId);
        if (!prev || iv.occupant.routeIndex < prev.routeIndex) {
          byRoute.set(iv.occupant.routeId, iv.occupant);
        }

        if (iv.end >= qEnd) break outer;
        iIdx += 1;
      }
      bIdx += 1;
      iIdx = 0;
    }

    if (expected <= qEnd) {
      complete = false;
    }

    const hits = [...byRoute.values()];
    if (hits.length === 0) {
      return { kind: 'none', completelyCovered: false, hits: [] };
    }
    if (complete && hits.length === 1) {
      return { kind: 'full', completelyCovered: true, hits };
    }
    return { kind: 'partial', completelyCovered: complete, hits };
  }

  /**
   * Insert only unoccupied sub-intervals of `[start, end]` so first occupants are never overwritten.
   */
  insert(start: T, end: T, occupant: IndexedEntry): void {
    if (this.blocks.length === 0) {
      this.blocks.push({ items: [{ start, end, occupant }], maxEnd: end });
      return;
    }

    const bStart = this.findFirstBlockWithEndGte(start);
    if (bStart >= this.blocks.length) {
      this.insertDisjointSegment(start, end, occupant);
      return;
    }

    // Read-only scan to find all uncovered sub-intervals of [start, end]
    const segments: { start: T; end: T }[] = [];
    let cur = start;
    let bIdx = bStart;
    let iIdx = this.findFirstItemWithEndGte(this.blocks[bIdx].items, start);

    scan: while (bIdx < this.blocks.length) {
      const items = this.blocks[bIdx].items;
      while (iIdx < items.length) {
        const iv = items[iIdx];
        if (iv.start > end) break scan;

        if (cur < iv.start) {
          segments.push({ start: cur, end: this.subOne(iv.start) });
        }
        if (iv.end >= end) {
          cur = this.addOne(end);
          break scan;
        }
        cur = this.addOne(iv.end);
        iIdx += 1;
      }
      bIdx += 1;
      iIdx = 0;
    }

    if (cur <= end) {
      segments.push({ start: cur, end });
    }

    for (let s = 0; s < segments.length; s += 1) {
      this.insertDisjointSegment(segments[s].start, segments[s].end, occupant);
    }
  }

  private insertDisjointSegment(start: T, end: T, occupant: IndexedEntry): void {
    const newInterval: CidrInterval<T> = { start, end, occupant };
    if (this.blocks.length === 0) {
      this.blocks.push({ items: [newInterval], maxEnd: end });
      return;
    }

    // Binary search for the first block whose maxEnd >= start
    let bIdx = this.findFirstBlockWithEndGte(start);
    if (bIdx >= this.blocks.length) {
      bIdx = this.blocks.length - 1;
    }

    const block = this.blocks[bIdx];
    const items = block.items;

    // Binary search insertion point by `start`
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (items[mid].start < start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    items.splice(lo, 0, newInterval);
    if (end > block.maxEnd) {
      block.maxEnd = end;
    }

    if (items.length > CIDR_MAX_BLOCK_SIZE) {
      const mid = items.length >>> 1;
      const rightItems = items.splice(mid);
      block.maxEnd = items[items.length - 1].end;
      this.blocks.splice(bIdx + 1, 0, {
        items: rightItems,
        maxEnd: rightItems[rightItems.length - 1].end,
      });
    }
  }
}

// ---------- RuleSet Resolution & Caching Helpers ----------

function applyPinUrl(url: string, pinRef?: string): string {
  const trimmed = url.trim();
  const ref = pinRef?.trim();
  if (!ref) return trimmed;
  const rawMatch = trimmed.match(
    /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)(?:refs\/heads\/)?[^/]+(\/.+)$/,
  );
  if (rawMatch) return `${rawMatch[1]}${ref}${rawMatch[2]}`;
  const jsdMatch = trimmed.match(
    /^(https:\/\/(?:cdn|fastly)\.jsdelivr\.net\/gh\/[^/]+\/[^/@]+)@[^/]+(\/.+)$/,
  );
  if (jsdMatch) return `${jsdMatch[1]}@${ref}${jsdMatch[2]}`;
  return trimmed;
}

function resolveRuleSetTargetUrl(rs: RuleSetEntry, target: CompileTarget): string | undefined {
  if (target === 'shadowrocket') {
    return rs.shadowrocketUrl;
  }
  return rs.mihomo?.url ?? rs.shadowrocketUrl;
}

function lookupRuleSetContent(
  rs: RuleSetEntry,
  target: CompileTarget,
  ruleSetContents: RuleSetContentMap,
): RuleSetContentObject | undefined {
  const targetUrl = resolveRuleSetTargetUrl(rs, target);
  const usesMihomoUrl = target === 'mihomo' && Boolean(rs.mihomo?.url?.trim());
  const candidates: (string | undefined)[] = [
    rs.id,
    targetUrl ? applyPinUrl(targetUrl, rs.pin?.ref) : undefined,
    targetUrl,
    usesMihomoUrl ? rs.pin?.originalMihomoUrl : rs.pin?.originalShadowrocketUrl,
  ];
  for (const key of candidates) {
    if (!key) continue;
    if (Object.prototype.hasOwnProperty.call(ruleSetContents, key)) {
      const raw = ruleSetContents[key];
      return typeof raw === 'string' ? { text: raw } : raw;
    }
  }
  return undefined;
}

function parseRawMatchLine(line: string): { type: string; value: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const parts = trimmed.includes('(') ? splitRuleArgs(trimmed) : trimmed.split(',').map((s) => s.trim());
  if (parts.length < 2) return null;
  const type = normalizeRuleType(parts[0]);
  const value = parts[1];
  if (!type || !value) return null;
  return { type, value };
}

function makeIndexedEntry(
  route: Route,
  routeIndex: number,
  source: AnalysisEntrySource,
  typeRaw: string,
  valueRaw: string,
  raw: string,
): IndexedEntry {
  const type = normalizeRuleType(typeRaw);
  let value: string;
  let ipv4Range: { start: number; end: number } | undefined;
  let ipv6Range: { start: bigint; end: bigint } | undefined;

  if (type === 'DOMAIN') {
    value = normalizeDomain(valueRaw);
  } else if (type === 'DOMAIN-SUFFIX') {
    value = normalizeDomainSuffix(valueRaw);
  } else if (type === 'DOMAIN-KEYWORD') {
    value = valueRaw.trim().toLowerCase();
  } else if (type === 'DOMAIN-WILDCARD') {
    value = normalizeDomain(valueRaw);
  } else if (type === 'IP-CIDR') {
    value = valueRaw.trim();
    const r = parseIpv4CidrRange(value);
    if (r) ipv4Range = { start: r.start, end: r.end };
  } else if (type === 'IP-CIDR6') {
    value = valueRaw.trim();
    const r = parseIpv6CidrRange(value);
    if (r) ipv6Range = { start: r.start, end: r.end };
  } else {
    value = normalizeRuleValue(type, valueRaw);
  }

  return {
    routeId: route.id,
    routeName: route.name,
    routeIndex,
    source,
    type,
    value,
    key: normalizeRuleKey(type, valueRaw),
    raw,
    ipv4Range,
    ipv6Range,
  };
}

// ---------- Pair Accumulator ----------

interface PairAccumulator {
  coveredExceptionRules?: RouteMatch[];
  lowerRoute: Route;
  earlierRoute: Route;
  sameExit: boolean;
  sameDefault: boolean;
  important: boolean;
  isException: boolean;
  fullCount: number;
  partialCount: number;
  fullSamples: OverlapSample[];
  partialSamples: OverlapSample[];
  fullShadowedRaws: string[];
}

// ---------- Main Analyzer ----------

/**
 * High-performance single-pass top-to-bottom route overlap & shadowing analyzer
 * (docs/DESIGN.md Sections 4.7, 10.1.1 – 10.1.5, 13.11).
 */
export function analyzeRoutes(
  project: Project,
  target: CompileTarget,
  ruleSetContents: RuleSetContentMap = {},
  options: AnalyzeOptions = {},
): AnalysisResult {
  const recordEntryStatuses = options.recordEntryStatuses ?? true;
  const maxOverlapSamples = options.maxOverlapSamples ?? MAX_OVERLAP_SAMPLES;

  const ruleSetById = new Map<string, RuleSetEntry>();
  for (const rs of project.settings.ruleSets) {
    ruleSetById.set(rs.id, rs);
  }

  const parsedRuleSetCache = new Map<string, ParsedRuleSet>();
  const ruleSetSummaries: Record<string, RuleSetAnalysisSummary> = {};
  const ruleSetIssuesEmitted = new Set<string>();
  const unsupportedByRuleSet: {
    ruleSetId: string;
    ruleSetName: string;
    lines: UnsupportedRuleLine[];
  }[] = [];
  const issues: AnalysisIssue[] = [];

  const getOrParseRuleSet = (rs: RuleSetEntry): ParsedRuleSet | null => {
    const existing = parsedRuleSetCache.get(rs.id);
    if (existing) return existing;

    const targetUrl = resolveRuleSetTargetUrl(rs, target);
    const contentObj = lookupRuleSetContent(rs, target, ruleSetContents);

    // Detect .mrs even if no text was fetched
    const isMrsSpec =
      (target === 'mihomo' && rs.mihomo?.format === 'mrs') || isMrsUrl(targetUrl);

    if (contentObj?.error) {
      ruleSetSummaries[rs.id] = {
        ruleSetId: rs.id,
        name: rs.name,
        opaque: true,
        opaqueReason: contentObj.error,
        totalLines: 0,
        unsupportedCount: 0,
        tooLarge: false,
        fetchError: contentObj.error,
      };
      if (!ruleSetIssuesEmitted.has(rs.id)) {
        ruleSetIssuesEmitted.add(rs.id);
        issues.push({
          severity: 'warning',
          code: 'RULESET_FETCH_FAILED',
          message: `规则集「${rs.name}」下载失败，无法检查规则重叠：${contentObj.error}`,
          ref: { kind: 'ruleset', id: rs.id },
          target,
        });
      }
      return null;
    }

    if (contentObj?.text === undefined) {
      if (isMrsSpec) {
        const parsedMrs = parseRuleSet('', {
          format: 'mrs',
          behavior: rs.mihomo?.behavior,
          target,
          url: targetUrl,
        });
        parsedRuleSetCache.set(rs.id, parsedMrs);
        ruleSetSummaries[rs.id] = {
          ruleSetId: rs.id,
          name: rs.name,
          format: 'mrs',
          opaque: true,
          opaqueReason: parsedMrs.opaqueReason,
          totalLines: 0,
          unsupportedCount: 0,
          tooLarge: false,
        };
        if (!ruleSetIssuesEmitted.has(rs.id)) {
          ruleSetIssuesEmitted.add(rs.id);
          for (const rsIssue of parsedMrs.issues) {
            issues.push({
              severity: rsIssue.severity,
              code: rsIssue.code,
              message: `规则集「${rs.name}」：${rsIssue.message}`,
              ref: { kind: 'ruleset', id: rs.id },
              target: rsIssue.target ?? target,
            });
          }
        }
        return parsedMrs;
      }

      ruleSetSummaries[rs.id] = {
        ruleSetId: rs.id,
        name: rs.name,
        opaque: true,
        opaqueReason: '规则集内容尚未缓存',
        totalLines: 0,
        unsupportedCount: 0,
        tooLarge: false,
        missingCache: true,
      };
      return null;
    }

    const formatHint: RuleSetInputFormat =
      contentObj.format ??
      (target === 'mihomo' && rs.mihomo ? rs.mihomo.format : 'auto');
    const behaviorHint: RuleSetBehavior | undefined =
      contentObj.behavior ?? (target === 'mihomo' && rs.mihomo ? rs.mihomo.behavior : undefined);

    const parsed = parseRuleSet(contentObj.text, {
      format: formatHint,
      behavior: behaviorHint,
      target,
      url: targetUrl,
    });
    parsedRuleSetCache.set(rs.id, parsed);

    ruleSetSummaries[rs.id] = {
      ruleSetId: rs.id,
      name: rs.name,
      format: parsed.format,
      opaque: parsed.opaque,
      opaqueReason: parsed.opaqueReason,
      totalLines: parsed.totalLines,
      unsupportedCount: parsed.unsupportedLines.length,
      tooLarge: parsed.tooLarge,
    };

    if (!ruleSetIssuesEmitted.has(rs.id)) {
      ruleSetIssuesEmitted.add(rs.id);
      for (const rsIssue of parsed.issues) {
        if (rsIssue.code === 'RULESET_UNSUPPORTED_LINES' && rsIssue.unsupportedLines?.length) {
          unsupportedByRuleSet.push({
            ruleSetId: rs.id,
            ruleSetName: rs.name,
            lines: rsIssue.unsupportedLines,
          });
          continue;
        }
        issues.push({
          severity: rsIssue.severity,
          code: rsIssue.code,
          message: `规则集「${rs.name}」：${rsIssue.message}`,
          ref: { kind: 'ruleset', id: rs.id },
          target: rsIssue.target ?? target,
          unsupportedLines: rsIssue.unsupportedLines,
          lineCount: rsIssue.lineCount,
        });
      }
    }

    return parsed;
  };

  // Indices built incrementally top-to-bottom (first occupant wins)
  const exactMap = new Map<string, IndexedEntry>();
  const domainMap = new Map<string, IndexedEntry>();
  const suffixTrie = new ReversedLabelTrie();
  const keywordIndex = new KeywordIndex();
  const wildcardIndex: { entry: IndexedEntry; regex: RegExp }[] = [];
  const regexIndex: { entry: IndexedEntry; regex: RegExp }[] = [];
  const ipv4Table = new CidrIntervalTable<number>(1);
  const ipv6Table = new CidrIntervalTable<bigint>(1n);
  const earlierDomainsByRoute: { routeId: string; entries: IndexedEntry[] }[] = [];
  let totalEarlierDomains = 0;

  const enabledRoutes = project.routes.filter((r) => r.enabled);
  const routeById = new Map<string, Route>();
  for (const r of enabledRoutes) {
    routeById.set(r.id, r);
  }

  const defaultExit = defaultExitResolver(project);
  const pairMap = new Map<string, PairAccumulator>();
  const entryStatuses: Record<string, Record<number, EntryOverrideStatus>> = {};

  // Track expanded entries per route for Section 4.7 stale-exception checks
  const routeExpandedEntries = new Map<string, { entries: IndexedEntry[]; hasOpaqueOrUncached: boolean }>();

  let totalAnalyzedEntries = 0;

  const getOrCreatePair = (lower: Route, earlier: Route): PairAccumulator => {
    const key = `${lower.id}\0${earlier.id}`;
    let acc = pairMap.get(key);
    if (!acc) {
      const intended = defaultExit(lower.target);
      const actual = defaultExit(earlier.target);
      const sameDefault = sameExitRef(intended, actual);
      acc = {
        lowerRoute: lower,
        sameDefault,
        important: !sameDefault && intended.kind === 'builtin' && intended.name === 'REJECT',
        earlierRoute: earlier,
        sameExit: sameExitRef(lower.target, earlier.target),
        isException: earlier.exceptionOf === lower.id,
        fullCount: 0,
        partialCount: 0,
        fullSamples: [],
        partialSamples: [],
        fullShadowedRaws: [],
      };
      pairMap.set(key, acc);
    }
    return acc;
  };

  const recordOverrideStatus = (
    lower: Route,
    entry: IndexedEntry,
    earlier: Route,
    occupant: IndexedEntry,
    overlapKind: 'full' | 'partial',
    sameExit: boolean,
  ): void => {
    if (!recordEntryStatuses) return;
    if (entry.source.kind !== 'ruleset' || !entry.source.ruleSetId || !entry.source.lineNumber) return;
    const mapKey = `${lower.id}\0${entry.source.ruleSetId}`;
    let lineMap = entryStatuses[mapKey];
    if (!lineMap) {
      lineMap = {};
      entryStatuses[mapKey] = lineMap;
    }
    const existing = lineMap[entry.source.lineNumber];
    // Preserve full over partial, and exception over shadowed
    if (existing && (existing.status === 'exception' || (existing.overlapKind === 'full' && overlapKind === 'partial'))) {
      return;
    }
    const isException = earlier.exceptionOf === lower.id;
    lineMap[entry.source.lineNumber] = {
      status: isException ? 'exception' : 'shadowed',
      byRouteId: earlier.id,
      byRouteName: earlier.name,
      byRaw: occupant.raw,
      bySource: occupant.source,
      overlapKind,
      sameExit,
      ...(isException ? { exceptionTarget: earlier.target } : {}),
    };
  };

  // Expand all enabled routes into entries top-to-bottom and analyze
  for (let routeIdx = 0; routeIdx < enabledRoutes.length; routeIdx += 1) {
    const route = enabledRoutes[routeIdx];
    const entries: IndexedEntry[] = [];
    let hasOpaqueOrUncached = false;

    for (const match of route.matches) {
      if (match.kind === 'rule') {
        const typeUpper = normalizeRuleType(match.type);
        if (!isRuleTypeSupportedByTarget(typeUpper, target)) {
          if (route.exceptionOf) hasOpaqueOrUncached = true;
          continue;
        }
        const raw = `${typeUpper},${match.value}${match.noResolve ? ',no-resolve' : ''}`;
        const entry = makeIndexedEntry(route, routeIdx, { kind: 'rule' }, typeUpper, match.value, raw);
        if (route.exceptionOf) entry.exceptionRule = match;
        entries.push(entry);
      } else if (match.kind === 'raw') {
        if (match.target !== target) {
          if (route.exceptionOf) hasOpaqueOrUncached = true;
          continue;
        }
        const parsedRaw = parseRawMatchLine(match.line);
        if (!parsedRaw) {
          hasOpaqueOrUncached = true;
          continue;
        }
        entries.push(
          makeIndexedEntry(
            route,
            routeIdx,
            { kind: 'raw' },
            parsedRaw.type,
            parsedRaw.value,
            match.line.trim(),
          ),
        );
      } else if (match.kind === 'preset') {
        if (match.preset === 'lan') {
          for (const cidr of LAN_CIDRS) {
            entries.push(
              makeIndexedEntry(
                route,
                routeIdx,
                { kind: 'preset', preset: 'lan' },
                cidr.type,
                cidr.cidr,
                `${cidr.type},${cidr.cidr}`,
              ),
            );
          }
        } else if (match.preset === 'cn') {
          if (target === 'mihomo') {
            entries.push(
              makeIndexedEntry(
                route,
                routeIdx,
                { kind: 'preset', preset: 'cn' },
                'GEOSITE',
                'CN',
                'GEOSITE,CN',
              ),
              makeIndexedEntry(
                route,
                routeIdx,
                { kind: 'preset', preset: 'cn' },
                'GEOIP',
                'CN',
                'GEOIP,CN',
              ),
            );
            hasOpaqueOrUncached = true;
          } else {
            // Shadowrocket `cn` preset: ACL4SSR ChinaDomain.list + GEOIP,CN
            const cnRaw = ruleSetContents[CN_ACL4SSR_URL];
            const cnErr = typeof cnRaw === 'object' ? cnRaw?.error : undefined;
            const cnText = cnErr ? undefined : typeof cnRaw === 'string' ? cnRaw : cnRaw?.text;
            if (cnText !== undefined) {
              const parsedCn = parseRuleSet(cnText, { target, url: CN_ACL4SSR_URL });
              for (const line of parsedCn.entries) {
                if (!line.supported) continue;
                entries.push(
                  makeIndexedEntry(
                    route,
                    routeIdx,
                    { kind: 'preset', preset: 'cn', lineNumber: line.lineNumber },
                    line.type,
                    line.value,
                    line.raw,
                  ),
                );
              }
            } else {
              hasOpaqueOrUncached = true;
            }
            entries.push(
              makeIndexedEntry(
                route,
                routeIdx,
                { kind: 'preset', preset: 'cn' },
                'GEOIP',
                'CN',
                'GEOIP,CN',
              ),
            );
            hasOpaqueOrUncached = true;
          }
        }
      } else if (match.kind === 'ruleset') {
        const rs = ruleSetById.get(match.ruleSetId);
        if (!rs) {
          hasOpaqueOrUncached = true;
          continue;
        }
        const parsed = getOrParseRuleSet(rs);
        if (!parsed || parsed.opaque) {
          hasOpaqueOrUncached = true;
          continue;
        }
        if (route.exceptionOf && (!parsed.entries.length || parsed.unsupportedLines.length)) hasOpaqueOrUncached = true;
        for (let i = 0; i < parsed.entries.length; i += 1) {
          const line = parsed.entries[i];
          if (!line.supported) continue;
          entries.push(
            makeIndexedEntry(
              route,
              routeIdx,
              {
                kind: 'ruleset',
                ruleSetId: rs.id,
                ruleSetName: rs.name,
                lineNumber: line.lineNumber,
              },
              line.type,
              line.value,
              line.raw,
            ),
          );
        }
      }
    }

    routeExpandedEntries.set(route.id, { entries, hasOpaqueOrUncached });
    totalAnalyzedEntries += entries.length;

    // ---------- Phase 1: Query all entries of this route against earlier routes ----------
    let analyzableCount = 0;
    let opaqueUnmatchedCount = 0;
    let fullyCoveredByNonExceptionCount = 0;
    let changedResult = false;
    const unshadowedKeywordsForPartial: IndexedEntry[] = [];

    const recordFullHit = (entry: IndexedEntry, occupant: IndexedEntry): void => {
      const earlierRoute = routeById.get(occupant.routeId);
      if (!earlierRoute) return;
      const pair = getOrCreatePair(route, earlierRoute);
      pair.fullCount += 1;
      if (pair.sameDefault && entry.exceptionRule) (pair.coveredExceptionRules ??= []).push(entry.exceptionRule);
      pair.fullShadowedRaws.push(entry.raw);
      if (pair.fullSamples.length < maxOverlapSamples) {
        pair.fullSamples.push({
          kind: 'full',
          lowerRaw: entry.raw,
          lowerType: entry.type,
          lowerValue: entry.value,
          lowerSource: entry.source,
          earlierRaw: occupant.raw,
          earlierType: occupant.type,
          earlierValue: occupant.value,
          earlierSource: occupant.source,
        });
      }
      recordOverrideStatus(route, entry, earlierRoute, occupant, 'full', pair.sameExit);
      if (!pair.isException) {
        if (!pair.sameDefault) changedResult = true;
        fullyCoveredByNonExceptionCount += 1;
      }
    };

    const recordPartialHit = (entry: IndexedEntry, occupant: IndexedEntry): void => {
      const earlierRoute = routeById.get(occupant.routeId);
      if (!earlierRoute) return;
      const pair = getOrCreatePair(route, earlierRoute);
      pair.partialCount += 1;
      if (pair.partialSamples.length < maxOverlapSamples) {
        pair.partialSamples.push({
          kind: 'partial',
          lowerRaw: entry.raw,
          lowerType: entry.type,
          lowerValue: entry.value,
          lowerSource: entry.source,
          earlierRaw: occupant.raw,
          earlierType: occupant.type,
          earlierValue: occupant.value,
          earlierSource: occupant.source,
        });
      }
      // Note: partial overlaps do NOT mark a ruleset entry as fully shadowed/replaced
    };

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];

      if (isOpaqueRuleType(entry.type)) {
        const exactHit = exactMap.get(entry.key);
        if (exactHit) {
          analyzableCount += 1;
          recordFullHit(entry, exactHit);
        } else {
          opaqueUnmatchedCount += 1;
        }
        continue;
      }

      analyzableCount += 1;

      switch (entry.type) {
        case 'DOMAIN': {
          let best: IndexedEntry | null = null;
          const pick = (cand: IndexedEntry | null | undefined) => {
            if (cand && (best === null || cand.routeIndex < best.routeIndex)) {
              best = cand;
            }
          };

          pick(domainMap.get(entry.value));
          pick(suffixTrie.findCoveringSuffix(entry.value));
          pick(keywordIndex.findEarliestCovering(entry.value));

          for (let w = 0; w < wildcardIndex.length; w += 1) {
            const wc = wildcardIndex[w];
            if (best !== null && wc.entry.routeIndex >= (best as IndexedEntry).routeIndex) break;
            if (wc.regex.test(entry.value)) {
              pick(wc.entry);
              break;
            }
          }

          for (let r = 0; r < regexIndex.length; r += 1) {
            const rx = regexIndex[r];
            if (best !== null && rx.entry.routeIndex >= (best as IndexedEntry).routeIndex) break;
            if (rx.regex.test(entry.value)) {
              pick(rx.entry);
              break;
            }
          }

          if (best !== null) {
            recordFullHit(entry, best);
          }
          break;
        }

        case 'DOMAIN-SUFFIX': {
          let best: IndexedEntry | null = suffixTrie.findCoveringSuffix(entry.value);
          const kwHit = keywordIndex.findEarliestCovering(entry.value);
          if (kwHit && (best === null || kwHit.routeIndex < best.routeIndex)) {
            best = kwHit;
          }

          if (best !== null) {
            recordFullHit(entry, best);
          } else {
            const partials = suffixTrie.findPartialForSuffix(entry.value);
            for (let p = 0; p < partials.length; p += 1) {
              recordPartialHit(entry, partials[p]);
            }
          }
          break;
        }

        case 'DOMAIN-KEYWORD': {
          const kwHit = keywordIndex.findEarliestCovering(entry.value);
          if (kwHit !== null) {
            recordFullHit(entry, kwHit);
          } else if (totalEarlierDomains > 0 && entry.value.length > 0) {
            unshadowedKeywordsForPartial.push(entry);
          }
          break;
        }

        case 'DOMAIN-WILDCARD':
        case 'DOMAIN-REGEX': {
          const exactHit = exactMap.get(entry.key);
          if (exactHit) {
            recordFullHit(entry, exactHit);
          }
          break;
        }

        case 'IP-CIDR': {
          if (entry.ipv4Range) {
            const res = ipv4Table.query(entry.ipv4Range.start, entry.ipv4Range.end);
            if (res.kind === 'full') {
              recordFullHit(entry, res.hits[0]);
            } else if (res.kind === 'partial') {
              let coveredByAnyException = false;
              for (let h = 0; h < res.hits.length; h += 1) {
                const hit = res.hits[h];
                const earlierRoute = routeById.get(hit.routeId);
                if (earlierRoute?.exceptionOf === route.id) {
                  coveredByAnyException = true;
                }
                recordPartialHit(entry, hit);
              }
              if (res.completelyCovered && !coveredByAnyException) {
                if (res.hits.some(hit => !getOrCreatePair(route, routeById.get(hit.routeId)!).sameDefault)) changedResult = true;
                fullyCoveredByNonExceptionCount += 1;
              }
            }
          } else {
            const exactHit = exactMap.get(entry.key);
            if (exactHit) recordFullHit(entry, exactHit);
          }
          break;
        }

        case 'IP-CIDR6': {
          if (entry.ipv6Range) {
            const res = ipv6Table.query(entry.ipv6Range.start, entry.ipv6Range.end);
            if (res.kind === 'full') {
              recordFullHit(entry, res.hits[0]);
            } else if (res.kind === 'partial') {
              let coveredByAnyException = false;
              for (let h = 0; h < res.hits.length; h += 1) {
                const hit = res.hits[h];
                const earlierRoute = routeById.get(hit.routeId);
                if (earlierRoute?.exceptionOf === route.id) {
                  coveredByAnyException = true;
                }
                recordPartialHit(entry, hit);
              }
              if (res.completelyCovered && !coveredByAnyException) {
                if (res.hits.some(hit => !getOrCreatePair(route, routeById.get(hit.routeId)!).sameDefault)) changedResult = true;
                fullyCoveredByNonExceptionCount += 1;
              }
            }
          } else {
            const exactHit = exactMap.get(entry.key);
            if (exactHit) recordFullHit(entry, exactHit);
          }
          break;
        }

        default: {
          const exactHit = exactMap.get(entry.key);
          if (exactHit) recordFullHit(entry, exactHit);
          break;
        }
      }
    }

    // Batch-check Row 5 (lower DOMAIN-KEYWORD vs earlier DOMAIN / DOMAIN-SUFFIX)
    if (unshadowedKeywordsForPartial.length > 0 && earlierDomainsByRoute.length > 0) {
      const workEstimate = unshadowedKeywordsForPartial.length * totalEarlierDomains;
      if (workEstimate <= 200_000) {
        for (let k = 0; k < unshadowedKeywordsForPartial.length; k += 1) {
          const kwEntry = unshadowedKeywordsForPartial[k];
          for (let r = 0; r < earlierDomainsByRoute.length; r += 1) {
            const group = earlierDomainsByRoute[r];
            for (let d = 0; d < group.entries.length; d += 1) {
              if (group.entries[d].value.includes(kwEntry.value)) {
                recordPartialHit(kwEntry, group.entries[d]);
                break;
              }
            }
          }
        }
      } else {
        // Use multi-pattern Aho-Corasick for large workloads
        const acMulti = new AhoCorasickMulti(unshadowedKeywordsForPartial.map((e) => e.value));
        for (let r = 0; r < earlierDomainsByRoute.length; r += 1) {
          const group = earlierDomainsByRoute[r];
          const matchedForRoute = new Set<number>();
          for (let d = 0; d < group.entries.length; d += 1) {
            const domEntry = group.entries[d];
            acMulti.forEachMatch(domEntry.value, (kwIdx) => {
              if (!matchedForRoute.has(kwIdx)) {
                matchedForRoute.add(kwIdx);
                recordPartialHit(unshadowedKeywordsForPartial[kwIdx], domEntry);
              }
            });
            if (matchedForRoute.size === unshadowedKeywordsForPartial.length) break;
          }
        }
      }
    }

    // Check ROUTE_UNREACHABLE (Section 10.1.5)
    if (
      analyzableCount > 0 &&
      opaqueUnmatchedCount === 0 &&
      !hasOpaqueOrUncached &&
      changedResult && fullyCoveredByNonExceptionCount === analyzableCount
    ) {
      issues.push({
        severity: 'warning',
        code: 'ROUTE_UNREACHABLE',
        message: `分流「${route.name}」的所有可分析规则（共 ${analyzableCount} 条）已被上方分流完全覆盖，永远不会命中`,
        ref: { kind: 'route', id: route.id },
        target,
        fullCount: analyzableCount,
      });
    }

    // ---------- Phase 2: Insert this route's entries into indices ----------
    const routeDomainEntries: IndexedEntry[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!exactMap.has(entry.key)) {
        exactMap.set(entry.key, entry);
      }

      switch (entry.type) {
        case 'DOMAIN':
          if (!domainMap.has(entry.value)) {
            domainMap.set(entry.value, entry);
          }
          suffixTrie.insert(entry.value, entry, false);
          routeDomainEntries.push(entry);
          break;
        case 'DOMAIN-SUFFIX':
          suffixTrie.insert(entry.value, entry, true);
          routeDomainEntries.push(entry);
          break;
        case 'DOMAIN-KEYWORD':
          keywordIndex.insert(entry);
          break;
        case 'DOMAIN-WILDCARD': {
          const re = compileWildcardRegex(entry.value);
          if (re) wildcardIndex.push({ entry, regex: re });
          break;
        }
        case 'DOMAIN-REGEX': {
          const re = compileDomainRegex(entry.value);
          if (re) regexIndex.push({ entry, regex: re });
          break;
        }
        case 'IP-CIDR':
          if (entry.ipv4Range) {
            ipv4Table.insert(entry.ipv4Range.start, entry.ipv4Range.end, entry);
          }
          break;
        case 'IP-CIDR6':
          if (entry.ipv6Range) {
            ipv6Table.insert(entry.ipv6Range.start, entry.ipv6Range.end, entry);
          }
          break;
        default:
          break;
      }
    }

    if (routeDomainEntries.length > 0) {
      earlierDomainsByRoute.push({ routeId: route.id, entries: routeDomainEntries });
      totalEarlierDomains += routeDomainEntries.length;
    }
  }

  // ---------- Phase 3: Summarize Pairs & Classify Issues (Section 10.1.5 + 4.7) ----------
  const overlaps: RoutePairOverlap[] = [];

  for (const acc of pairMap.values()) {
    const fingerprint =
      acc.fullCount > 0 ? computeShadowFingerprint(acc.fullShadowedRaws, acc.earlierRoute.id) : '';

    const accepted =
      acc.fullCount > 0 &&
      Boolean(
        acc.lowerRoute.acceptedShadows?.some(
          (a) => a.byRouteId === acc.earlierRoute.id && a.fingerprint === (
            a.fingerprintRouteId ? computeShadowFingerprint(acc.fullShadowedRaws, a.fingerprintRouteId) : fingerprint
          ),
        ),
      );

    const expanded = acc.lowerRoute.exceptionOf && routeExpandedEntries.get(acc.lowerRoute.id);
    const summary: RoutePairOverlap = {
      ...(expanded && !expanded.hasOpaqueOrUncached && acc.fullCount > 0 &&
        acc.fullCount === expanded.entries.length && { coversEntireException: true }),
      ...(acc.coveredExceptionRules && { coveredExceptionRules: acc.coveredExceptionRules }),
      lowerRouteId: acc.lowerRoute.id,
      lowerRouteName: acc.lowerRoute.name,
      earlierRouteId: acc.earlierRoute.id,
      earlierRouteName: acc.earlierRoute.name,
      sameExit: acc.sameExit,
      sameDefault: acc.sameDefault,
      important: acc.important && acc.fullCount > 0 && !accepted && !acc.isException,
      isException: acc.isException,
      fullCount: acc.fullCount,
      partialCount: acc.partialCount,
      fullSamples: acc.fullSamples,
      partialSamples: acc.partialSamples,
      fingerprint,
      accepted,
    };
    overlaps.push(summary);

    // Section 4.7: Exception shadowing its parent route is expected — do NOT report as an issue
    if (acc.isException || acc.sameExit || (acc.lowerRoute.exceptionOf && acc.sameDefault)) {
      continue;
    }

    if (acc.fullCount > 0) {
      const message = summary.important
        ? `「${acc.lowerRoute.name}」中 ${acc.fullCount} 条被「${acc.earlierRoute.name}」放行，原应拦截`
        : `「${acc.lowerRoute.name}」中有 ${acc.fullCount} 条会先被「${acc.earlierRoute.name}」命中`;
      issues.push({
        severity: accepted || acc.sameDefault ? 'info' : 'warning',
        code: 'RULE_SHADOWED',
        message: message + (accepted ? '（有意为之）' : acc.sameDefault ? '。当前结果相同，切换线路后可能不同' : ''),
        important: summary.important,
        ref: { kind: 'route', id: acc.lowerRoute.id },
        target,
        byRouteId: acc.earlierRoute.id,
        byRouteName: acc.earlierRoute.name,
        fullCount: acc.fullCount,
        fingerprint,
        accepted,
        samples: acc.fullSamples,
      });
    }

    if (acc.partialCount > 0 && !acc.sameDefault) {
      issues.push({
        severity: 'info',
        code: 'RULE_PARTIAL_OVERLAP',
        message: `「${acc.lowerRoute.name}」中有 ${acc.partialCount} 条与上方分流「${acc.earlierRoute.name}」存在部分重叠`,
        ref: { kind: 'route', id: acc.lowerRoute.id },
        target,
        byRouteId: acc.earlierRoute.id,
        byRouteName: acc.earlierRoute.name,
        partialCount: acc.partialCount,
        samples: acc.partialSamples,
      });
    }
  }

  // ---------- Phase 4: Stale Exception Check (Section 4.7) ----------
  for (const route of enabledRoutes) {
    if (!route.exceptionOf) continue;
    const parentData = routeExpandedEntries.get(route.exceptionOf);
    if (!parentData || parentData.hasOpaqueOrUncached || parentData.entries.length === 0) {
      continue;
    }

    const parentEntries = parentData.entries;
    const parentExactSet = new Set<string>();
    for (let i = 0; i < parentEntries.length; i += 1) {
      parentExactSet.add(parentEntries[i].key);
    }

    for (const match of route.matches) {
      if (match.kind !== 'rule') continue;
      const typeUpper = normalizeRuleType(match.type);
      if (!isRuleTypeSupportedByTarget(typeUpper, target)) continue;
      const key = normalizeRuleKey(typeUpper, match.value);
      let stillPresent = parentExactSet.has(key);
      if (!stillPresent) {
        const candidate = { type: typeUpper, value: match.value };
        for (let i = 0; i < parentEntries.length; i += 1) {
          const p = parentEntries[i];
          if (covers({ type: p.type, value: p.value }, candidate) === 'full') {
            stillPresent = true;
            break;
          }
        }
      }
      if (!stillPresent) {
        const raw = `${typeUpper},${match.value}`;
        issues.push({
          severity: 'info',
          code: 'EXCEPTION_STALE',
          message: `规则集中已不再包含此条：${raw}`,
          ref: { kind: 'route', id: route.id },
          target,
          staleRaw: raw,
        });
      }
    }
  }

  if (unsupportedByRuleSet.length > 0) {
    const typeCounts = new Map<string, number>();
    const allLines: UnsupportedRuleLine[] = [];
    const breakdown: UnsupportedRuleSetBreakdown[] = [];
    let totalCount = 0;

    for (const item of unsupportedByRuleSet) {
      totalCount += item.lines.length;
      const typesForRs = new Set<string>();
      for (const u of item.lines) {
        typesForRs.add(u.type);
        typeCounts.set(u.type, (typeCounts.get(u.type) ?? 0) + 1);
        if (allLines.length < MAX_OVERLAP_SAMPLES) allLines.push(u);
      }
      breakdown.push({
        ruleSetId: item.ruleSetId,
        ruleSetName: item.ruleSetName,
        count: item.lines.length,
        types: [...typesForRs],
      });
    }

    const sortedTypes = [...typeCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([t]) => t);
    const typeLabel =
      sortedTypes.length <= 5 ? sortedTypes.join('、') : `${sortedTypes.slice(0, 5).join('、')} 等`;
    const targetLabel = target === 'shadowrocket' ? '小火箭' : 'Mihomo';
    const message =
      unsupportedByRuleSet.length === 1
        ? `规则集「${unsupportedByRuleSet[0].ruleSetName}」共 ${totalCount} 条 ${typeLabel} 规则在${targetLabel}里会被忽略`
        : `${unsupportedByRuleSet.length} 个规则集共 ${totalCount} 条 ${typeLabel} 规则在${targetLabel}里会被忽略`;

    issues.push({
      severity: 'warning',
      code: 'RULESET_UNSUPPORTED_LINES',
      message,
      ref:
        unsupportedByRuleSet.length === 1
          ? { kind: 'ruleset', id: unsupportedByRuleSet[0].ruleSetId }
          : { kind: 'project', id: project.id },
      target,
      unsupportedLines: allLines,
      unsupportedRuleSets: breakdown,
      lineCount: totalCount,
    });
  }

  return {
    target,
    issues,
    overlaps,
    ruleSets: ruleSetSummaries,
    entryStatuses,
    totalAnalyzedEntries,
  };
}

// ---------- Section 13.11 RuleSet Browser Helpers ----------

/**
 * Look up the analysis status for a single parsed line of a rule-set in a route.
 */
export function getRuleSetEntryStatus(
  result: AnalysisResult,
  routeId: string,
  ruleSetId: string,
  lineNumber: number,
  supported = true,
  unsupportedReason?: string,
): { status: RuleSetEntryStatusKind; override?: EntryOverrideStatus; unsupportedReason?: string } {
  if (!supported) {
    return { status: 'unsupported', unsupportedReason };
  }
  const lineMap = result.entryStatuses[`${routeId}\0${ruleSetId}`];
  const override = lineMap?.[lineNumber];
  if (override) {
    return { status: override.status, override };
  }
  return { status: 'effective' };
}

/**
 * Build the complete RuleSet Browser view for a rule-set inside a route (Section 13.11):
 * every line labeled `effective` | `shadowed` | `exception` | `unsupported`, plus summary counts.
 */
export function getRuleSetBrowserEntries(
  result: AnalysisResult,
  project: Project,
  routeId: string,
  ruleSetId: string,
  rawText: string,
  target: CompileTarget,
): { entries: RuleSetBrowserEntry[]; counts: RuleSetBrowserCounts; parsed: ParsedRuleSet } {
  const rs = project.settings.ruleSets.find((r) => r.id === ruleSetId);
  const url = rs ? resolveRuleSetTargetUrl(rs, target) : undefined;
  const parsed = parseRuleSet(rawText, {
    format: target === 'mihomo' && rs?.mihomo ? rs.mihomo.format : 'auto',
    behavior: target === 'mihomo' && rs?.mihomo ? rs.mihomo.behavior : undefined,
    target,
    url,
  });

  const lineMap = result.entryStatuses[`${routeId}\0${ruleSetId}`];
  const entries: RuleSetBrowserEntry[] = new Array(parsed.entries.length);
  const counts: RuleSetBrowserCounts = {
    total: parsed.entries.length,
    effective: 0,
    shadowed: 0,
    exception: 0,
    unsupported: 0,
  };

  for (let i = 0; i < parsed.entries.length; i += 1) {
    const line = parsed.entries[i];
    if (!line.supported) {
      counts.unsupported += 1;
      entries[i] = {
        lineNumber: line.lineNumber,
        raw: line.raw,
        type: line.type,
        value: line.value,
        status: 'unsupported',
        unsupportedReason: line.unsupportedReason,
      };
      continue;
    }

    const override = lineMap?.[line.lineNumber];
    if (override) {
      if (override.status === 'exception') {
        counts.exception += 1;
      } else {
        counts.shadowed += 1;
      }
      entries[i] = {
        lineNumber: line.lineNumber,
        raw: line.raw,
        type: line.type,
        value: line.value,
        status: override.status,
        byRouteId: override.byRouteId,
        byRouteName: override.byRouteName,
        byRaw: override.byRaw,
        bySource: override.bySource,
        overlapKind: override.overlapKind,
        sameExit: override.sameExit,
        exceptionTarget: override.exceptionTarget,
      };
    } else {
      counts.effective += 1;
      entries[i] = {
        lineNumber: line.lineNumber,
        raw: line.raw,
        type: line.type,
        value: line.value,
        status: 'effective',
      };
    }
  }

  return { entries, counts, parsed };
}

// ---------- Cache Key Helper (Section 10.1.4) ----------

/**
 * Compute deterministic cache key from route order/config + target + sha256 of each
 * referenced rule-set content (Section 10.1.4).
 */
export function computeAnalysisCacheKey(
  project: Project,
  target: CompileTarget,
  ruleSetContents: RuleSetContentMap = {},
): string {
  const ruleSetById = new Map<string, RuleSetEntry>();
  for (const rs of project.settings.ruleSets) {
    ruleSetById.set(rs.id, rs);
  }

  const referencedIds = new Set<string>();
  const routeParts = project.routes.map((r) => {
    for (const m of r.matches) {
      if (m.kind === 'ruleset') referencedIds.add(m.ruleSetId);
    }
    return {
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      matches: r.matches,
      target: r.target,
      acceptedShadows: r.acceptedShadows,
      exceptionOf: r.exceptionOf,
    };
  });

  const rsHashes: Record<string, string> = {};
  for (const id of [...referencedIds].sort()) {
    const rs = ruleSetById.get(id);
    if (!rs) {
      rsHashes[id] = 'missing-spec';
      continue;
    }
    const targetUrl = resolveRuleSetTargetUrl(rs, target) ?? '';
    const metaTag = `${rs.name}|${targetUrl}|${rs.pin?.ref ?? ''}|${
      target === 'mihomo' && rs.mihomo ? `${rs.mihomo.format}:${rs.mihomo.behavior}` : 'auto'
    }`;
    const content = lookupRuleSetContent(rs, target, ruleSetContents);
    if (!content) {
      const isMrs = (target === 'mihomo' && rs.mihomo?.format === 'mrs') || isMrsUrl(targetUrl);
      rsHashes[id] = `${metaTag}|${isMrs ? 'mrs' : 'uncached'}`;
    } else if (content.error) {
      rsHashes[id] = `${metaTag}|err:${content.error}`;
    } else if (content.sha256) {
      rsHashes[id] = `${metaTag}|${content.format ?? ''}|${content.behavior ?? ''}|${content.sha256}`;
    } else if (content.text !== undefined) {
      rsHashes[id] = `${metaTag}|${content.format ?? ''}|${content.behavior ?? ''}|${sha256Hex(content.text)}`;
    } else {
      rsHashes[id] = `${metaTag}|empty`;
    }
  }

  // Also include ACL4SSR CN preset content if present on shadowrocket
  if (target === 'shadowrocket' && Object.prototype.hasOwnProperty.call(ruleSetContents, CN_ACL4SSR_URL)) {
    const raw = ruleSetContents[CN_ACL4SSR_URL];
    const txt = typeof raw === 'string' ? raw : raw?.text;
    if (txt !== undefined) {
      rsHashes['__preset_cn__'] = typeof raw === 'object' && raw?.sha256 ? raw.sha256 : sha256Hex(txt);
    }
  }

  // Changing a select/fallback preference changes the impact of an overlap.
  const defaults = project.policies.map(p => [p.id, p.type, p.members[0]]);
  return sha256Hex(JSON.stringify({ target, routes: routeParts, defaults, rsHashes }));
}
