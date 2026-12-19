import { describe, expect, it } from 'vitest';
import { failedCache, lastSuccessAt, refreshedCache } from '../subscription/cache';
import { parseFetchedSubscription } from '../subscription/parse';

const first = '2026-01-01T00:00:00Z';
const second = '2026-01-02T00:00:00Z';

describe('subscription refresh metadata', () => {
  it('does not infer a successful fetch from imported names or from an initial failure', () => {
    const legacy = { nodes: [{ name: 'HK', type: 'unknown' }], fetchedAt: first, error: 'HTTP 403' };
    expect(lastSuccessAt(legacy)).toBeNull();
    expect(failedCache(legacy, 'HTTP 403', second)).toMatchObject({
      nodes: legacy.nodes, lastSuccessAt: null, fetchedAt: second,
    });
    expect(failedCache(undefined, 'HTTP 403', second).lastSuccessAt).toBeNull();
  });

  it('keeps a previous success and its protocols on repeated failures until the next success', () => {
    const nodes = parseFetchedSubscription('proxies:\n  - {name: HK, type: Trojan}\n  - {name: JP, protocol: hy2}');
    expect(nodes.map((n) => n.type)).toEqual(['trojan', 'hysteria2']);
    const ok = refreshedCache(nodes, undefined, first);
    const retry = failedCache(failedCache(ok, 'HTTP 403'), 'HTTP 403', second);
    expect(retry).toEqual({ ...ok, fetchedAt: second, lastSuccessAt: first, error: 'HTTP 403' });
    expect(lastSuccessAt({ nodes, fetchedAt: first, error: 'HTTP 403' })).toBe(first);
    const next = refreshedCache(parseFetchedSubscription('trojan://example@host.invalid:443#HK'), undefined, second);
    expect(next.nodes[0].type).toBe('trojan');
    expect(lastSuccessAt(next)).toBe(second);
    expect(next.error).toBeUndefined();
  });

  it.each(['', '<html>Forbidden</html>', 'proxies: []', 'HK 01\nTW 02'])('rejects unusable responses (%s)', (text) => {
    expect(() => parseFetchedSubscription(text)).toThrow();
  });
});
