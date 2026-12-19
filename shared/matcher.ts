import { compileDomainRegex, compileWildcardRegex } from './analysis/covers';
import { isMrsUrl } from './analysis/ruleset-parse';
import {
  compileShadowrocketRegex,
  ipv6InCidr,
  isValidIpv4,
  isValidIpv4Cidr,
  isValidIpv6,
  isValidIpv6Cidr,
} from './shadowrocket-spec';
import { splitRuleArgs } from './parser';
import type {
  MatchTraceResult,
  UncertainRuleNote,
  ShadowedRuleMatch,
  NodePoolItem,
  PolicyExitEstimate,
  ProxyGroup,
  ShadowrocketConfig,
} from './types';

function ipv4ToInt(ip: string): number {
  return ip
    .split('.')
    .reduce((acc, part) => ((acc << 8) | (Number(part) & 0xff)) >>> 0, 0);
}

function matchIpv4Cidr(ip: string, cidr: string): boolean {
  const [net, prefixStr] = cidr.split('/');
  if (!net || prefixStr === undefined || !isValidIpv4(net) || !/^\d{1,2}$/.test(prefixStr)) {
    return false;
  }
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(net) & mask);
}

function findMatchedNodesForGroup(group: ProxyGroup, nodePool: NodePoolItem[]): NodePoolItem[] {
  if (!group.policyRegexFilter || !group.policyRegexFilter.trim()) return [];
  try {
    const re = compileShadowrocketRegex(group.policyRegexFilter);
    return nodePool.filter((n) => re.test(n.name));
  } catch {
    return [];
  }
}

/**
 * Resolve full exit path through Shadowrocket [Proxy Group] topology
 * with explicit estimation tags ("预估" for url-test/select, "主用 + N 备用" for fallback)
 * and node landing/entry IP separation.
 */
export function estimatePolicyExit(
  config: ShadowrocketConfig,
  policyName: string,
  serverIpCache: Record<string, string> = {},
): PolicyExitEstimate {
  const trimmed = policyName.trim();
  const upper = trimmed.toUpperCase();

  if (upper === 'DIRECT') {
    return { kind: 'direct', policyChain: ['DIRECT'] };
  }
  if (upper.startsWith('REJECT')) {
    return { kind: 'reject', policyChain: [trimmed] };
  }
  if (upper === 'PROXY') {
    return { kind: 'current-proxy', policyChain: ['PROXY'] };
  }

  const groupByUpper = new Map<string, ProxyGroup>();
  for (const g of config.proxyGroups) {
    if (g.enabled) groupByUpper.set(g.name.toUpperCase(), g);
  }

  const nodeByUpper = new Map<string, NodePoolItem>();
  for (const n of config.nodePool) {
    nodeByUpper.set(n.name.toUpperCase(), n);
  }

  const chain: string[] = [trimmed];
  const visited = new Set<string>([upper]);
  let currentName = trimmed;
  let modeTag: string | undefined;
  let backupCount: number | undefined;
  let backupNodes: string[] | undefined;

  for (let depth = 0; depth < 12; depth += 1) {
    const curUpper = currentName.toUpperCase();
    if (curUpper === 'DIRECT') {
      return { kind: 'direct', policyChain: chain, modeTag };
    }
    if (curUpper.startsWith('REJECT')) {
      return { kind: 'reject', policyChain: chain, modeTag };
    }
    if (curUpper === 'PROXY') {
      return { kind: 'current-proxy', policyChain: chain, modeTag };
    }

    const g = groupByUpper.get(curUpper);
    if (!g) {
      // Terminal node (or unknown target)
      const node = nodeByUpper.get(curUpper);
      if (node) {
        const entryIp =
          node.resolvedServerIp ||
          (node.server && (isValidIpv4(node.server) || isValidIpv6(node.server))
            ? node.server
            : node.server
              ? serverIpCache[node.server.toLowerCase()]
              : undefined);
        return {
          kind: 'node',
          policyChain: chain,
          finalNodeName: node.name,
          finalNode: node,
          modeTag,
          backupCount,
          backupNodes,
          landingIp: node.exitIp,
          landingLabel: node.exitLabel,
          entryIp,
          entryServer: node.server,
        };
      }
      // Check if it was listed as a member in some group (known node without extra metadata)
      const isKnownMember = config.proxyGroups.some((pg) =>
        pg.members.some((m) => m.toUpperCase() === curUpper),
      );
      return {
        kind: isKnownMember ? 'node' : 'unknown',
        policyChain: chain,
        finalNodeName: isKnownMember ? currentName : undefined,
        modeTag,
        backupCount,
        backupNodes,
      };
    }

    // Build ordered candidate list for this Proxy Group
    const regexMatched = findMatchedNodesForGroup(g, config.nodePool).map((n) => n.name);
    const candidates = [...g.members, ...regexMatched.filter((rn) => !g.members.includes(rn))];

    if (g.type === 'fallback') {
      const backups = candidates.slice(1);
      backupCount = backups.length;
      backupNodes = backups;
      modeTag = backups.length > 0 ? `主用 + ${backups.length} 备用` : '主用';
    } else if (!modeTag) {
      modeTag = '预估';
    }

    // Choose next hop
    let next: string | undefined;
    if (g.type === 'select' && g.policySelectName) {
      next = g.policySelectName;
    } else {
      next = candidates[0];
    }

    if (!next) {
      return {
        kind: 'group-dynamic',
        policyChain: g.policyRegexFilter
          ? [...chain, `正则/${g.policyRegexFilter}/`]
          : chain,
        modeTag: modeTag || '预估',
      };
    }

    chain.push(next);
    const nextUpper = next.toUpperCase();
    if (visited.has(nextUpper)) {
      chain.push('(循环)');
      return { kind: 'unknown', policyChain: chain, modeTag };
    }
    visited.add(nextUpper);
    currentName = next;
  }

  return { kind: 'unknown', policyChain: chain, modeTag };
}

