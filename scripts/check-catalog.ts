#!/usr/bin/env npx tsx
/**
 * Verifies every entry in GITHUB_RULESET_CATALOG that declares `mihomo` metadata:
 *  - HTTP GET with 10s timeout (concurrent pool)
 *  - HTTP 200 OK
 *  - For `format: 'yaml'`: contains `payload:` and non-empty YAML list items
 *  - Verifies detected payload behavior (classical / domain / ipcidr) matches declared `mihomo.behavior`
 *
 * Usage: npx tsx scripts/check-catalog.ts
 * Exits with code 0 if all checked entries pass, non-zero otherwise.
 */

import { GITHUB_RULESET_CATALOG } from '../shared/github-catalog';
import type { CatalogRuleSet } from '../shared/types';

type DeclaredBehavior = NonNullable<CatalogRuleSet['mihomo']>['behavior'];
type DetectedBehavior = DeclaredBehavior | 'mixed' | 'empty' | 'unknown';

interface CheckResult {
  id: string;
  name: string;
  url: string;
  format: string;
  declaredBehavior: DeclaredBehavior;
  detectedBehavior: DetectedBehavior;
  statusCode?: number;
  itemCount: number;
  durationMs: number;
  ok: boolean;
  reason?: string;
}

const TIMEOUT_MS = 10_000;
const CONCURRENCY = 6;

const CLASSICAL_RULE_RE = /^[A-Z][A-Z0-9-]+,/;
const IPV4_CIDR_RE = /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/;
const IPV6_CIDR_RE = /^[0-9a-fA-F:]+:[0-9a-fA-F:]*\/\d{1,3}$/;

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    return s.slice(1, -1).trim();
  }
  // Strip unquoted trailing inline comment (e.g. `DOMAIN,example.com # comment`)
  const hashIdx = s.indexOf(' #');
  return (hashIdx >= 0 ? s.slice(0, hashIdx) : s).trim();
}

function classifyItems(items: string[]): {
  detected: DetectedBehavior;
  counts: { classical: number; ipcidr: number; domain: number };
} {
  if (items.length === 0) {
    return { detected: 'empty', counts: { classical: 0, ipcidr: 0, domain: 0 } };
  }

  let classical = 0;
  let ipcidr = 0;
  let domain = 0;

  for (const item of items) {
    if (CLASSICAL_RULE_RE.test(item)) {
      classical++;
    } else if (IPV4_CIDR_RE.test(item) || IPV6_CIDR_RE.test(item)) {
      ipcidr++;
    } else if (!item.includes(',')) {
      domain++;
    } else {
      classical++;
    }
  }

  let detected: DetectedBehavior;
  if (classical > 0 && domain === 0 && ipcidr === 0) {
    detected = 'classical';
  } else if (ipcidr > 0 && classical === 0 && domain === 0) {
    detected = 'ipcidr';
  } else if (domain > 0 && classical === 0 && ipcidr === 0) {
    detected = 'domain';
  } else {
    detected = 'mixed';
  }

  return { detected, counts: { classical, ipcidr, domain } };
}

function extractYamlPayloadItems(body: string): { hasPayloadKey: boolean; items: string[] } {
  const lines = body.split(/\r?\n/);
  let inPayload = false;
  let hasPayloadKey = false;
  const items: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (!inPayload) {
      if (/^payload\s*:/.test(rawLine)) {
        hasPayloadKey = true;
        inPayload = true;
      }
      continue;
    }

    // Stop if another top-level YAML key starts (column 0, not starting with '-' or whitespace)
    if (!/^\s/.test(rawLine) && !rawLine.startsWith('-')) {
      break;
    }

    const match = rawLine.match(/^\s*-\s+(.+)$/);
    if (match) {
      const val = stripQuotes(match[1]);
      if (val) items.push(val);
    }
  }

  return { hasPayloadKey, items };
}

