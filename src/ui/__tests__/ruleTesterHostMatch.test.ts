import { describe, expect, it } from 'vitest';
import { testRuleMatch } from '@shared/matcher';
import { parseShadowrocketConf } from '@shared/parser';
import {
  extractNormalizedDomainHost,
  getReusableDnsIps,
  matchesDnsResultHost,
  type DnsLookupState,
} from '../RuleTesterPanel';

describe('RuleTesterPanel DNS host matching', () => {
  const cachedExample: DnsLookupState = {
    host: 'example.com',
    ips: ['1.2.3.4'],
  };

  it('reuses cached IPs for exact normalized domain matches (case, trailing dot, URL)', () => {
    expect(extractNormalizedDomainHost('EXAMPLE.COM.')).toBe('example.com');
    expect(extractNormalizedDomainHost('https://Example.COM:443/path?a=1#frag')).toBe('example.com');
    expect(extractNormalizedDomainHost('http://user:pass@example.com/foo')).toBe('example.com');

    expect(getReusableDnsIps('example.com', cachedExample)).toEqual(['1.2.3.4']);
    expect(getReusableDnsIps('EXAMPLE.COM.', cachedExample)).toEqual(['1.2.3.4']);
    expect(getReusableDnsIps('https://example.com:8443/some/path', cachedExample)).toEqual([
      '1.2.3.4',
    ]);
    expect(getReusableDnsIps('http://user@example.com/a', cachedExample)).toEqual(['1.2.3.4']);
    expect(
      getReusableDnsIps('example.com', { host: 'EXAMPLE.COM.', ips: ['1.2.3.4'] }),
    ).toEqual(['1.2.3.4']);
  });

  it('never reuses cached IPs for substring, suffix, path, query, or IP-literal queries', () => {
    const nonMatchingQueries = [
      'notexample.com',
      'sub.example.com',
      'example.com.evil.org',
      'https://evil.com/example.com',
      'https://evil.com/?next=example.com',
      'https://evil.com/#example.com',
      'https://example.com@evil.com/',
      '1.2.3.4',
      '2001:db8::1',
      '',
      '   ',
    ];

    for (const q of nonMatchingQueries) {
      expect(matchesDnsResultHost(q, cachedExample), `query="${q}"`).toBe(false);
      expect(getReusableDnsIps(q, cachedExample), `query="${q}"`).toBeUndefined();
    }
  });

  it('returns undefined when DNS lookup errored or returned no IPs', () => {
    expect(
      getReusableDnsIps('example.com', { host: 'example.com', ips: [], error: 'NXDOMAIN' }),
    ).toBeUndefined();
    expect(
      getReusableDnsIps('example.com', { host: 'example.com', ips: [] }),
    ).toBeUndefined();
    expect(getReusableDnsIps('example.com', null)).toBeUndefined();
    // Error notices still show only for the exact matching host
    expect(
      matchesDnsResultHost('example.com', { host: 'example.com', ips: [], error: 'NXDOMAIN' }),
    ).toBe(true);
    expect(
      matchesDnsResultHost('notexample.com', { host: 'example.com', ips: [], error: 'NXDOMAIN' }),
    ).toBe(false);
  });

  it('prevents notexample.com or evil.com/example.com from matching IP-CIDR via cached example.com IPs', () => {
    const parsed = parseShadowrocketConf(
      ['[Rule]', 'IP-CIDR,1.2.3.0/24,DIRECT', 'FINAL,PROXY'].join('\n'),
    );

    const exactHit = testRuleMatch(
      parsed,
      'https://EXAMPLE.COM/page',
      {},
      {},
      getReusableDnsIps('https://EXAMPLE.COM/page', cachedExample),
    );
    expect(exactHit.matchedRuleSummary).toContain('IP-CIDR,1.2.3.0/24');

    const superstringMiss = testRuleMatch(
      parsed,
      'notexample.com',
      {},
      {},
      getReusableDnsIps('notexample.com', cachedExample),
    );
    expect(superstringMiss.matchedRuleSummary).toContain('FINAL');

    const pathLeakMiss = testRuleMatch(
      parsed,
      'https://evil.com/example.com',
      {},
      {},
      getReusableDnsIps('https://evil.com/example.com', cachedExample),
    );
    expect(pathLeakMiss.matchedRuleSummary).toContain('FINAL');
  });
});