export function resolvePolicyChain(config: ShadowrocketConfig, policyName: string): string[] {
  return estimatePolicyExit(config, policyName).policyChain;
}

// ---------------------------------------------------------------------------
// Rule tester
// ---------------------------------------------------------------------------

type QueryType = 'domain' | 'ipv4' | 'ipv6';

interface ParsedQuery {
  host: string;
  type: QueryType;
  port?: number;
  /** Candidate full URLs for URL-REGEX (with the scheme the user typed, or both http/https) */
  urls: string[];
}

export function parseTestQuery(raw: string): ParsedQuery {
  const input = raw.trim();
  const schemeMatch = input.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : undefined;
  const rest = schemeMatch ? input.slice(schemeMatch[0].length) : input;
  let authority = rest.split(/[/?#]/)[0];
  if (authority.includes('@')) authority = authority.slice(authority.lastIndexOf('@') + 1);

  let host = authority;
  let port: number | undefined;
  const bracket = authority.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/);
  if (bracket) {
    host = bracket[1];
    if (bracket[2]) {
      const p = Number(bracket[2]);
      if (p >= 1 && p <= 65535) port = p;
    }
  } else if (!isValidIpv6(authority)) {
    const idx = authority.lastIndexOf(':');
    if (idx > 0 && /^\d{1,5}$/.test(authority.slice(idx + 1))) {
      const p = Number(authority.slice(idx + 1));
      if (p >= 1 && p <= 65535) {
        host = authority.slice(0, idx);
        port = p;
      }
    }
  }
  host = host.toLowerCase().replace(/\.+$/, '');
  if (port === undefined) {
    if (scheme === 'https') port = 443;
    else if (scheme === 'http') port = 80;
  }

  const type: QueryType = isValidIpv4(host) ? 'ipv4' : isValidIpv6(host) ? 'ipv6' : 'domain';
  const urls = scheme ? [input] : [`http://${rest}`, `https://${rest}`];
  return { host, type, port, urls };
}

type Verdict =
  | { result: 'match'; insideLine?: string }
  | { result: 'no' }
  | { result: 'unknown'; reason: string; needsDns?: boolean };

const MATCH: Verdict = { result: 'match' };
const NO: Verdict = { result: 'no' };
const unknown = (reason: string, needsDns = false): Verdict => ({ result: 'unknown', reason, needsDns });

function ipInCidr(ip: string, cidr: string): boolean {
  if (isValidIpv4(ip)) return matchIpv4Cidr(ip, cidr);
  if (isValidIpv6(ip)) return ipv6InCidr(ip, cidr);
  return false;
}

function portInRange(port: number, spec: string): boolean {
  const m = spec.trim().match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
  if (!m) return false;
  const lo = Number(m[1]);
  const hi = m[2] ? Number(m[2]) : lo;
  return port >= lo && port <= hi;
}

interface EvalContext {
  query: ParsedQuery;
  /** IPs of the queried domain; undefined = DNS not resolved yet */
  resolvedIps?: string[];
  countries?: Record<string, string>;
  ruleSetLineCache: Record<string, string[]>;
}

function evaluateCondition(
  typeUpper: string,
  value: string,
  options: string[],
  ctx: EvalContext,
  depth = 0,
): Verdict {
  const { query } = ctx;
  const v = value.trim();
  const noResolve = options.some((o) => o.trim().toLowerCase() === 'no-resolve');

  switch (typeUpper) {
    case 'DOMAIN': {
      if (query.type !== 'domain' || !query.host) return NO;
      const target = v.toLowerCase().replace(/\.+$/, '');
      return target.length > 0 && query.host === target ? MATCH : NO;
    }
    case 'DOMAIN-SUFFIX': {
      if (query.type !== 'domain' || !query.host) return NO;
      const suffix = v.toLowerCase().replace(/^\+?\./, '').replace(/\.+$/, '');
      if (!suffix) return NO;
      return query.host === suffix || query.host.endsWith(`.${suffix}`) ? MATCH : NO;
    }
    case 'DOMAIN-KEYWORD': {
      if (query.type !== 'domain' || !query.host) return NO;
      const kw = v.toLowerCase();
      return kw.length > 0 && query.host.includes(kw) ? MATCH : NO;
    }
    case 'DOMAIN-WILDCARD': {
      if (query.type !== 'domain' || !query.host) return NO;
      const re = compileWildcardRegex(v);
      return re && re.test(query.host) ? MATCH : NO;
    }

    case 'IP-CIDR':
    case 'IP-CIDR6': {
      if (query.type !== 'domain') return ipInCidr(query.host, v) ? MATCH : NO;
      if (noResolve) return NO;
      if (!ctx.resolvedIps) return unknown('需要解析域名才能判断 IP 规则。', true);
      return ctx.resolvedIps.some((ip) => ipInCidr(ip, v)) ? MATCH : NO;
    }

    case 'GEOIP': {
      if (query.type === 'domain' && noResolve) return NO;
      const ips = query.type === 'domain' ? ctx.resolvedIps : [query.host];
      if (!ips?.length) return unknown('GEOIP 需要先解析域名', true);
      const codes = ips.map(ip => ctx.countries?.[ip]);
      if (codes.some(code => code && code === v.toUpperCase())) return MATCH;
      if (/^[A-Za-z]{2}$/.test(v) && codes.every(Boolean)) return NO;
      return unknown('GEOIP 缺少地区数据');
    }
    case 'IP-ASN': {
      if (query.type === 'domain' && noResolve) return NO;
      return unknown(`${typeUpper} 依赖 GeoIP/ASN 数据库，本地无法判断`);
    }

    case 'DOMAIN-REGEX': {
      // Only Mihomo stacks carry it (the tester's Mihomo view and Mihomo rule sets).
      if (query.type !== 'domain' || !query.host) return NO;
      const re = compileDomainRegex(v);
      return re && re.test(query.host) ? MATCH : NO;
    }

    case 'URL-REGEX': {
      try {
        const re = compileShadowrocketRegex(v);
        return query.urls.some((u) => re.test(u)) ? MATCH : NO;
      } catch {
        return NO;
      }
    }

    case 'DEST-PORT':
    case 'DST-PORT':
      if (query.port === undefined) return unknown('请带上端口或协议，例如 example.com:443 或 https://example.com。');
      return portInRange(query.port, v) ? MATCH : NO;

    case 'USER-AGENT':
    case 'PROTOCOL':
    case 'IN-PORT':
    case 'SRC-IP':
    case 'SCRIPT':
      return unknown(`${typeUpper} 取决于实际发起连接的 App / 设备，本地无法判断`);

    case 'AND':
    case 'OR':
    case 'NOT': {
      if (depth > 8) return unknown('复合规则嵌套过深');
      const inner = v.replace(/^\(/, '').replace(/\)$/, '').trim();
      const rawParts =
        typeUpper === 'NOT' && !inner.startsWith('(')
          ? inner
            ? [inner]
            : []
          : splitRuleArgs(inner)
              .map((part) => part.trim().replace(/^\(/, '').replace(/\)$/, ''))
              .filter(Boolean);
      const subs = rawParts.map((part) => {
        const args = splitRuleArgs(part);
        return evaluateCondition(
          (args[0] || '').toUpperCase(),
          args[1] || '',
          args.slice(2),
          ctx,
          depth + 1,
        );
      });
      if (subs.length === 0) return unknown('复合规则缺少子条件');
      const firstUnknown = subs.find((r) => r.result === 'unknown') as
        | Extract<Verdict, { result: 'unknown' }>
        | undefined;
      if (typeUpper === 'NOT') {
        const r = subs[0];
        if (r.result === 'unknown') return r;
        return r.result === 'match' ? NO : MATCH;
      }
      if (typeUpper === 'AND') {
        if (subs.some((r) => r.result === 'no')) return NO;
        return firstUnknown ?? MATCH;
      }
      if (subs.some((r) => r.result === 'match')) return MATCH;
      return firstUnknown ?? NO;
    }

    case 'RULE-SET':
    case 'DOMAIN-SET': {
      const lines = ctx.ruleSetLineCache[v];
      if (!lines) {
        return isMrsUrl(v)
          ? unknown('二进制 .mrs 规则集无法在本地判断')
          : unknown('尚未下载此规则集。请在「规则集」中下载后再测试。');
      }
      let pending: Verdict | undefined;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('//')) continue;
        let verdict: Verdict;
        if (typeUpper === 'DOMAIN-SET' || !line.includes(',')) {
          if (typeUpper !== 'DOMAIN-SET' && isValidIpv4Cidr(line)) {
            verdict = evaluateCondition('IP-CIDR', line, options, ctx, depth + 1);
          } else if (typeUpper !== 'DOMAIN-SET' && isValidIpv6Cidr(line)) {
            verdict = evaluateCondition('IP-CIDR6', line, options, ctx, depth + 1);
          } else if (line.startsWith('.') || line.startsWith('+.')) {
            verdict = evaluateCondition(
              'DOMAIN-SUFFIX',
              line.replace(/^\+?\./, ''),
              [],
              ctx,
              depth + 1,
            );
          } else if (line.includes('*') || line.includes('?')) {
            verdict = evaluateCondition('DOMAIN-WILDCARD', line, [], ctx, depth + 1);
          } else {
            verdict = evaluateCondition('DOMAIN', line, [], ctx, depth + 1);
          }
        } else {
          const args = splitRuleArgs(line);
          verdict = evaluateCondition(
            (args[0] || '').toUpperCase(),
            args[1] || '',
            [...args.slice(2), ...options],
            ctx,
            depth + 1,
          );
        }
        if (verdict.result === 'match') return { result: 'match', insideLine: line };
        if (verdict.result === 'unknown' && (!pending || verdict.needsDns)) pending = verdict;
      }
      return pending ?? NO;
    }

    default:
      return unknown(`暂不支持在本地判断 ${typeUpper} 规则`);
  }
}