function extractTextItems(body: string): string[] {
  const items: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith(';')) {
      continue;
    }
    items.push(stripQuotes(trimmed));
  }
  return items;
}

async function checkEntry(entry: CatalogRuleSet): Promise<CheckResult> {
  const mihomo = entry.mihomo!;
  const started = Date.now();

  try {
    const res = await fetch(mihomo.url, {
      method: 'GET',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': 'rocket-studio-catalog-check/1.0' },
    });

    const durationMs = Date.now() - started;

    if (res.status !== 200) {
      return {
        id: entry.id,
        name: entry.name,
        url: mihomo.url,
        format: mihomo.format,
        declaredBehavior: mihomo.behavior,
        detectedBehavior: 'unknown',
        statusCode: res.status,
        itemCount: 0,
        durationMs,
        ok: false,
        reason: `HTTP ${res.status}`,
      };
    }

    if (mihomo.format === 'mrs') {
      const buf = await res.arrayBuffer();
      const ok = buf.byteLength > 0;
      return {
        id: entry.id,
        name: entry.name,
        url: mihomo.url,
        format: mihomo.format,
        declaredBehavior: mihomo.behavior,
        detectedBehavior: mihomo.behavior,
        statusCode: res.status,
        itemCount: buf.byteLength,
        durationMs: Date.now() - started,
        ok,
        reason: ok ? undefined : 'empty mrs binary',
      };
    }

    const body = await res.text();
    const totalMs = Date.now() - started;

    if (mihomo.format === 'yaml') {
      const { hasPayloadKey, items } = extractYamlPayloadItems(body);
      if (!hasPayloadKey) {
        return {
          id: entry.id,
          name: entry.name,
          url: mihomo.url,
          format: mihomo.format,
          declaredBehavior: mihomo.behavior,
          detectedBehavior: 'unknown',
          statusCode: res.status,
          itemCount: 0,
          durationMs: totalMs,
          ok: false,
          reason: 'missing `payload:` key',
        };
      }
      if (items.length === 0) {
        return {
          id: entry.id,
          name: entry.name,
          url: mihomo.url,
          format: mihomo.format,
          declaredBehavior: mihomo.behavior,
          detectedBehavior: 'empty',
          statusCode: res.status,
          itemCount: 0,
          durationMs: totalMs,
          ok: false,
          reason: 'empty payload list',
        };
      }

      const { detected, counts } = classifyItems(items);
      const behaviorOk = detected === mihomo.behavior;
      if (!behaviorOk) {
        return {
          id: entry.id,
          name: entry.name,
          url: mihomo.url,
          format: mihomo.format,
          declaredBehavior: mihomo.behavior,
          detectedBehavior: detected,
          statusCode: res.status,
          itemCount: items.length,
          durationMs: totalMs,
          ok: false,
          reason: `behavior mismatch (declared=${mihomo.behavior}, detected=${detected}, c=${counts.classical}/d=${counts.domain}/ip=${counts.ipcidr})`,
        };
      }

      // Detect blackmatrix7 partial-split files where `# TOTAL: N` far exceeds payload count
      // (meaning DOMAIN/DOMAIN-SUFFIX entries were split into `*_Domain.yaml` and `*_Classical.yaml` should be used).
      const totalHeader = body.match(/^#\s*TOTAL:\s*(\d+)/m);
      if (totalHeader) {
        const expectedTotal = Number(totalHeader[1]);
        if (expectedTotal > 0 && items.length < expectedTotal) {
          return {
            id: entry.id,
            name: entry.name,
            url: mihomo.url,
            format: mihomo.format,
            declaredBehavior: mihomo.behavior,
            detectedBehavior: detected,
            statusCode: res.status,
            itemCount: items.length,
            durationMs: totalMs,
            ok: false,
            reason: `partial split payload (${items.length}/${expectedTotal} rules; use *_Classical.yaml)`,
          };
        }
      }

      return {
        id: entry.id,
        name: entry.name,
        url: mihomo.url,
        format: mihomo.format,
        declaredBehavior: mihomo.behavior,
        detectedBehavior: detected,
        statusCode: res.status,
        itemCount: items.length,
        durationMs: totalMs,
        ok: true,
      };
    }

    // format === 'text'
    if (/^\s*<!doctype\s+html|^\s*<html/i.test(body)) {
      return {
        id: entry.id,
        name: entry.name,
        url: mihomo.url,
        format: mihomo.format,
        declaredBehavior: mihomo.behavior,
        detectedBehavior: 'unknown',
        statusCode: res.status,
        itemCount: 0,
        durationMs: totalMs,
        ok: false,
        reason: 'HTML response instead of text rules',
      };
    }

    const items = extractTextItems(body);
    if (items.length === 0) {
      return {
        id: entry.id,
        name: entry.name,
        url: mihomo.url,
        format: mihomo.format,
        declaredBehavior: mihomo.behavior,
        detectedBehavior: 'empty',
        statusCode: res.status,
        itemCount: 0,
        durationMs: totalMs,
        ok: false,
        reason: 'empty text ruleset',
      };
    }

    const { detected, counts } = classifyItems(items);
    const behaviorOk = detected === mihomo.behavior;
    return {
      id: entry.id,
      name: entry.name,
      url: mihomo.url,
      format: mihomo.format,
      declaredBehavior: mihomo.behavior,
      detectedBehavior: detected,
      statusCode: res.status,
      itemCount: items.length,
      durationMs: totalMs,
      ok: behaviorOk,
      reason: behaviorOk
        ? undefined
        : `behavior mismatch (declared=${mihomo.behavior}, detected=${detected}, c=${counts.classical}/d=${counts.domain}/ip=${counts.ipcidr})`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: entry.id,
      name: entry.name,
      url: mihomo.url,
      format: mihomo.format,
      declaredBehavior: mihomo.behavior,
      detectedBehavior: 'unknown',
      itemCount: 0,
      durationMs: Date.now() - started,
      ok: false,
      reason: `fetch error: ${message}`,
    };
  }
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function loop() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => loop());
  await Promise.all(workers);
  return results;
}

