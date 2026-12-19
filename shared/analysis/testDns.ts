/// <reference types="vite/client" />
import type { MatchTraceResult } from '../types';
import { testRuleMatch } from '../matcher';
import { ipv6ToBigInt, isValidIpv4, isValidIpv6 } from '../shadowrocket-spec';
import type { TesterContext } from './tester';

export type ResolveTestHost = (host: string, retry?: boolean) => Promise<{ ips: string[] }>;

export function isPublicTestHost(host: string) {
  const name = host.toLowerCase().replace(/\.$/, '');
  return name.length <= 253 && name.includes('.') &&
    !/(?:^|\.)(?:local|localhost|internal|intranet|lan|home|arpa|corp|test|invalid|onion|localdomain)$/.test(name) &&
    /^[a-z]/.test(name.split('.').at(-1)!) &&
    name.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
}

export function dnsReason(ctx: TesterContext, hit: MatchTraceResult) {
  if (hit.queryType !== 'domain') return;
  const note = hit.uncertainRules?.find(r => r.needsDns);
  if (!note) return;
  const meta = ctx.ruleMetas[note.index - 1];
  const source = meta?.ruleSetName ? '「' + meta.ruleSetName + '」规则集' : '「' + (meta?.routeName || '分流') + '」';
  return '上面的' + source + '里有 IP 规则，需要知道 IP 才能确定';
}
export const needsGeoLookup = (hit: MatchTraceResult) =>
  Boolean(hit.uncertainRules?.some(r => r.reason.startsWith('GEOIP')));

// @ip-location-db/asn-country (CC0), including statistics © NRO (https://www.nro.net/, CC BY 4.0).
// Load only the requested family when GEOIP is encountered. Binary search on byte offsets
// avoids allocating hundreds of thousands of arrays/BigInts on the UI thread.
export async function countryForIp(ip: string): Promise<string | undefined> {
  const v4 = isValidIpv4(ip);
  const value = v4 ? BigInt(ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0)) : ipv6ToBigInt(ip);
  if (value === null) return;
  const { default: csv } = v4
    ? await import('@ip-location-db/asn-country/asn-country-ipv4-num.csv?raw')
    : await import('@ip-location-db/asn-country/asn-country-ipv6-num.csv?raw');
  let lo = 0, hi = csv.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const start = mid === 0 ? 0 : csv.lastIndexOf('\n', mid - 1) + 1;
    const newline = csv.indexOf('\n', mid);
    const end = newline < 0 ? csv.length : newline;
    const [min, max, country] = csv.slice(start, end).trim().split(',');
    if (value < BigInt(min)) hi = start;
    else if (value > BigInt(max)) lo = end + 1;
    else return country;
  }
}

export async function testWithDns(
  ctx: TesterContext, raw: string, resolve: ResolveTestHost,
  options: { retry?: boolean; includeShadowed?: boolean; initial?: MatchTraceResult } = {},
): Promise<{ hit: MatchTraceResult; dnsError?: string; dnsReason?: string }> {
  const test = (ips?: string[], countries?: Record<string, string>) =>
    testRuleMatch(ctx.parsedConfig, raw, ctx.lineCache, {}, ips, options.includeShadowed, countries);
  let hit = options.initial ?? test();
  const reason = dnsReason(ctx, hit);
  if (reason) {
    try {
      if (!isPublicTestHost(hit.query)) throw new Error();
      const records = await resolve(hit.query, options.retry);
      const ips = [...new Set(records.ips.filter(ip => isValidIpv4(ip) || isValidIpv6(ip)))];
      if (!ips.length) throw new Error();
      hit = test(ips);
    } catch {
      return { hit, dnsError: '无法解析，结果可能不同', dnsReason: reason };
    }
  }
  if (needsGeoLookup(hit)) {
    const countries: Record<string, string> = {};
    await Promise.all((hit.resolvedIps ?? [hit.query]).map(async ip => {
      const code = await countryForIp(ip).catch(() => undefined);
      if (code) countries[ip] = code;
    }));
    hit = test(hit.resolvedIps, countries);
  }
  return { hit };
}