/**
 * Evaluate a domain / IP / URL top-to-bottom against the [Rule] stack.
 * Rules that cannot be decided locally (GEOIP, USER-AGENT, IP rules before DNS resolution, ...)
 * are skipped and reported in `uncertainRules`, so the UI can warn that the real result may differ.
 */
export function testRuleMatch(
  config: ShadowrocketConfig,
  rawQuery: string,
  ruleSetLineCache: Record<string, string[]> = {},
  serverIpCache: Record<string, string> = {},
  resolvedIps?: string[],
  includeShadowed = true,
  countries?: Record<string, string>,
): MatchTraceResult {
  const query = parseTestQuery(rawQuery);
  const ctx: EvalContext = { query, resolvedIps, ruleSetLineCache, countries };
  const uncertainRules: UncertainRuleNote[] = [];
  const enabledRules = config.rules.filter((r) => r.enabled);
  let checkedCount = 0;

  for (let i = 0; i < enabledRules.length; i += 1) {
    const rule = enabledRules[i];
    const typeUpper = rule.type.trim().toUpperCase();
    checkedCount += 1;

    const summary =
      typeUpper === 'FINAL' || typeUpper === 'MATCH'
        ? `${typeUpper},${rule.policy}`
        : `${typeUpper},${rule.value},${rule.policy}`;
    let verdict: Verdict;
    let insideLine: string | undefined;

    if (typeUpper === 'FINAL' || typeUpper === 'MATCH') {
      verdict = MATCH;
    } else {
      verdict = evaluateCondition(typeUpper, rule.value, rule.options, ctx);
      if (verdict.result === 'match') {
        insideLine = verdict.insideLine;
      }
    }

    if (verdict.result === 'unknown') {
      uncertainRules.push({
        ruleId: rule.id,
        index: i + 1,
        summary,
        reason: verdict.reason,
        needsDns: verdict.needsDns,
      });
      continue;
    }
    if (verdict.result === 'no') continue;

    const exitEstimate = estimatePolicyExit(config, rule.policy, serverIpCache);

    // Continue scanning subsequent rules to report shadowed competing hits (excluding FINAL/MATCH)
    const shadowed: ShadowedRuleMatch[] = [];
    for (let j = i + 1; includeShadowed && j < enabledRules.length; j += 1) {
      const lower = enabledRules[j];
      const lowerType = lower.type.trim().toUpperCase();
      if (lowerType === 'FINAL' || lowerType === 'MATCH') continue;

      const lowerVerdict = evaluateCondition(lowerType, lower.value, lower.options, ctx);
      if (lowerVerdict.result !== 'match') continue;

      shadowed.push({
        ruleId: lower.id,
        ruleIndex: j + 1,
        ruleSummary: `${lowerType},${lower.value},${lower.policy}`,
        policy: lower.policy,
        ...(lowerVerdict.insideLine ? { insideRuleSetLine: lowerVerdict.insideLine } : {}),
      });
    }

    return {
      query: query.host,
      queryType: query.type,
      matched: true,
      matchedRuleId: rule.id,
      matchedRuleIndex: i + 1,
      matchedRuleSummary: summary,
      matchedInsideRuleSetLine: insideLine,
      policyChain: exitEstimate.policyChain,
      finalAction: exitEstimate.policyChain[exitEstimate.policyChain.length - 1] || rule.policy,
      exitEstimate,
      checkedCount,
      uncertainRules,
      resolvedIps,
      shadowed,
    };
  }

  return {
    query: query.host,
    queryType: query.type,
    matched: false,
    policyChain: ['(无匹配规则)'],
    finalAction: 'DEFAULT',
    exitEstimate: { kind: 'unknown', policyChain: ['(无匹配规则)'] },
    checkedCount,
    uncertainRules,
    resolvedIps,
  };
}