function pad(str: string, width: number): string {
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

async function main() {
  const withMihomo = GITHUB_RULESET_CATALOG.filter((e) => e.mihomo);
  const withoutMihomo = GITHUB_RULESET_CATALOG.filter((e) => !e.mihomo);

  console.log(
    `Checking ${withMihomo.length} Mihomo catalog URLs (total catalog: ${GITHUB_RULESET_CATALOG.length}, without mihomo: ${withoutMihomo.length})...\n`,
  );

  const results = await runPool(withMihomo, CONCURRENCY, checkEntry);

  const headers = ['STATUS', 'ID', 'HTTP', 'FMT', 'DECLARED', 'DETECTED', 'ITEMS', 'MS', 'DETAIL'];
  const rows = results.map((r) => [
    r.ok ? 'PASS' : 'FAIL',
    r.id,
    r.statusCode !== undefined ? String(r.statusCode) : '-',
    r.format,
    r.declaredBehavior,
    r.detectedBehavior,
    String(r.itemCount),
    `${r.durationMs}ms`,
    r.reason ?? '',
  ]);

  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const formatRow = (cols: string[]) => cols.map((c, i) => pad(c, widths[i])).join('  ');

  console.log(formatRow(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    console.log(formatRow(row));
  }

  const passed = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  console.log(
    `\nSummary: ${passed.length}/${results.length} passed, ${failed.length} failed` +
      (withoutMihomo.length > 0
        ? ` (${withoutMihomo.length} entries without mihomo: ${withoutMihomo.map((e) => e.id).join(', ')})`
        : ''),
  );

  if (failed.length > 0) {
    console.error('\nFailed entries:');
    for (const f of failed) {
      console.error(`  - ${f.id}: ${f.reason} (${f.url})`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
