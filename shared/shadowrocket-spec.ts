import type { BuiltinPolicy, ProxyGroupType, ShadowrocketRuleType } from './types';

export const BUILTIN_POLICIES: readonly BuiltinPolicy[] = [
  'DIRECT',
  'PROXY',
  'REJECT',
  'REJECT-TINYGIF',
  'REJECT-DROP',
  'REJECT-IMG',
  'REJECT-NO-DROP',
] as const;

export const BUILTIN_POLICY_SET = new Set<string>(BUILTIN_POLICIES);

export const VALID_PROXY_GROUP_TYPES: readonly ProxyGroupType[] = [
  'select',
  'url-test',
  'fallback',
  'load-balance',
  'random',
] as const;

export const VALID_PROXY_GROUP_TYPE_SET = new Set<string>(VALID_PROXY_GROUP_TYPES);

export const VALID_RULE_TYPES: readonly ShadowrocketRuleType[] = [
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'DOMAIN-SET',
  'RULE-SET',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
  'USER-AGENT',
  'URL-REGEX',
  'DEST-PORT',
  'DST-PORT',
  'IN-PORT',
  'SRC-IP',
  'PROTOCOL',
  'SCRIPT',
  'AND',
  'OR',
  'NOT',
  'FINAL',
] as const;

export const VALID_RULE_TYPE_SET = new Set<string>(VALID_RULE_TYPES);

export const VALID_BLOCK_QUIC_VALUES = ['all-proxy', 'all', 'always-allow'] as const;
export const VALID_BLOCK_QUIC_SET = new Set<string>(VALID_BLOCK_QUIC_VALUES);

export const ALLOWED_SECTIONS = new Set<string>([
  'general',
  'proxy',
  'proxy group',
  'rule',
  'host',
  'url rewrite',
  'header rewrite',
  'mitm',
  'script',
  'replica',
]);

export const ALLOWED_PROXY_GROUP_PARAMS = new Set<string>([
  'url',
  'interval',
  'timeout',
  'tolerance',
  'policy-regex-filter',
  'policy-path',
  'use',
  'policy-select-name',
  'update-interval',
  'hidden',
  'no-alert',
  'icon',
  'img-url',
  'include-other-group',
  'evaluate-before-use',
]);

export const ALLOWED_GENERAL_KEYS = new Set<string>([
  'bypass-system',
  'skip-proxy',
  'bypass-tun',
  'tun-excluded-routes',
  'tun-included-routes',
  'dns-server',
  'direct-dns-server',
  'fallback-dns-server',
  'dns-direct-system',
  'dns-fallback-system',
  'dns-direct-fallback-proxy',
  'dns-direct-fallback-proxy-domains',
  'hijack-dns',
  'private-ip-answer',
  'ipv6',
  'prefer-ipv6',
  'icmp-auto-reply',
  'always-reject-url-rewrite',
  'always-real-ip',
  'udp-policy-not-supported-behaviour',
  'block-quic',
  'use-local-host-item-for-proxy',
  'update-url',
  'allow-wifi-access',
  'wifi-access-http-port',
  'wifi-access-socks5-port',
  'include-all-networks',
  'hide-vpn-icon',
  'exclude-simple-hostnames',
  'read-etc-hosts',
  'compatibility-mode',
  'doh-server',
  'dot-server',
  'doq-server',
  'dns-override',
  'proxy-share',
  'http-listen',
  'socks5-listen',
  'geoip-maxmind-url',
  'test-timeout',
  'show-error-page-for-reject',
  'close-if-proxy-chain-missing',
]);

export const DNS_SERVER_KEYS = new Set<string>([
  'dns-server',
  'direct-dns-server',
  'fallback-dns-server',
]);

export const OVERSEAS_PUBLIC_DNS_HOSTS = new Set<string>([
  '1.1.1.1',
  '1.0.0.1',
  '8.8.8.8',
  '8.8.4.4',
  '9.9.9.9',
  '149.112.112.112',
  '208.67.222.222',
  '208.67.220.220',
  'dns.google',
  'dns.google.com',
  'cloudflare-dns.com',
  'one.one.one.one',
  'mozilla.cloudflare-dns.com',
  'dns.quad9.net',
  'doh.opendns.com',
  'dns.opendns.com',
  '2606:4700:4700::1111',
  '2606:4700:4700::1001',
  '2001:4860:4860::8888',
  '2001:4860:4860::8844',
]);

export const IOS_RULESET_MEMORY_LINE_LIMIT = 10000;

export const VALID_RULE_OPTIONS = new Set<string>([
  'no-resolve',
  'extended-matching',
  'dns-failed',
  'pre-matching',
  'force-remote-dns',
]);

