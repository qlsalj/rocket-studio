import {
  compileShadowrocketRegex,
  ipv6ToBigInt,
  isValidIpv4,
} from '../shadowrocket-spec';

export interface CoverRule {
  type: string;
  value: string;
}

export type CoverResult = 'full' | 'partial' | 'none' | 'unknown';

export interface Ipv4Range {
  start: number;
  end: number;
  prefix: number;
}

export interface Ipv6Range {
  start: bigint;
  end: bigint;
  prefix: number;
}

export const DOMAIN_RULE_TYPES = new Set<string>([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'DOMAIN-REGEX',
]);

export const IP_RULE_TYPES = new Set<string>(['IP-CIDR', 'IP-CIDR6']);

export const OPAQUE_RULE_TYPES = new Set<string>([
  'GEOIP',
  'GEOSITE',
  'IP-ASN',
  'AND',
  'OR',
  'NOT',
  'URL-REGEX',
  'USER-AGENT',
  'PROCESS-NAME',
  'PROCESS-PATH',
  'PROCESS-NAME-REGEX',
  'PROCESS-PATH-REGEX',
  'DST-PORT',
  'DEST-PORT',
  'SRC-PORT',
  'IN-PORT',
  'SRC-IP',
  'SRC-IP-CIDR',
  'SRC-GEOIP',
  'SRC-IP-ASN',
  'PROTOCOL',
  'SCRIPT',
  'NETWORK',
  'UID',
  'DSCP',
  'IN-TYPE',
  'IN-USER',
  'IN-NAME',
  'SUB-RULE',
]);

const IPV6_ALL_BITS = (1n << 128n) - 1n;

export function isDomainRuleType(typeUpper: string): boolean {
  return DOMAIN_RULE_TYPES.has(typeUpper);
}

export function isIpRuleType(typeUpper: string): boolean {
  return IP_RULE_TYPES.has(typeUpper);
}

export function isOpaqueRuleType(typeUpper: string): boolean {
  return OPAQUE_RULE_TYPES.has(typeUpper) || (!DOMAIN_RULE_TYPES.has(typeUpper) && !IP_RULE_TYPES.has(typeUpper));
}

/** Normalize a domain: trim, lowercase, strip trailing dot(s). */
export function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.+$/, '');
}

/** Normalize a domain suffix: trim, lowercase, strip leading `.` / `+.` and trailing dot(s). */
export function normalizeDomainSuffix(suffix: string): string {
  return suffix.trim().toLowerCase().replace(/^\+?\./, '').replace(/\.+$/, '');
}

export function normalizeRuleType(type: string): string {
  return type.trim().toUpperCase();
}

export function ipv4ToUint32(ip: string): number | null {
  const trimmed = ip.trim();
  if (!isValidIpv4(trimmed)) return null;
  const parts = trimmed.split('.');
  return (
    (((Number(parts[0]) << 24) >>> 0) |
      (Number(parts[1]) << 16) |
      (Number(parts[2]) << 8) |
      Number(parts[3])) >>>
    0
  );
}

/** Parse an IPv4 CIDR into an exact unsigned 32-bit inclusive range [start, end]. */
export function parseIpv4CidrRange(cidr: string): Ipv4Range | null {
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return null;
  const ipStr = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return null;
  const ipNum = ipv4ToUint32(ipStr);
  if (ipNum === null) return null;

  if (prefix === 0) {
    return { start: 0, end: 0xffffffff, prefix: 0 };
  }
  if (prefix === 32) {
    return { start: ipNum, end: ipNum, prefix: 32 };
  }
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const start = (ipNum & mask) >>> 0;
  const hostMask = 0xffffffff >>> prefix;
  const end = (start | hostMask) >>> 0;
  return { start, end, prefix };
}

/** Parse an IPv6 CIDR into an exact 128-bit BigInt inclusive range [start, end]. */
export function parseIpv6CidrRange(cidr: string): Ipv6Range | null {
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return null;
  const ipStr = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 128) return null;
  const ipBig = ipv6ToBigInt(ipStr);
  if (ipBig === null) return null;

  if (prefix === 0) {
    return { start: 0n, end: IPV6_ALL_BITS, prefix: 0 };
  }
  if (prefix === 128) {
    return { start: ipBig, end: ipBig, prefix: 128 };
  }
  const hostBits = BigInt(128 - prefix);
  const hostMask = (1n << hostBits) - 1n;
  const start = (ipBig >> hostBits) << hostBits;
  const end = start | hostMask;
  return { start, end, prefix };
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile a Clash/Mihomo/Shadowrocket DOMAIN-WILDCARD pattern into a RegExp
 * matching normalized (lowercase, no trailing dot) domain names.
 * - Leading `+.` matches the domain and any number of subdomain levels
 * - `*` matches a single DNS label (non-dot characters; non-empty when whole label)
 * - `**` as a whole label matches one or more labels
 * - `?` matches a single non-dot character
 */
export function compileWildcardRegex(pattern: string): RegExp | null {
  const norm = normalizeDomain(pattern);
  if (!norm) return null;

  let body = norm;
  let prefixRe = '';
  if (body.startsWith('+.')) {
    prefixRe = '(?:.+\\.)?';
    body = body.slice(2);
  }
  if (!body) return null;

  const labels = body.split('.');
  const regexLabels = labels.map((label) => {
    if (label === '*') return '[^.]+';
    if (label === '**' || label === '+') return '.+';
    const collapsed = label.replace(/\*+/g, '*');
    let out = '';
    for (let i = 0; i < collapsed.length; i += 1) {
      const ch = collapsed[i];
      if (ch === '*') {
        out += '[^.]*';
      } else if (ch === '?') {
        out += '[^.]';
      } else {
        out += escapeRegexChar(ch);
      }
    }
    return out;
  });

  try {
    return new RegExp(`^${prefixRe}${regexLabels.join('\\.')}$`);
  } catch {
    return null;
  }
}

export function compileDomainRegex(pattern: string): RegExp | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  // Hostnames reach the matcher lowercased, but the pattern keeps its own case rules:
  // `^EXAMPLE\.COM$` without `(?i)` matches nothing, in Mihomo as here.
  try {
    return compileShadowrocketRegex(trimmed);
  } catch {
    return null;
  }
}

export function normalizeRuleValue(typeUpper: string, value: string): string {
  switch (typeUpper) {
    case 'DOMAIN':
      return normalizeDomain(value);
    case 'DOMAIN-SUFFIX':
      return normalizeDomainSuffix(value);
    case 'DOMAIN-KEYWORD':
      return value.trim().toLowerCase();
    case 'DOMAIN-WILDCARD':
      return normalizeDomain(value);
    case 'IP-CIDR': {
      const range = parseIpv4CidrRange(value);
      return range ? `${range.start}/${range.prefix}` : value.trim().toLowerCase();
    }
    case 'IP-CIDR6': {
      const range = parseIpv6CidrRange(value);
      return range ? `${range.start.toString(16)}/${range.prefix}` : value.trim().toLowerCase();
    }
    case 'GEOIP':
    case 'GEOSITE':
      return value.trim().toUpperCase();
    default:
      return value.trim();
  }
}

export function normalizeRuleKey(type: string, value: string): string {
  const t = normalizeRuleType(type);
  return `${t}\0${normalizeRuleValue(t, value)}`;
}

export function domainMatchesSuffix(domain: string, suffix: string): boolean {
  return domain === suffix || domain.endsWith(`.${suffix}`);
}

/**
 * Determine how rule `a` (higher priority / above) covers rule `b` (lower priority / below).
 * Implements every row of docs/DESIGN.md Section 10.1.3.
 */