export const VALID_URL_REWRITE_ACTIONS = new Set<string>([
  '301',
  '302',
  '307',
  'header',
  'reject',
  'reject-200',
  'reject-img',
  'reject-dict',
  'reject-array',
  'reject-tinygif',
  'reject-drop',
]);

export const GENERAL_BOOLEAN_KEYS = new Set<string>([
  'bypass-system',
  'ipv6',
  'prefer-ipv6',
  'dns-direct-system',
  'dns-fallback-system',
  'dns-direct-fallback-proxy',
  'private-ip-answer',
  'icmp-auto-reply',
  'always-reject-url-rewrite',
  'use-local-host-item-for-proxy',
  'allow-wifi-access',
  'include-all-networks',
  'hide-vpn-icon',
  'close-if-proxy-chain-missing',
]);

export const GENERAL_CIDR_LIST_KEYS = new Set<string>([
  'tun-excluded-routes',
  'tun-included-routes',
  'bypass-tun',
]);

export const KNOWN_GENERAL_KEYS: Record<string, { label: string; desc: string; kind: 'bool' | 'string' | 'enum' | 'list'; options?: string[] }> = {
  'bypass-system': { label: '系统代理绕过', desc: '跳过系统内置流量', kind: 'bool' },
  'dns-server': { label: '主 DNS 服务器', desc: '支持 IP、DoH (https://)、DoT (tls://)、system', kind: 'list' },
  'direct-dns-server': { label: '直连 DNS 服务器', desc: '直连域名解析用国内 DNS（如 223.5.5.5, 114.114.114.114）', kind: 'list' },
  'fallback-dns-server': { label: '回退 DNS 服务器', desc: '主 DNS 失败时使用的备用 DNS', kind: 'list' },
  'dns-direct-system': { label: '直连使用系统 DNS', desc: '关闭 (false) 可防止回退到局域网/校园网 DNS 导致泄露', kind: 'bool' },
  'dns-fallback-system': { label: '回退使用系统 DNS', desc: '关闭 (false) 可彻底避免回退到系统 DNS', kind: 'bool' },
  'dns-direct-fallback-proxy': { label: '直连解析失败走代理', desc: '直连域名 DNS 解析失败时交由代理远程解析', kind: 'bool' },
  'hijack-dns': { label: '劫持 DNS', desc: '例如 *:53，拦截局域网明文 53 端口 DNS 请求', kind: 'string' },
  'private-ip-answer': { label: '允许内网 IP 应答', desc: 'DNS 返回私有 IP 时是否接受', kind: 'bool' },
  'ipv6': { label: '启用 IPv6', desc: '无 IPv6 代理环境建议关闭以防泄露', kind: 'bool' },
  'prefer-ipv6': { label: '优先 IPv6', desc: '同时存在 A/AAAA 记录时是否优先 IPv6', kind: 'bool' },
  'icmp-auto-reply': { label: 'ICMP 自动应答', desc: '允许 ping 自动响应', kind: 'bool' },
  'udp-policy-not-supported-behaviour': {
    label: '不支持 UDP 时的行为',
    desc: '节点不支持 UDP 转发时的回退策略',
    kind: 'enum',
    options: ['REJECT', 'DIRECT'],
  },
  'block-quic': {
    label: '阻断 QUIC (HTTP/3)',
    desc: '避免 YouTube/Google 走 UDP QUIC 绕过代理或卡顿（合法值: all-proxy / all / always-allow）',
    kind: 'enum',
    options: ['all-proxy', 'all', 'always-allow'],
  },
  'skip-proxy': { label: '跳过代理 (Skip Proxy)', desc: '不经过本地 HTTP 代理的网段和域名列表', kind: 'list' },
  'tun-excluded-routes': { label: 'TUN 排除路由', desc: '不进入 TUN 虚拟网卡的 CIDR 网段列表', kind: 'list' },
  'always-real-ip': { label: '始终返回真实 IP', desc: 'STUN/游戏/连通性检测等需要真实 IP 的域名', kind: 'list' },
  'always-reject-url-rewrite': { label: '始终拒绝 URL 重写', desc: '启用后忽略 URL Rewrite 拒绝外的重定向', kind: 'bool' },
  'close-if-proxy-chain-missing': {
    label: '链式代理前置缺失时断流',
    desc: '开启 (true) 后，若链式节点的前置代理缺失或断开，直接阻断连接防止直连泄露',
    kind: 'bool',
  },
  'update-url': { label: '远程更新地址', desc: '配置自带的远程更新 URL', kind: 'string' },
};