export function covers(a: CoverRule, b: CoverRule): CoverResult {
  const aType = normalizeRuleType(a.type);
  const bType = normalizeRuleType(b.type);

  // Row 8: Any rule type with identical normalized type & value (ignoring options) -> full
  const aKey = normalizeRuleKey(aType, a.value);
  const bKey = normalizeRuleKey(bType, b.value);
  if (aKey === bKey) {
    return 'full';
  }

  // Row 9: Opaque / non-analyzable rule types (when not identical) -> unknown
  if (isOpaqueRuleType(aType) || isOpaqueRuleType(bType)) {
    return 'unknown';
  }

  // Never compare domain rules with IP rules
  const aIsDomain = isDomainRuleType(aType);
  const bIsDomain = isDomainRuleType(bType);
  if (aIsDomain !== bIsDomain) {
    return 'none';
  }

  // IP-CIDR vs IP-CIDR6 are disjoint address spaces
  if (!aIsDomain) {
    if (aType !== bType) return 'none';
    if (aType === 'IP-CIDR') {
      const rA = parseIpv4CidrRange(a.value);
      const rB = parseIpv4CidrRange(b.value);
      if (!rA || !rB) return 'none';
      if (rA.start <= rB.start && rA.end >= rB.end) return 'full';
      if (rA.start <= rB.end && rB.start <= rA.end) return 'partial';
      return 'none';
    }
    // IP-CIDR6
    const rA = parseIpv6CidrRange(a.value);
    const rB = parseIpv6CidrRange(b.value);
    if (!rA || !rB) return 'none';
    if (rA.start <= rB.start && rA.end >= rB.end) return 'full';
    if (rA.start <= rB.end && rB.start <= rA.end) return 'partial';
    return 'none';
  }

  // Both a and b are domain-family rules
  switch (bType) {
    case 'DOMAIN': {
      const d = normalizeDomain(b.value);
      if (!d) return 'none';
      switch (aType) {
        case 'DOMAIN':
          return normalizeDomain(a.value) === d ? 'full' : 'none';
        case 'DOMAIN-SUFFIX': {
          const s = normalizeDomainSuffix(a.value);
          return s && domainMatchesSuffix(d, s) ? 'full' : 'none';
        }
        case 'DOMAIN-KEYWORD': {
          const k = a.value.trim().toLowerCase();
          return k && d.includes(k) ? 'full' : 'none';
        }
        case 'DOMAIN-WILDCARD': {
          const re = compileWildcardRegex(a.value);
          return re && re.test(d) ? 'full' : 'none';
        }
        case 'DOMAIN-REGEX': {
          const re = compileDomainRegex(a.value);
          return re && re.test(d) ? 'full' : 'none';
        }
        default:
          return 'none';
      }
    }

    case 'DOMAIN-SUFFIX': {
      const t = normalizeDomainSuffix(b.value);
      if (!t) return 'none';
      switch (aType) {
        case 'DOMAIN-SUFFIX': {
          const s = normalizeDomainSuffix(a.value);
          if (!s) return 'none';
          if (domainMatchesSuffix(t, s)) return 'full';
          if (s.endsWith(`.${t}`)) return 'partial';
          return 'none';
        }
        case 'DOMAIN-KEYWORD': {
          const k = a.value.trim().toLowerCase();
          return k && t.includes(k) ? 'full' : 'none';
        }
        case 'DOMAIN': {
          const d = normalizeDomain(a.value);
          return d && domainMatchesSuffix(d, t) ? 'partial' : 'none';
        }
        default:
          return 'none';
      }
    }

    case 'DOMAIN-KEYWORD': {
      const w = b.value.trim().toLowerCase();
      if (!w) return 'none';
      switch (aType) {
        case 'DOMAIN-KEYWORD': {
          const k = a.value.trim().toLowerCase();
          return k && w.includes(k) ? 'full' : 'none';
        }
        case 'DOMAIN': {
          const d = normalizeDomain(a.value);
          return d && d.includes(w) ? 'partial' : 'none';
        }
        case 'DOMAIN-SUFFIX': {
          const s = normalizeDomainSuffix(a.value);
          return s && s.includes(w) ? 'partial' : 'none';
        }
        default:
          return 'none';
      }
    }

    case 'DOMAIN-WILDCARD':
    case 'DOMAIN-REGEX':
      // Identical case already handled above; otherwise none
      return 'none';

    default:
      return 'none';
  }
}