export const GEOSITE_TO_SHADOWROCKET_RULESET: Record<string, { url: string; label: string }> = {
  openai: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/OpenAI/OpenAI.list',
    label: 'OpenAI (blackmatrix7)',
  },
  anthropic: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Claude/Claude.list',
    label: 'Claude / Anthropic (blackmatrix7)',
  },
  claude: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Claude/Claude.list',
    label: 'Claude (blackmatrix7)',
  },
  github: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/GitHub/GitHub.list',
    label: 'GitHub (blackmatrix7)',
  },
  google: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Google/Google.list',
    label: 'Google (blackmatrix7)',
  },
  youtube: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/YouTube/YouTube.list',
    label: 'YouTube (blackmatrix7)',
  },
  telegram: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Telegram/Telegram.list',
    label: 'Telegram (blackmatrix7)',
  },
  netflix: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Netflix/Netflix.list',
    label: 'Netflix (blackmatrix7)',
  },
  apple: {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Apple/Apple.list',
    label: 'Apple (blackmatrix7)',
  },
  cn: {
    url: 'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list',
    label: 'ChinaDomain (ACL4SSR)',
  },
  'geolocation-!cn': {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Global/Global.list',
    label: 'Global 非大陆 (blackmatrix7)',
  },
  'category-ads-all': {
    url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Advertising/Advertising.list',
    label: 'Advertising 去广告 (blackmatrix7)',
  },
};

export function normalizeGitHubUrl(raw: string): { normalized: string; converted: boolean } {
  const trimmed = raw.trim();
  // Convert https://github.com/<owner>/<repo>/blob/<branch>/<path>
  const blobMatch = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
  if (blobMatch) {
    const [, owner, repo, rest] = blobMatch;
    return {
      normalized: `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`,
      converted: true,
    };
  }
  // Convert https://github.com/<owner>/<repo>/raw/<branch>/<path>
  const rawMatch = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/raw\/(.+)$/i);
  if (rawMatch) {
    const [, owner, repo, rest] = rawMatch;
    return {
      normalized: `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`,
      converted: true,
    };
  }
  return { normalized: trimmed, converted: false };
}

export function isValidIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

export function isValidIpv4Cidr(cidr: string): boolean {
  const [ip, prefix] = cidr.split('/');
  if (!ip || prefix === undefined) return false;
  if (!isValidIpv4(ip)) return false;
  if (!/^\d{1,2}$/.test(prefix)) return false;
  const n = Number(prefix);
  return n >= 0 && n <= 32;
}

export function isValidIpv6(ip: string): boolean {
  // Strict RFC 4291 IPv6 validation supporting compressed :: forms (up to 8 16-bit groups)
  if (!ip.includes(':') || ip.includes(':::')) return false;
  const doubleColons = ip.match(/::/g);
  if (doubleColons && doubleColons.length > 1) return false;
  const hexGroup = /^[0-9a-fA-F]{1,4}$/;
  if (ip.includes('::')) {
    const [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    if (h.length + t.length > 7) return false;
    return h.every((seg) => hexGroup.test(seg)) && t.every((seg) => hexGroup.test(seg));
  }
  const parts = ip.split(':');
  return parts.length === 8 && parts.every((seg) => hexGroup.test(seg));
}

export function isValidIpv6Cidr(cidr: string): boolean {
  const [ip, prefix] = cidr.split('/');
  if (!ip || prefix === undefined) return false;
  if (!isValidIpv6(ip)) return false;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const n = Number(prefix);
  return n >= 0 && n <= 128;
}

export function isValidDomain(domain: string): boolean {
  const d = domain.trim();
  if (!d || d.length > 253) return false;
  if (d.includes(' ') || d.includes('/') || d.includes(',')) return false;
  // Allow single TLD like "cn" for DOMAIN-SUFFIX, or multi-label domain
  return /^[a-zA-Z0-9*_-]+(\.[a-zA-Z0-9*_-]+)*$/.test(d);
}

export function isValidDomainWildcard(pattern: string): boolean {
  const d = pattern.trim();
  if (!d || d.length > 253) return false;
  if (/\s/.test(d) || d.includes('/') || d.includes(',')) return false;
  return /^[a-zA-Z0-9*?+_-]+(\.[a-zA-Z0-9*?+_-]+)*$/.test(d);
}

export function isValidHttpUrl(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidPortNumber(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const n = Number(portStr);
  return n >= 1 && n <= 65535;
}

export function isValidIpv4WithOptionalPort(val: string): boolean {
  const trimmed = val.trim();
  if (isValidIpv4(trimmed)) return true;
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) return false;
  const host = trimmed.slice(0, idx);
  const port = trimmed.slice(idx + 1);
  return isValidIpv4(host) && isValidPortNumber(port);
}

export function isValidIpv6WithOptionalPort(val: string): boolean {
  const trimmed = val.trim();
  if (isValidIpv6(trimmed)) return true;
  const m = trimmed.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (!m) return false;
  return isValidIpv6(m[1]) && isValidPortNumber(m[2]);
}

export function isValidDnsUrl(val: string): boolean {
  const trimmed = val.trim();
  if (!/^(https|tls|quic):\/\//i.test(trimmed)) return false;
  if (trimmed.includes('#')) return false;
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    return (proto === 'https:' || proto === 'tls:' || proto === 'quic:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Strictly validates a Shadowrocket DNS server item:
 * system | valid IPv4/IPv6 (optional port) | https:// (DoH) | tls:// (DoT) | quic:// (DoQ).
 */
export function isValidDnsEndpoint(val: string, allowSystem = true): boolean {
  const trimmed = val.trim();
  if (!trimmed || trimmed.includes('#') || /\s/.test(trimmed)) return false;
  if (allowSystem && trimmed === 'system') return true;
  if (isValidIpv4WithOptionalPort(trimmed)) return true;
  if (isValidIpv6WithOptionalPort(trimmed)) return true;
  if (isValidDnsUrl(trimmed)) return true;
  return false;
}

export function extractDnsHost(val: string): string {
  const trimmed = val.trim().split('#')[0].trim();
  if (/^(https|tls|quic):\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch {
      return trimmed.toLowerCase();
    }
  }
  const bracketV6 = trimmed.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketV6) return bracketV6[1].toLowerCase();
  if (isValidIpv6(trimmed)) return trimmed.toLowerCase();
  const idx = trimmed.lastIndexOf(':');
  if (idx > 0 && isValidIpv4(trimmed.slice(0, idx))) {
    return trimmed.slice(0, idx).toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function isOverseasPublicDns(val: string): boolean {
  const host = extractDnsHost(val);
  return OVERSEAS_PUBLIC_DNS_HOSTS.has(host);
}

/**
 * Strictly validates [Host] right-hand side:
 * system | valid IPv4/IPv6 (single or comma-separated) | server:<valid IP/DoH/DoT/DoQ>
 */
export function isValidHostValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (trimmed === 'system') return true;

  if (trimmed.toLowerCase().startsWith('server:')) {
    const endpoint = trimmed.slice('server:'.length).trim();
    return isValidDnsEndpoint(endpoint, false);
  }

  // Single or comma-separated IPv4/IPv6 list
  const items = trimmed.split(',').map((s) => s.trim());
  if (items.length === 0 || items.some((x) => !x)) return false;
  return items.every((ip) => isValidIpv4(ip) || isValidIpv6(ip));
}

export function isValidPortOrRange(val: string): boolean {
  const m = val.trim().match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
  if (!m) return false;
  const start = Number(m[1]);
  if (start < 1 || start > 65535) return false;
  if (m[2] !== undefined) {
    const end = Number(m[2]);
    if (end < 1 || end > 65535 || end < start) return false;
  }
  return true;
}

/**
 * Verifies balanced nested parentheses for AND / OR / NOT composite rules,
 * e.g. ((DOMAIN-SUFFIX,google.com),(DEST-PORT,443))
 */
export function hasBalancedRuleParens(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return false;
  let depth = 0;
  let maxDepth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '(') {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return false;
      // Outer paren closed before the end of string
      if (depth === 0 && i < trimmed.length - 1) return false;
    }
  }
  // Must end balanced and contain at least one nested sub-condition (...)
  return depth === 0 && maxDepth >= 2;
}

const FLAG_REGIONS = new Set(['HK', 'TW', 'JP', 'SG', 'US', 'KR', 'UK', 'DE', 'CA', 'AU']);

/** The first flag emoji in a name as a region code (🇬🇧 → UK), when it is one we know. */
function regionFromFlag(name: string): string | null {
  const m = /([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/u.exec(name);
  if (!m) return null;
  const code = String.fromCharCode(
    m[1].codePointAt(0)! - 0x1f1e6 + 65,
    m[2].codePointAt(0)! - 0x1f1e6 + 65,
  );
  const region = code === 'GB' ? 'UK' : code;
  return FLAG_REGIONS.has(region) ? region : null;
}

export function inferRegionFromNodeName(name: string): string {
  // The flag says where the node is; words may name where it relays through
  // (「🇹🇼 HiNet 香港中转」 is a Taiwan node reached via Hong Kong)
  const flag = regionFromFlag(name);
  if (flag) return flag;
  const upper = name.toUpperCase();
  if (/🇭🇰|香港|HONG\s?KONG|\bHK\b/.test(upper)) return 'HK';
  if (/🇹🇼|台湾|台灣|TAIWAN|\bTW\b/.test(upper)) return 'TW';
  if (/🇯🇵|日本|JAPAN|\bJP\b|TOKYO|OSAKA/.test(upper)) return 'JP';
  if (/🇸🇬|新加坡|狮城|SINGAPORE|\bSG\b/.test(upper)) return 'SG';
  if (/🇺🇸|美国|美國|UNITED\s?STATES|\bUS\b|LOS\s?ANGELES|SAN\s?JOSE/.test(upper)) return 'US';
  if (/🇰🇷|韩国|韓國|KOREA|\bKR\b/.test(upper)) return 'KR';
  if (/🇬🇧|英国|英國|UNITED\s?KINGDOM|\bUK\b|LONDON/.test(upper)) return 'UK';
  if (/🇩🇪|德国|德國|GERMANY|\bDE\b/.test(upper)) return 'DE';
  if (/🇨🇦|加拿大|CANADA|\bCA\b/.test(upper)) return 'CA';
  if (/🇦🇺|澳大利亚|澳洲|AUSTRALIA|\bAU\b/.test(upper)) return 'AU';
  return 'OTHER';
}

export const DEFAULT_INFO_EXCLUDE_KEYWORDS: readonly string[] = [
  '剩余',
  '到期',
  '过期',
  '重置',
  '官网',
  '失联',
];

// Shared by local matching and the ICU / RE2 provider filters. Keep each
// pattern comma-free (Shadowrocket) and free of lookaround (Mihomo).
const INFO_NODE_PATTERNS = [
  // A quota pair, not a speed such as "香港 10Gbps" or a "1x" multiplier.
  /\d+(?:\.\d+)?\s*[GMT]B?\s*[/／]\s*\d+(?:\.\d+)?\s*[GMT]B?(?:$|[^a-z])/i,
  /(?:剩余流量|流量剩余|已用流量|流量已用|距离下次重置|下次重置|流量重置|套餐到期|过期时间|到期时间|有效期|剩余天数)/i,
  /(?:流量|剩余|已用|到期|过期|重置|套餐)(?:\s*[:：]|\s*\d)/i,
  /^\s*(?:流量|剩余|已用|到期|过期|重置|套餐)(?:$|\s|已|即将|信息|名称|说明|用尽|不足|时间|日期)/i,
  /(?:^|[^a-z])(?:remaining\s*traffic|traffic|expire[ds]?|expiration|reset)(?:\s*[:：]|\s*\d|\s+(?:used|remaining|date|on|in|at)|\s*$)/i,
  /(?:最新网址|失联|官网|更新订阅|订阅地址|公告|客服\s*[:：]|交流群|电报群|tg群|使用说明|next\s*reset|official\s*site)/i,
  /(?:\d{4}[-/]\d\d?[-/]\d\d?)\s*(?:到期|过期|重置|expire[ds]?|reset)/i,
  /^\s*\d{4}[-/]\d\d?[-/]\d\d?\s*$/i,
];

/** Return a reusable exclusion pattern, never the original subscription text. */
export function infoNodePattern(name: string): string | undefined {
  if (!name.trim()) return '^\\s*$';
  return INFO_NODE_PATTERNS.find(pattern => pattern.test(name))?.source;
}

export function isInfoNodeName(name: string): boolean {
  return infoNodePattern(name) !== undefined;
}

const INLINE_FLAG_DIRECTIVE_RE = /^\(\?([imsx]*)(?:-([imsx]*))?\)/;
const SCOPED_FLAG_HEADER_RE = /^\(\?([imsx]*)(?:-([imsx]*))?:/;

/**
 * Filter ICU/RE2 inline flag characters to JS-supported modifier flags (`i`, `m`, `s`).
 * Returns a valid modifier prefix like `i`, `-i`, `im-s`, or `''` when no JS-supported flags remain.
 */
function buildJsModifierSpec(pos: string, neg: string): string {
  const add = [...new Set([...pos].filter((f) => f === 'i' || f === 'm' || f === 's'))];
  const addSet = new Set(add);
  const rem = [...new Set([...neg].filter((f) => (f === 'i' || f === 'm' || f === 's') && !addSet.has(f)))];
  if (add.length === 0 && rem.length === 0) return '';
  return rem.length > 0 ? `${add.join('')}-${rem.join('')}` : add.join('');
}

/**
 * Rewrite ICU/RE2 standalone inline flag directives (`(?i)`, `(?-i)`, `(?im-s)`) inside a
 * regex pattern into ES2025 scoped modifier groups (`(?i:...)`, `(?-i:...)`) spanning the
 * remainder of their enclosing group while preserving alternation (`|`) precedence.
 * Also strips unsupported `x` flags from scoped modifier headers (`(?ix:...)` -> `(?i:...)`).
 */
function rewriteInlineFlagsToScoped(pattern: string): string {
  // Recursively process the body of one group (or the top-level pattern) starting at `start`
  // until the matching `)` (when `stopAtClose` is true) or end of string.
  const transformRange = (
    start: number,
    stopAtClose: boolean,
  ): { text: string; nextIdx: number; closed: boolean } => {
    // Split this group into top-level alternation branches, recording inline flag directives.
    // Within a branch, a directive `(?flags)` affects the rest of that branch AND every
    // subsequent branch in the same enclosing group (matching ICU / PCRE / RE2 semantics).
    interface Directive {
      spec: string; // JS modifier spec (may be '' if only x flag)
      posInBranch: number;
    }
    interface Branch {
      raw: string;
      directives: Directive[];
    }

    const branches: Branch[] = [{ raw: '', directives: [] }];
    let inCharClass = false;
    let i = start;

    while (i < pattern.length) {
      const ch = pattern[i];
      const cur = branches[branches.length - 1];

      if (ch === '\\') {
        cur.raw += ch;
        if (i + 1 < pattern.length) {
          cur.raw += pattern[i + 1];
          i += 1;
        }
        i += 1;
        continue;
      }

      if (inCharClass) {
        cur.raw += ch;
        if (ch === ']') inCharClass = false;
        i += 1;
        continue;
      }

      if (ch === '[') {
        inCharClass = true;
        cur.raw += ch;
        if (pattern[i + 1] === '^' && pattern[i + 2] === ']') {
          cur.raw += '^]';
          i += 3;
          continue;
        }
        if (pattern[i + 1] === ']') {
          cur.raw += ']';
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      if (ch === ')' && stopAtClose) {
        return { text: renderBranches(branches), nextIdx: i + 1, closed: true };
      }

      if (ch === '|') {
        branches.push({ raw: '', directives: [] });
        i += 1;
        continue;
      }

      if (ch === '(') {
        const slice = pattern.slice(i);
        // 1. Standalone inline flag directive (?flags)
        const dirMatch = slice.match(INLINE_FLAG_DIRECTIVE_RE);
        if (dirMatch && (dirMatch[1] || dirMatch[2])) {
          const spec = buildJsModifierSpec(dirMatch[1] || '', dirMatch[2] || '');
          cur.directives.push({ spec, posInBranch: cur.raw.length });
          i += dirMatch[0].length;
          continue;
        }

        // 2. Scoped flag group (?flags:...)
        const scopedMatch = slice.match(SCOPED_FLAG_HEADER_RE);
        if (scopedMatch && (scopedMatch[1] || scopedMatch[2])) {
          const spec = buildJsModifierSpec(scopedMatch[1] || '', scopedMatch[2] || '');
          const inner = transformRange(i + scopedMatch[0].length, true);
          const open = spec ? `(?${spec}:` : '(?:';
          cur.raw += `${open}${inner.text}${inner.closed ? ')' : ''}`;
          i = inner.nextIdx;
          continue;
        }

        // 3. Any other group: (?:...), (?=...), (?!...), (?<=...), (?<!...), (?<name>...), (...)
        let headerLen = 1;
        if (pattern[i + 1] === '?') {
          const c2 = pattern[i + 2];
          if (c2 === ':' || c2 === '=' || c2 === '!' || c2 === '>') {
            headerLen = 3;
          } else if (c2 === '<') {
            if (pattern[i + 3] === '=' || pattern[i + 3] === '!') {
              headerLen = 4;
            } else {
              const nameEnd = pattern.indexOf('>', i + 3);
              if (nameEnd > i + 3) headerLen = nameEnd - i + 1;
            }
          }
        }
        const header = pattern.slice(i, i + headerLen);
        const inner = transformRange(i + headerLen, true);
        cur.raw += `${header}${inner.text}${inner.closed ? ')' : ''}`;
        i = inner.nextIdx;
        continue;
      }

      cur.raw += ch;
      i += 1;
    }

    return { text: renderBranches(branches), nextIdx: i, closed: false };
  };

  const renderBranches = (
    branches: { raw: string; directives: { spec: string; posInBranch: number }[] }[],
  ): string => {
    const out: string[] = [];
    // Active directives carried over from earlier branches in the same group
    const inheritedSpecs: string[] = [];

    for (const branch of branches) {
      // Build this branch from right-to-left around its inline directives so nested scopes nest cleanly
      let rendered = '';
      if (branch.directives.length === 0) {
        rendered = branch.raw;
      } else {
        let idx = branch.raw.length;
        for (let d = branch.directives.length - 1; d >= 0; d -= 1) {
          const dir = branch.directives[d];
          const tail = branch.raw.slice(dir.posInBranch, idx) + rendered;
          rendered = dir.spec ? `(?${dir.spec}:${tail})` : tail;
          idx = dir.posInBranch;
        }
        rendered = branch.raw.slice(0, idx) + rendered;
      }

      // Apply any flag directives inherited from preceding branches (outermost first)
      for (let s = inheritedSpecs.length - 1; s >= 0; s -= 1) {
        const spec = inheritedSpecs[s];
        if (spec) rendered = `(?${spec}:${rendered})`;
      }

      out.push(rendered);

      // Directives inside this branch remain in effect for subsequent branches in this group
      for (const dir of branch.directives) {
        if (dir.spec) inheritedSpecs.push(dir.spec);
      }
    }

    return out.join('|');
  };

  return transformRange(0, false).text;
}

/**
 * Compile a Shadowrocket (ICU / NSRegularExpression) or Mihomo (RE2) pattern into a JS RegExp.
 * Handles leading global inline flags (`(?i)`, `(?-i)`, `(?im-s)`), mid-pattern inline flag
 * directives (`a(?-i)B`, `(?:(?i)hk)|JP`), and scoped modifier groups (`(?i:...)`, `(?-i:...)`).
 * Throws if the pattern is still invalid after conversion.
 */
export function compileShadowrocketRegex(pattern: string): RegExp {
  let source = pattern;
  const flags = new Set<string>();
  const applyFlags = (pos: string, neg: string) => {
    for (const f of pos) {
      if (f === 'i' || f === 's' || f === 'm') flags.add(f);
    }
    for (const f of neg) {
      if (f === 'i' || f === 's' || f === 'm') flags.delete(f);
    }
  };

  // Leading global inline flags: (?i) / (?is) / (?-i) / (?i-m) ...
  for (;;) {
    const m = source.match(INLINE_FLAG_DIRECTIVE_RE);
    if (!m || (!m[1] && !m[2])) break;
    applyFlags(m[1] || '', m[2] || '');
    source = source.slice(m[0].length);
  }

  const rewritten = rewriteInlineFlagsToScoped(source);

  if (supportsRegExpModifiers()) return new RegExp(rewritten, [...flags].join(''));
  // Engines without ES2025 RegExp modifiers (Node 22, older WebViews): if no scoped group is
  // left the pattern is plain; otherwise lower the scopes by hand rather than promote a scoped
  // flag to the whole pattern, which would make `(?i:hk)|JP` match `jp`.
  if (!/\(\?[ims]*(?:-[ims]*)?:/.test(rewritten.replace(/\(\?:/g, ''))) {
    return new RegExp(rewritten, [...flags].join(''));
  }
  const lowered = lowerScopedFlags(rewritten, flags);
  return new RegExp(lowered.source, lowered.flags);
}

let modifierSupport: boolean | undefined;

function supportsRegExpModifiers(): boolean {
  if (modifierSupport === undefined) {
    try {
      modifierSupport = new RegExp('(?i:a)b').test('Ab');
    } catch {
      modifierSupport = false;
    }
  }
  return modifierSupport;
}

/** Test hook: force the no-modifier path (`false`), or restore detection (`undefined`). */
export function __setRegExpModifierSupportForTest(value: boolean | undefined): void {
  modifierSupport = value;
}

function otherCase(ch: string): string[] {
  const lower = ch.toLowerCase();
  const upper = ch.toUpperCase();
  return [lower, upper].filter((c) => c !== ch && [...c].length === 1);
}

/**
 * Rewrite scoped modifier groups (`(?i:...)`, `(?-i:...)`, `(?s:...)`) into plain JS syntax
 * with the same meaning: letters in a case-insensitive scope become `[hH]`, letters and ranges
 * in a character class gain their other case, and `.` in a dotall scope becomes `[\s\S]`.
 * `i` and `s` are then dropped from the global flags; a scoped `m` that differs from the
 * global one can't be expressed and throws.
 */
function lowerScopedFlags(
  source: string,
  globalFlags: Set<string>,
): { source: string; flags: string } {
  interface State {
    i: boolean;
    s: boolean;
    m: boolean;
  }
  let state: State = { i: globalFlags.has('i'), s: globalFlags.has('s'), m: globalFlags.has('m') };
  const stack: State[] = [];
  let out = '';
  let idx = 0;

  const classItem = (cls: string, at: number): { text: string; end: number } => {
    if (cls[at] === '\\') return { text: cls.slice(at, at + 2), end: at + 2 };
    return { text: cls[at], end: at + 1 };
  };

  const expandClass = (body: string): string => {
    let res = '';
    let k = 0;
    while (k < body.length) {
      const a = classItem(body, k);
      if (body[a.end] === '-' && a.end + 1 < body.length && a.text.length === 1) {
        const b = classItem(body, a.end + 1);
        if (b.text.length === 1) {
          res += `${a.text}-${b.text}`;
          const lo = a.text.charCodeAt(0);
          const hi = b.text.charCodeAt(0);
          for (const [from, to, shift] of [
            [65, 90, 32],
            [97, 122, -32],
          ] as const) {
            const s = Math.max(lo, from);
            const e = Math.min(hi, to);
            if (s <= e) {
              res += `${String.fromCharCode(s + shift)}-${String.fromCharCode(e + shift)}`;
            }
          }
          k = b.end;
          continue;
        }
      }
      res += a.text;
      if (a.text.length === 1) res += otherCase(a.text).join('');
      k = a.end;
    }
    return res;
  };

  while (idx < source.length) {
    const ch = source[idx];
    if (ch === '\\') {
      const next = source[idx + 1] ?? '';
      const braced = /^[pPu]\{[^}]*\}/.exec(source.slice(idx + 1)) ?? /^k<[^>]*>/.exec(source.slice(idx + 1));
      const len = braced ? braced[0].length + 1 : next ? 2 : 1;
      out += source.slice(idx, idx + len);
      idx += len;
      continue;
    }
    if (ch === '[') {
      let k = idx + 1;
      let head = '[';
      if (source[k] === '^') {
        head += '^';
        k += 1;
      }
      const bodyStart = k;
      if (source[k] === ']') k += 1;
      while (k < source.length && source[k] !== ']') k += source[k] === '\\' ? 2 : 1;
      const body = source.slice(bodyStart, k);
      out += head + (state.i ? expandClass(body) : body) + (k < source.length ? ']' : '');
      idx = k + 1;
      continue;
    }
    if (ch === '(') {
      const scoped = /^\(\?([ims]*)(?:-([ims]*))?:/.exec(source.slice(idx));
      stack.push(state);
      if (scoped && (scoped[1] || scoped[2])) {
        const next = { ...state };
        for (const f of scoped[1]) next[f as keyof State] = true;
        for (const f of scoped[2] ?? '') next[f as keyof State] = false;
        if (next.m !== globalFlags.has('m')) {
          throw new SyntaxError('Scoped (?m) is not supported by this regex engine');
        }
        state = next;
        out += '(?:';
        idx += scoped[0].length;
        continue;
      }
      let headerLen = 1;
      if (source[idx + 1] === '?') {
        const c2 = source[idx + 2];
        if (c2 === ':' || c2 === '=' || c2 === '!') headerLen = 3;
        else if (c2 === '<') {
          if (source[idx + 3] === '=' || source[idx + 3] === '!') headerLen = 4;
          else {
            const nameEnd = source.indexOf('>', idx + 3);
            if (nameEnd > idx + 3) headerLen = nameEnd - idx + 1;
          }
        }
      }
      out += source.slice(idx, idx + headerLen);
      idx += headerLen;
      continue;
    }
    if (ch === ')') {
      state = stack.pop() ?? state;
      out += ch;
      idx += 1;
      continue;
    }
    if (ch === '{') {
      // Quantifier braces hold digits only; copy them so nothing inside is case-expanded.
      const q = /^\{\d*(?:,\d*)?\}/.exec(source.slice(idx));
      if (q) {
        out += q[0];
        idx += q[0].length;
        continue;
      }
    }
    if (ch === '.' && state.s) {
      out += '[\\s\\S]';
      idx += 1;
      continue;
    }
    const cp = source.codePointAt(idx) ?? 0;
    const full = String.fromCodePoint(cp);
    const alts = state.i ? otherCase(full) : [];
    out += alts.length > 0 ? `[${full}${alts.join('')}]` : full;
    idx += full.length;
  }

  const flags = [...globalFlags].filter((f) => f !== 'i' && f !== 's').join('');
  return { source: out, flags };
}

/** Expand an IPv6 address (compressed forms allowed, optional embedded IPv4 tail) into a BigInt. */
export function ipv6ToBigInt(ip: string): bigint | null {
  let addr = ip.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  // Embedded IPv4 tail, e.g. ::ffff:1.2.3.4
  const v4Tail = addr.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    if (!isValidIpv4(v4Tail[1])) return null;
    const [a, b, c, d] = v4Tail[1].split('.').map(Number);
    addr = `${addr.slice(0, -v4Tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  if (!isValidIpv6(addr)) return null;
  let groups: string[];
  if (addr.includes('::')) {
    const [head, tail] = addr.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const missing = 8 - h.length - t.length;
    if (missing < 1) return null;
    groups = [...h, ...Array(missing).fill('0'), ...t];
  } else {
    groups = addr.split(':');
  }
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(parseInt(g || '0', 16));
  }
  return value;
}

export function ipv6InCidr(ip: string, cidr: string): boolean {
  const [net, prefixStr] = cidr.trim().split('/');
  if (!net || prefixStr === undefined || !/^\d{1,3}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 128) return false;
  const a = ipv6ToBigInt(ip);
  const b = ipv6ToBigInt(net);
  if (a === null || b === null) return false;
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return a >> shift === b >> shift;
}
