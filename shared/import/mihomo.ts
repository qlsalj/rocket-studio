import { groupImportedDomains, groupImportedRules, type ParsedRuleItem } from './routeGroups';
import { sourceCategory } from '../model/routeNames';
import { parse as parseYaml } from 'yaml';
import { compileNodeFilter, tryDecompileFilterRegex } from '../compile/filters';
import { LAN_CIDRS } from '../compile/presets';
import { catalogToRuleSetEntry, findCatalogByUrl } from '../compile/rulesets';
import {
  createEmptyProject,
  dedupeName,
  DEFAULT_HEALTH_CHECK,
  generateUuid,
} from '../model/defaults';
import type {
  CachedNode,
  Chain,
  ExitRef,
  HealthCheck,
  ImportFinding,
  ImportResult,
  ManualNode,
  MihomoRuleSetSpec,
  NodeFilter,
  NodeRef,
  Policy,
  PolicyMember,
  PolicyType,
  RuleSetEntry,
  RuleType,
  Subscription,
} from '../model/types';
import { sanitizeNodeName } from '../node-parser';
import { splitRuleArgs } from '../parser';
import { inferRegionFromNodeName } from '../shadowrocket-spec';
import { mihomoProxyToUri } from '../subscription/parse';
import { inferRouteExceptions } from './exceptions';

const MIHOMO_STRUCTURAL_KEYS = new Set([
  'proxies',
  'proxy-groups',
  'proxy-providers',
  'rule-providers',
  'rules',
]);

const MIHOMO_BASE_KEYS = new Set([
  'mixed-port',
  'allow-lan',
  'mode',
  'log-level',
  'ipv6',
  'unified-delay',
  'tcp-concurrent',
  'dns',
]);

const MIHOMO_BASE_DEFAULTS: Record<string, unknown> = {
  'mixed-port': 7890,
  'allow-lan': false,
  mode: 'rule',
  'log-level': 'info',
  ipv6: false,
  'unified-delay': true,
  'tcp-concurrent': true,
  dns: {
    enable: true,
    ipv6: false,
    'enhanced-mode': 'fake-ip',
    'fake-ip-range': '198.18.0.1/16',
    'fake-ip-filter': ['*.lan', '+.local'],
    'default-nameserver': ['223.5.5.5', '119.29.29.29'],
    nameserver: ['https://223.5.5.5/dns-query', 'https://doh.pub/dns-query'],
  },
};

const MODEL_RULE_TYPES = new Set<RuleType>([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'DOMAIN-REGEX',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
  'GEOSITE',
  'DST-PORT',
  'PROCESS-NAME',
  'USER-AGENT',
  'URL-REGEX',
]);

const LAN_CIDR_KEYS = new Set(LAN_CIDRS.map((e) => `${e.type}|${e.cidr.toLowerCase()}`));

const REGEX_META_CHARS = new Set(['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']']);

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((x) => (typeof x === 'string' ? x.trim() : String(x ?? '').trim()))
    .filter(Boolean);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(recB, k) && deepEqual(recA[k], recB[k]));
  }
  return false;
}

/**
 * Extract exact literal node name from `^...$` filter regex.
 * Returns null if the pattern is not anchored with `^...$` or contains unescaped regex metacharacters.
 */
function tryExtractExactNodeName(filter: unknown): string | null {
  if (typeof filter !== 'string') return null;
  const trimmed = filter.trim();
  if (!trimmed.startsWith('^') || !trimmed.endsWith('$')) return null;
  const inner = trimmed.slice(1, -1);
  if (!inner) return null;

  let out = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\') {
      if (i + 1 >= inner.length) return null;
      const next = inner[i + 1];
      if (!REGEX_META_CHARS.has(next) && next !== '\\') return null;
      out += next;
      i += 1;
    } else if (REGEX_META_CHARS.has(ch)) {
      return null;
    } else {
      out += ch;
    }
  }
  return out || null;
}

function deriveSubNameFromUrl(url: string, fallback: string): string {
  try {
    const u = new URL(url);
    if (u.hostname) return u.hostname;
  } catch {
    // ignore
  }
  return fallback;
}

function normalizeProxyType(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : 'unknown';
  if (s === 'hy2') return 'hysteria2';
  return s || 'unknown';
}

function extractUserAgent(provider: Record<string, unknown>): string | undefined {
  const header = asRecord(provider.header);
  if (!header) return undefined;
  const ua = header['User-Agent'] ?? header['user-agent'];
  if (typeof ua === 'string' && ua.trim()) return ua.trim();
  if (Array.isArray(ua) && ua.length > 0 && typeof ua[0] === 'string' && ua[0].trim()) {
    return ua[0].trim();
  }
  return undefined;
}

function createManualNodeFromMihomoProxy(
  proxy: Record<string, unknown>,
  secrets: Record<string, string>,
  usedNames: Set<string>,
  manualNames: Set<string>,
): ManualNode | null {
  const rawName = typeof proxy.name === 'string' ? proxy.name : '';
  const sanitized = sanitizeNodeName(rawName);
  if (!sanitized) return null;
  // `HK,01` and `HK，01` are two proxies in Mihomo but sanitize to one name; give the later one
  // its own (`HK，01 2`). Callers map each original name to its node.
  const cleanName = dedupeName(sanitized, manualNames);
  manualNames.add(cleanName);

  const id = generateUuid();
  const uriSecretRef = `sec-node-${id}`;
  try {
    const uri = mihomoProxyToUri(proxy);
    secrets[uriSecretRef] = uri;
  } catch {
    // Unsupported protocol for URI conversion; store serialized JSON as fallback so secretRef exists
    secrets[uriSecretRef] = JSON.stringify(proxy);
  }

  const server = typeof proxy.server === 'string' && proxy.server.trim() ? proxy.server.trim() : undefined;
  const portNum = proxy.port !== undefined ? Number(proxy.port) : undefined;
  const port = portNum !== undefined && Number.isFinite(portNum) ? portNum : undefined;
  const type = normalizeProxyType(proxy.type);

  usedNames.add(cleanName);

  const meta: CachedNode = {
    name: cleanName,
    type,
    ...(server ? { server } : {}),
    ...(port !== undefined ? { port } : {}),
    region: inferRegionFromNodeName(cleanName),
  };

  return {
    id,
    name: cleanName,
    uriSecretRef,
    meta,
  };
}

interface PendingProviderChain {
  providerName: string;
  chainId: string;
  chainName: string;
  subscriptionId: string;
  nodeName: string;
  viaName: string;
  ambiguousFilter?: string;
  claimedByGroup: boolean;
}

interface PendingManualChain {
  chainId: string;
  chainName: string;
  manualNodeId: string;
  manualNodeName: string;
  viaName: string;
  claimedByGroup: boolean;
}

interface PendingRelayChain {
  chainId: string;
  groupName: string;
  hops: string[];
}

function normalizePolicyType(raw: unknown): PolicyType {
  const t = typeof raw === 'string' ? raw.trim().toLowerCase() : 'select';
  if (t === 'select' || t === 'url-test' || t === 'fallback' || t === 'load-balance' || t === 'random') {
    return t;
  }
  return 'select';
}

function parseHealthCheck(g: Record<string, unknown>): HealthCheck {
  const url = typeof g.url === 'string' && g.url.trim() ? g.url.trim() : DEFAULT_HEALTH_CHECK.url;
  const intervalRaw = Number(g.interval);
  const intervalSec = Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : DEFAULT_HEALTH_CHECK.intervalSec;
  const timeoutRaw = Number(g.timeout);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_HEALTH_CHECK.timeoutMs;
  const toleranceRaw = Number(g.tolerance);
  const toleranceMs =
    Number.isFinite(toleranceRaw) && toleranceRaw >= 0 ? toleranceRaw : DEFAULT_HEALTH_CHECK.toleranceMs;
  const lazy = typeof g.lazy === 'boolean' ? g.lazy : DEFAULT_HEALTH_CHECK.lazy;
  return { url, intervalSec, timeoutMs, toleranceMs, lazy };
}

function makeFilterFromRegex(subscriptionIds: string[], include?: unknown, exclude?: unknown): NodeFilter {
  const incStr = typeof include === 'string' && include.trim() ? include.trim() : undefined;
  const excStr = typeof exclude === 'string' && exclude.trim() ? exclude.trim() : undefined;
  const decompiled = tryDecompileFilterRegex(incStr, excStr);
  return {
    subscriptionIds,
    keywordGroups: decompiled.keywordGroups ?? [],
    excludeKeywords: decompiled.excludeKeywords ?? [],
    ...(decompiled.includeRegex ? { includeRegex: decompiled.includeRegex } : {}),
    ...(decompiled.excludeRegex ? { excludeRegex: decompiled.excludeRegex } : {}),
  };
}

const CASE_INSENSITIVE = /^\(\?i\)/;

/**
 * Both a group filter and a provider filter apply to the same nodes (AND for include,
 * OR for exclude). Keyword forms combine exactly; two exclude regexes are joined with |
 * when their case flags agree. Two include regexes cannot be AND-ed without lookahead
 * (not RE2), so the provider's is kept and `dropped` names what was given up.
 */
function mergeProviderFilter(
  group: NodeFilter,
  provider: NodeFilter,
): { filter: NodeFilter; dropped?: string } {
  const dropped: string[] = [];
  const hasInclude = (f: NodeFilter) => Boolean(f.includeRegex) || f.keywordGroups.length > 0;
  const hasExclude = (f: NodeFilter) => Boolean(f.excludeRegex) || f.excludeKeywords.length > 0;
  const out: NodeFilter = { subscriptionIds: provider.subscriptionIds, keywordGroups: [], excludeKeywords: [] };

  if (!hasInclude(group) || !hasInclude(provider)) {
    const src = hasInclude(provider) ? provider : group;
    out.keywordGroups = src.keywordGroups;
    if (src.includeRegex) out.includeRegex = src.includeRegex;
  } else if (
    !group.includeRegex &&
    !provider.includeRegex &&
    group.keywordGroups.length + provider.keywordGroups.length <= 3
  ) {
    out.keywordGroups = [...provider.keywordGroups, ...group.keywordGroups];
  } else {
    out.keywordGroups = provider.keywordGroups;
    if (provider.includeRegex) out.includeRegex = provider.includeRegex;
    dropped.push('包含条件');
  }

  if (!hasExclude(group) || !hasExclude(provider)) {
    const src = hasExclude(provider) ? provider : group;
    out.excludeKeywords = src.excludeKeywords;
    if (src.excludeRegex) out.excludeRegex = src.excludeRegex;
  } else if (!group.excludeRegex && !provider.excludeRegex) {
    out.excludeKeywords = [...new Set([...provider.excludeKeywords, ...group.excludeKeywords])];
  } else {
    const a = compileNodeFilter({ ...provider, keywordGroups: [] }).exclude ?? '';
    const b = compileNodeFilter({ ...group, keywordGroups: [] }).exclude ?? '';
    if (CASE_INSENSITIVE.test(a) === CASE_INSENSITIVE.test(b)) {
      const prefix = CASE_INSENSITIVE.test(a) ? '(?i)' : '';
      out.excludeRegex = `${prefix}(?:(?:${a.replace(CASE_INSENSITIVE, '')})|(?:${b.replace(CASE_INSENSITIVE, '')}))`;
    } else {
      // Mixed case-sensitivity: scope (?i:...) per branch — valid in RE2, ICU, and JS.
      const toScoped = (p: string) =>
        CASE_INSENSITIVE.test(p) ? `(?i:${p.replace(CASE_INSENSITIVE, '')})` : `(?:${p})`;
      out.excludeRegex = `(?:${toScoped(a)}|${toScoped(b)})`;
    }
  }
  return { filter: out, ...(dropped.length > 0 ? { dropped: dropped.join('和') } : {}) };
}

/**
 * Import a Mihomo / Clash YAML configuration into the intent model (Section 8.2).
 */
export function importMihomoYaml(
  text: string,
  opts?: { name?: string; ruleSetContents?: Record<string, string> },
): Omit<ImportResult, 'restoredFromMeta'> {
  const project = createEmptyProject(opts?.name || '导入的 Mihomo 配置');
  const secrets: Record<string, string> = {};
  const findings: ImportFinding[] = [];
  const usedNames = new Set<string>();
  const manualNames = new Set<string>();

  const clean = text.replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = parseYaml(clean);
  } catch {
    return { project, secrets, findings, source: 'mihomo' };
  }

  const doc = asRecord(parsed);
  if (!doc) {
    return { project, secrets, findings, source: 'mihomo' };
  }

  // ---------- 1. Base settings & passthrough (Section 5.7 & 8.2) ----------
  if (typeof doc.ipv6 === 'boolean') {
    project.settings.ipv6 = doc.ipv6;
  }

  const overrides: Record<string, unknown> = {};
  const passthroughMihomo: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(doc)) {
    if (MIHOMO_STRUCTURAL_KEYS.has(key)) continue;

    if (MIHOMO_BASE_KEYS.has(key)) {
      if (key === 'ipv6') continue;
      if (key === 'dns') {
        const defaultDns = {
          ...(MIHOMO_BASE_DEFAULTS.dns as Record<string, unknown>),
          ipv6: project.settings.ipv6,
        };
        if (!deepEqual(val, defaultDns)) {
          overrides.dns = val;
        }
      } else if (!deepEqual(val, MIHOMO_BASE_DEFAULTS[key])) {
        overrides[key] = val;
      }
    } else {
      passthroughMihomo[key] = val;
    }
  }

  project.settings.mihomo.overrides = overrides;
  if (Object.keys(passthroughMihomo).length > 0) {
    project.passthrough.mihomo = passthroughMihomo;
  }

  // ---------- 2. proxy-providers -> Subscriptions, Chain providers, Unsupported providers ----------
  const rawProviders = asRecord(doc['proxy-providers']) ?? {};
  const providerEntries = Object.entries(rawProviders);

  const urlsUsedAsLanding = new Set<string>();
  const urlPreferredName = new Map<string, string>();
  const httpProviderMeta = new Map<
    string,
    {
      url: string;
      intervalHours: number;
      userAgent?: string;
      dialerProxy?: string;
      filter?: string;
      excludeFilter?: string;
    }
  >();

  const inlineProviderManualNodes = new Map<string, ManualNode[]>();
  const unsupportedProviders = new Set<string>();

  for (const [provName, rawVal] of providerEntries) {
    const prov = asRecord(rawVal);
    if (!prov) continue;
    const provType = typeof prov.type === 'string' ? prov.type.trim().toLowerCase() : 'http';

    if (provType === 'file' || provType === 'inline') {
      unsupportedProviders.add(provName);
      if (provType === 'inline') {
        const payload = Array.isArray(prov.payload)
          ? prov.payload
          : Array.isArray(prov.proxies)
            ? prov.proxies
            : [];
        const createdNodes: ManualNode[] = [];
        for (const item of payload) {
          const itemRec = asRecord(item);
          if (!itemRec) continue;
          const mn = createManualNodeFromMihomoProxy(itemRec, secrets, usedNames, manualNames);
          if (mn) {
            project.manualNodes.push(mn);
            createdNodes.push(mn);
          }
        }
        inlineProviderManualNodes.set(provName, createdNodes);
        findings.push({
          id: generateUuid(),
          kind: 'unsupported-provider',
          message: `「${provName}」的节点直接写在配置中，已导入为 ${createdNodes.length} 个手动节点。`,
          details: { providerName: provName, providerType: 'inline', nodeCount: createdNodes.length },
        });
      } else {
        findings.push({
          id: generateUuid(),
          kind: 'unsupported-provider',
          message: `「${provName}」的节点来自本地文件，无法通过订阅链接更新，已跳过。`,
          details: { providerName: provName, providerType: 'file', path: prov.path },
        });
      }
      continue;
    }

    if (provType !== 'http') {
      unsupportedProviders.add(provName);
      findings.push({
        id: generateUuid(),
        kind: 'unsupported-provider',
        message: `暂不支持导入 ${provType} 类型的节点来源，已跳过「${provName}」。`,
        details: { providerName: provName, providerType: provType },
      });
      continue;
    }

    const url = typeof prov.url === 'string' ? prov.url.trim() : '';
    if (!url) continue;

    const override = asRecord(prov.override);
    const dialerProxy =
      override && typeof override['dialer-proxy'] === 'string' && override['dialer-proxy'].trim()
        ? override['dialer-proxy'].trim()
        : undefined;

    if (dialerProxy) {
      urlsUsedAsLanding.add(url);
    } else if (!urlPreferredName.has(url)) {
      urlPreferredName.set(url, provName);
    }

    const intervalRaw = Number(prov.interval);
    const intervalHours =
      Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.max(1, Math.round(intervalRaw / 3600)) : 24;

    httpProviderMeta.set(provName, {
      url,
      intervalHours,
      userAgent: extractUserAgent(prov),
      dialerProxy,
      filter: typeof prov.filter === 'string' ? prov.filter.trim() : undefined,
      excludeFilter:
        typeof prov['exclude-filter'] === 'string' && prov['exclude-filter'].trim()
          ? prov['exclude-filter'].trim()
          : undefined,
    });
  }

  // Create deduplicated Subscriptions by URL
  const urlToSub = new Map<string, Subscription>();
  const providerNameToSubId = new Map<string, string>();
  const pendingProviderChains = new Map<string, PendingProviderChain>();

  for (const [provName, meta] of httpProviderMeta.entries()) {
    let sub = urlToSub.get(meta.url);
    if (!sub) {
      const kind = urlsUsedAsLanding.has(meta.url) ? 'landing' : 'airport';
      const preferred = urlPreferredName.get(meta.url);
      const rawSubName =
        preferred ||
        (kind === 'landing'
          ? deriveSubNameFromUrl(meta.url, '落地订阅')
          : provName);
      const name = dedupeName(rawSubName, usedNames);
      usedNames.add(name);

      const id = generateUuid();
      const urlSecretRef = `sec-sub-${id}`;
      secrets[urlSecretRef] = meta.url;

      sub = {
        id,
        name,
        kind,
        urlSecretRef,
        ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
        updateIntervalHours: meta.intervalHours,
        shadowrocketMode: kind === 'landing' ? 'app' : 'policy-path',
      };
      urlToSub.set(meta.url, sub);
      project.subscriptions.push(sub);
    }

    if (meta.dialerProxy) {
      const exactNodeName = tryExtractExactNodeName(meta.filter);
      const strippedProvName = provName.endsWith(' · 落地')
        ? provName.slice(0, -' · 落地'.length).trim()
        : provName;
      const chainId = generateUuid();
      pendingProviderChains.set(provName, {
        providerName: provName,
        chainId,
        chainName: strippedProvName || provName,
        subscriptionId: sub.id,
        nodeName: exactNodeName ?? '',
        viaName: meta.dialerProxy,
        ambiguousFilter: exactNodeName === null ? meta.filter || '' : undefined,
        claimedByGroup: false,
      });
    } else {
      providerNameToSubId.set(provName, sub.id);
    }
  }

  // ---------- 3. proxies -> ManualNodes (+ PendingManualChains if dialer-proxy) ----------
  const manualNodeByName = new Map<string, ManualNode>();
  for (const mn of project.manualNodes) {
    manualNodeByName.set(mn.name, mn);
  }
  const pendingManualChainsByNodeName = new Map<string, PendingManualChain>();
  const rawProxies = Array.isArray(doc.proxies) ? doc.proxies : [];

  for (const item of rawProxies) {
    const proxy = asRecord(item);
    if (!proxy) continue;
    const mn = createManualNodeFromMihomoProxy(proxy, secrets, usedNames, manualNames);
    if (!mn) continue;
    project.manualNodes.push(mn);
    manualNodeByName.set(mn.name, mn);
    if (typeof proxy.name === 'string' && proxy.name.trim() !== mn.name) {
      manualNodeByName.set(proxy.name.trim(), mn);
    }

    const dialerProxy =
      typeof proxy['dialer-proxy'] === 'string' && proxy['dialer-proxy'].trim()
        ? proxy['dialer-proxy'].trim()
        : undefined;
    if (dialerProxy) {
      const chainId = generateUuid();
      const pending: PendingManualChain = {
        chainId,
        chainName: dedupeName(`${mn.name} 出口`, usedNames),
        manualNodeId: mn.id,
        manualNodeName: mn.name,
        viaName: dialerProxy,
        claimedByGroup: false,
      };
      pendingManualChainsByNodeName.set(mn.name, pending);
      if (typeof proxy.name === 'string' && proxy.name.trim() && proxy.name.trim() !== mn.name) {
        pendingManualChainsByNodeName.set(proxy.name.trim(), pending);
      }
    }
  }

  // ---------- 4. Analyze proxy-groups ----------
  const rawGroups: Record<string, unknown>[] = Array.isArray(doc['proxy-groups'])
    ? doc['proxy-groups'].map(asRecord).filter((g): g is Record<string, unknown> => g !== null)
    : [];

  // Identify chain exit select groups, relay groups, and hidden multi-filter subgroups
  const chainWrapperGroupIndices = new Set<number>();
  const relayGroupIndices = new Set<number>();
  const pendingRelays: PendingRelayChain[] = [];

  // Map groupName -> raw group for hidden subgroup detection
  const rawGroupByName = new Map<string, { idx: number; group: Record<string, unknown> }>();
  rawGroups.forEach((g, idx) => {
    const name = typeof g.name === 'string' ? g.name.trim() : '';
    if (name) rawGroupByName.set(name, { idx, group: g });
  });

  // Count references to each group across groups, rules, providers, and proxies so we only
  // fold single-use hidden subgroups (never deleting a group referenced elsewhere).
  const groupRefCount = new Map<string, number>();
  const bumpRef = (n: string) => {
    const key = n.trim();
    if (key) groupRefCount.set(key, (groupRefCount.get(key) || 0) + 1);
  };
  for (const g of rawGroups) {
    for (const m of asStringArray(g.proxies)) bumpRef(m);
  }
  for (const meta of httpProviderMeta.values()) {
    if (meta.dialerProxy) bumpRef(meta.dialerProxy);
  }
  for (const item of rawProxies) {
    const rec = asRecord(item);
    if (rec && typeof rec['dialer-proxy'] === 'string') bumpRef(rec['dialer-proxy']);
  }
  if (Array.isArray(doc.rules)) {
    for (const r of doc.rules) {
      const line = typeof r === 'string' ? r.trim() : String(r ?? '').trim();
      if (!line) continue;
      const parts = splitRuleArgs(line);
      const t = (parts[0] || '').toUpperCase();
      if (t === 'MATCH' || t === 'FINAL') {
        if (parts[1]) bumpRef(parts[1]);
      } else if (parts[2]) {
        bumpRef(parts[2]);
      }
    }
  }

  // Detect hidden filter subgroups created by Section 5.4 (`"<parentName> · <n>"`, hidden: true)
  const hiddenSubgroupIndices = new Set<number>();
  const hiddenSubgroupToFilter = new Map<string, NodeFilter>();
  for (const g of rawGroups) {
    const parentName = typeof g.name === 'string' ? g.name.trim() : '';
    if (!parentName) continue;
    const parentType = normalizePolicyType(g.type);
    const proxies = asStringArray(g.proxies);
    for (const memberName of proxies) {
      if (!memberName.startsWith(`${parentName} · `)) continue;
      if ((groupRefCount.get(memberName) || 0) !== 1) continue;
      const subEntry = rawGroupByName.get(memberName);
      if (!subEntry) continue;
      const sg = subEntry.group;
      if (sg.hidden !== true) continue;
      if (normalizePolicyType(sg.type) !== parentType) continue;
      const sgUse = asStringArray(sg.use);
      const sgProxies = asStringArray(sg.proxies);
      if (sgUse.length === 0 || sgProxies.length > 0) continue;
      // Don't fold if any referenced provider carries its own filter/exclude-filter;
      // let Pass 4b merge provider-level filters with full provider-filter finding support.
      const hasProviderLevelFilter = sgUse.some((p) => {
        const m = httpProviderMeta.get(p);
        return Boolean(m && (m.filter || m.excludeFilter));
      });
      if (hasProviderLevelFilter) continue;
      const subIds = sgUse
        .map((p) => providerNameToSubId.get(p))
        .filter((id): id is string => Boolean(id));
      if (subIds.length !== sgUse.length) continue;

      hiddenSubgroupIndices.add(subEntry.idx);
      hiddenSubgroupToFilter.set(memberName, makeFilterFromRegex(subIds, sg.filter, sg['exclude-filter']));
    }
  }

  // Pass 4a: Classify groups & allocate IDs
  const exitNameToRef = new Map<string, ExitRef>();
  const policyEntries: { policy: Policy; raw: Record<string, unknown> }[] = [];

  rawGroups.forEach((g, idx) => {
    if (hiddenSubgroupIndices.has(idx)) return;
    const name = typeof g.name === 'string' ? g.name.trim() : '';
    if (!name) return;

    const rawType = typeof g.type === 'string' ? g.type.trim().toLowerCase() : 'select';
    const useList = asStringArray(g.use);
    const proxiesList = asStringArray(g.proxies);

    // Case 1: Single-chain-provider select group -> names the Chain, does NOT create a Policy
    if (
      rawType === 'select' &&
      useList.length === 1 &&
      proxiesList.length === 0 &&
      !g.filter &&
      !g['exclude-filter'] &&
      pendingProviderChains.has(useList[0])
    ) {
      const pc = pendingProviderChains.get(useList[0])!;
      if (!pc.claimedByGroup) {
        pc.chainName = name;
        pc.claimedByGroup = true;
        usedNames.add(name);
        chainWrapperGroupIndices.add(idx);
        exitNameToRef.set(name, { kind: 'chain', chainId: pc.chainId });
        return;
      }
    }

    // Case 2: Single-manual-chain-node select group -> names the manual Chain, does NOT create a Policy
    if (
      rawType === 'select' &&
      useList.length === 0 &&
      proxiesList.length === 1 &&
      pendingManualChainsByNodeName.has(proxiesList[0])
    ) {
      const pmc = pendingManualChainsByNodeName.get(proxiesList[0])!;
      if (!pmc.claimedByGroup) {
        pmc.chainName = name;
        pmc.claimedByGroup = true;
        usedNames.add(name);
        chainWrapperGroupIndices.add(idx);
        exitNameToRef.set(name, { kind: 'chain', chainId: pmc.chainId });
        return;
      }
    }

    // Case 3: Deprecated `type: relay` group -> convert to Chain + deprecated-relay finding
    if (rawType === 'relay') {
      const hops = proxiesList;
      if (hops.length >= 2) {
        const chainId = generateUuid();
        relayGroupIndices.add(idx);
        usedNames.add(name);
        pendingRelays.push({ chainId, groupName: name, hops });
        exitNameToRef.set(name, { kind: 'chain', chainId });
        return;
      }
      // Relay with < 2 hops: still emit deprecated-relay finding and fall through as select policy
      findings.push({
        id: generateUuid(),
        kind: 'deprecated-relay',
        message: `策略组「${name}」的成员不足 2 个，无法组成中转链路（relay），已改为手动选择。`,
        details: { groupName: name, hops },
      });
    }

    // Case 4: Normal Policy
    const policyId = generateUuid();
    usedNames.add(name);
    const type = normalizePolicyType(rawType === 'relay' ? 'select' : rawType);
    const strategy =
      type === 'load-balance' &&
      (g.strategy === 'consistent-hashing' || g.strategy === 'round-robin' || g.strategy === 'sticky-sessions')
        ? g.strategy
        : undefined;

    const policy: Policy = {
      id: policyId,
      name,
      type,
      members: [],
      healthCheck: parseHealthCheck(g),
      ...(strategy ? { loadBalanceStrategy: strategy } : {}),
    };
    project.policies.push(policy);
    policyEntries.push({ policy, raw: g });
    exitNameToRef.set(name, { kind: 'policy', policyId });
  });

  // Register any chains that were NOT wrapped by a select group
  for (const pc of pendingProviderChains.values()) {
    if (!exitNameToRef.has(pc.chainName)) {
      usedNames.add(pc.chainName);
      exitNameToRef.set(pc.chainName, { kind: 'chain', chainId: pc.chainId });
    }
    exitNameToRef.set(pc.providerName, { kind: 'chain', chainId: pc.chainId });
  }
  for (const pmc of new Set(pendingManualChainsByNodeName.values())) {
    if (!exitNameToRef.has(pmc.chainName)) {
      usedNames.add(pmc.chainName);
      exitNameToRef.set(pmc.chainName, { kind: 'chain', chainId: pmc.chainId });
    }
  }

  // Lazily created placeholder subscription for unknown node names (if any)
  let fallbackSub: Subscription | null = null;
  function getOrCreateFallbackSubNode(nodeName: string): NodeRef {
    if (!fallbackSub) {
      const id = generateUuid();
      const name = dedupeName('外部节点订阅', usedNames);
      usedNames.add(name);
      fallbackSub = {
        id,
        name,
        kind: 'landing',
        urlSecretRef: `sec-sub-${id}`,
        updateIntervalHours: 24,
        shadowrocketMode: 'app',
        cache: { fetchedAt: new Date().toISOString(), nodes: [] },
      };
      project.subscriptions.push(fallbackSub);
      findings.push({
        id: generateUuid(),
        kind: 'missing-sub-url',
        message: `部分节点只有名称，已放入临时订阅「${name}」。请补充订阅链接以匹配节点。`,
        ref: { kind: 'subscription', id },
        details: { subscriptionName: name },
      });
    }
    const clean = sanitizeNodeName(nodeName);
    if (fallbackSub.cache && !fallbackSub.cache.nodes.some((n) => n.name === clean)) {
      fallbackSub.cache.nodes.push({
        name: clean,
        type: 'unknown',
        region: inferRegionFromNodeName(clean),
      });
    }
    return { kind: 'sub', subscriptionId: fallbackSub.id, nodeName: clean };
  }

  function resolveExitRefByName(targetName: string): ExitRef {
    const trimmed = targetName.trim();
    const upper = trimmed.toUpperCase();
    if (upper === 'DIRECT') return { kind: 'builtin', name: 'DIRECT' };
    if (upper === 'REJECT' || upper.startsWith('REJECT-')) return { kind: 'builtin', name: 'REJECT' };

    const known = exitNameToRef.get(trimmed);
    if (known) return known;

    const mn = manualNodeByName.get(trimmed);
    if (mn) return { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } };

    // Case-insensitive lookup fallback
    for (const [k, v] of exitNameToRef.entries()) {
      if (k.toUpperCase() === upper) return v;
    }

    return { kind: 'node', node: getOrCreateFallbackSubNode(trimmed) };
  }

  function resolveNodeRefByName(name: string): NodeRef {
    const trimmed = name.trim();
    const mn = manualNodeByName.get(trimmed);
    if (mn) return { kind: 'manual', manualNodeId: mn.id };
    return getOrCreateFallbackSubNode(trimmed);
  }

  // Pass 4b: Populate Policy members
  for (const { policy, raw } of policyEntries) {
    const members: PolicyMember[] = [];
    const proxiesList = asStringArray(raw.proxies);
    const useList = asStringArray(raw.use);

    for (const mName of proxiesList) {
      // Inline merged hidden filter subgroup
      const mergedFilter = hiddenSubgroupToFilter.get(mName);
      if (mergedFilter) {
        members.push({ kind: 'filter', filter: mergedFilter });
        continue;
      }

      const ref = resolveExitRefByName(mName);
      if (ref.kind === 'builtin') {
        members.push({ kind: 'builtin', name: ref.name });
      } else if (ref.kind === 'policy') {
        members.push({ kind: 'policy', policyId: ref.policyId });
      } else if (ref.kind === 'chain') {
        members.push({ kind: 'chain', chainId: ref.chainId });
      } else {
        members.push({ kind: 'node', node: ref.node });
      }
    }

    if (useList.length > 0) {
      const subIds: string[] = [];
      // Providers with their own filter / exclude-filter: one filter member per distinct
      // pair, combined with the group's filter, so the restriction survives re-export.
      const filteredBuckets = new Map<string, { subIds: string[]; filter?: string; excludeFilter?: string }>();
      for (const provName of useList) {
        const subId = providerNameToSubId.get(provName);
        const meta = httpProviderMeta.get(provName);
        if (subId && meta && !meta.dialerProxy && (meta.filter || meta.excludeFilter)) {
          const key = `${meta.filter ?? ''}\u0000${meta.excludeFilter ?? ''}`;
          const bucket = filteredBuckets.get(key) ?? { subIds: [], filter: meta.filter, excludeFilter: meta.excludeFilter };
          if (!bucket.subIds.includes(subId)) bucket.subIds.push(subId);
          filteredBuckets.set(key, bucket);
          continue;
        }
        if (subId) {
          if (!subIds.includes(subId)) subIds.push(subId);
          continue;
        }
        const inlineNodes = inlineProviderManualNodes.get(provName);
        if (inlineNodes) {
          for (const mn of inlineNodes) {
            members.push({ kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } });
          }
          continue;
        }
        const pc = pendingProviderChains.get(provName);
        if (pc) {
          members.push({ kind: 'chain', chainId: pc.chainId });
        }
      }
      if (subIds.length > 0) {
        members.push({
          kind: 'filter',
          filter: makeFilterFromRegex(subIds, raw.filter, raw['exclude-filter']),
        });
      }
      for (const bucket of filteredBuckets.values()) {
        const merged = mergeProviderFilter(
          makeFilterFromRegex(bucket.subIds, raw.filter, raw['exclude-filter']),
          makeFilterFromRegex(bucket.subIds, bucket.filter, bucket.excludeFilter),
        );
        members.push({ kind: 'filter', filter: merged.filter });
        if (merged.dropped) {
          findings.push({
            id: generateUuid(),
            kind: 'provider-filter',
            message: `策略组「${policy.name}」自己的筛选和 provider 的筛选（${[bucket.filter, bucket.excludeFilter].filter(Boolean).join(' / ')}）无法合成一条 RE2 正则，已只保留 provider 的${merged.dropped}，请在策略组里检查筛选`,
            ref: { kind: 'policy', id: policy.id },
          });
        }
      }
    }

    policy.members = members;
  }

  // Pass 4c: Materialize Chains (from chain providers, manual dialer-proxy nodes, and relay groups)
  for (const pc of pendingProviderChains.values()) {
    const chain: Chain = {
      id: pc.chainId,
      name: pc.chainName,
      landing: {
        kind: 'sub',
        subscriptionId: pc.subscriptionId,
        nodeName: pc.nodeName,
      },
      via: resolveExitRefByName(pc.viaName),
    };
    project.chains.push(chain);

    if (pc.ambiguousFilter !== undefined) {
      findings.push({
        id: generateUuid(),
        kind: 'ambiguous-chain-landing',
        message: `链路「${chain.name}」的 provider 筛选「${pc.ambiguousFilter || '(空)'}」不是精确节点名，请在节点列表中选择落地节点`,
        ref: { kind: 'chain', id: chain.id },
        details: {
          providerName: pc.providerName,
          filter: pc.ambiguousFilter,
          dialerProxy: pc.viaName,
        },
      });
    }
  }

  for (const pmc of new Set(pendingManualChainsByNodeName.values())) {
    const chain: Chain = {
      id: pmc.chainId,
      name: pmc.chainName,
      landing: { kind: 'manual', manualNodeId: pmc.manualNodeId },
      via: resolveExitRefByName(pmc.viaName),
    };
    project.chains.push(chain);
  }

  for (const relay of pendingRelays) {
    const landingHop = relay.hops[relay.hops.length - 1];
    const preceding = relay.hops.slice(0, -1);

    let viaRef: ExitRef;
    if (preceding.length === 1) {
      viaRef = resolveExitRefByName(preceding[0]);
    } else {
      // Multi-hop relay [A, B, ..., Landing]: build chained hops from left to right
      let accVia: ExitRef = resolveExitRefByName(preceding[0]);
      for (let i = 1; i < preceding.length; i += 1) {
        const hopName = preceding[i];
        const hopChainId = generateUuid();
        const hopChainName = dedupeName(`${relay.groupName} · 跳${i}`, usedNames);
        usedNames.add(hopChainName);
        const hopChain: Chain = {
          id: hopChainId,
          name: hopChainName,
          landing: resolveNodeRefByName(hopName),
          via: accVia,
        };
        project.chains.push(hopChain);
        accVia = { kind: 'chain', chainId: hopChainId };
      }
      viaRef = accVia;
    }

    const chain: Chain = {
      id: relay.chainId,
      name: relay.groupName,
      landing: resolveNodeRefByName(landingHop),
      via: viaRef,
    };
    project.chains.push(chain);

    findings.push({
      id: generateUuid(),
      kind: 'deprecated-relay',
      message: `策略组「${relay.groupName}」使用了已废弃的 relay 类型，已转换为链路（导出 Mihomo 时将改用 dialer-proxy）`,
      ref: { kind: 'chain', id: chain.id },
      details: { groupName: relay.groupName, hops: relay.hops },
    });
  }

  // ---------- 5. rule-providers -> settings.ruleSets ----------
  const rawRuleProviders = asRecord(doc['rule-providers']) ?? {};
  const ruleProviderMap = new Map<string, RuleSetEntry>();
  const existingRuleSetIds = new Set<string>();
  const existingRuleSetNames = new Set<string>();

  for (const [rpName, rawVal] of Object.entries(rawRuleProviders)) {
    const rp = asRecord(rawVal);
    if (!rp) continue;
    const url = typeof rp.url === 'string' ? rp.url.trim() : '';
    const rawBehavior = typeof rp.behavior === 'string' ? rp.behavior.trim().toLowerCase() : 'classical';
    const behavior: MihomoRuleSetSpec['behavior'] =
      rawBehavior === 'domain' || rawBehavior === 'ipcidr' ? rawBehavior : 'classical';
    const rawFormat = typeof rp.format === 'string' ? rp.format.trim().toLowerCase() : 'yaml';
    const format: MihomoRuleSetSpec['format'] =
      rawFormat === 'text' || rawFormat === 'mrs' ? rawFormat : 'yaml';

    const catalogItem = url ? findCatalogByUrl(url) : undefined;
    let entry: RuleSetEntry;
    if (catalogItem) {
      const base = catalogToRuleSetEntry(catalogItem);
      entry = {
        ...base,
        name: rpName,
        mihomo: base.mihomo ?? (url ? { url, behavior, format } : undefined),
      };
    } else {
      entry = {
        id: generateUuid(),
        name: dedupeName(rpName, existingRuleSetNames),
        category: url ? sourceCategory(url) : undefined,
        ...(url ? { mihomo: { url, behavior, format } } : {}),
      };
    }

    if (!existingRuleSetIds.has(entry.id)) {
      existingRuleSetIds.add(entry.id);
      existingRuleSetNames.add(entry.name);
      project.settings.ruleSets.push(entry);
    }
    ruleProviderMap.set(rpName, entry);
    ruleProviderMap.set(rpName.toUpperCase(), entry);
  }

  // ---------- 6. rules -> routes & final ----------
  const rawRules = Array.isArray(doc.rules)
    ? doc.rules.map((r) => (typeof r === 'string' ? r.trim() : String(r ?? '').trim())).filter(Boolean)
    : [];

  interface TokenizedRule {
    rawLine: string;
    type: string;
    parts: string[];
  }

  const tokenized: TokenizedRule[] = rawRules.map((line) => {
    const parts = splitRuleArgs(line);
    return {
      rawLine: line,
      type: (parts[0] || '').toUpperCase(),
      parts,
    };
  });

  const parsedItems: ParsedRuleItem[] = [];

  for (let i = 0; i < tokenized.length; i += 1) {
    const cur = tokenized[i];

    // MATCH / FINAL -> project.final
    if (cur.type === 'MATCH' || cur.type === 'FINAL') {
      const target = cur.parts[1];
      if (target) {
        project.final = resolveExitRefByName(target);
      }
      continue;
    }

    // Preset: LAN (6 consecutive private CIDR lines with identical target)
    if (i + LAN_CIDRS.length <= tokenized.length) {
      const slice = tokenized.slice(i, i + LAN_CIDRS.length);
      const firstTarget = slice[0].parts[2];
      if (
        firstTarget &&
        slice.every(
          (r) =>
            (r.type === 'IP-CIDR' || r.type === 'IP-CIDR6') &&
            r.parts[2] === firstTarget &&
            LAN_CIDR_KEYS.has(`${r.type}|${(r.parts[1] || '').toLowerCase()}`),
        )
      ) {
        const uniqueKeys = new Set(slice.map((r) => `${r.type}|${(r.parts[1] || '').toLowerCase()}`));
        if (uniqueKeys.size === LAN_CIDRS.length) {
          parsedItems.push({
            targetName: firstTarget,
            match: { kind: 'preset', preset: 'lan' },
            routeNameHint: '局域网',
          });
          i += LAN_CIDRS.length - 1;
          continue;
        }
      }
    }

    // Preset: CN (GEOSITE,CN,T followed by GEOIP,CN,T)
    if (i + 1 < tokenized.length) {
      const next = tokenized[i + 1];
      if (
        cur.type === 'GEOSITE' &&
        (cur.parts[1] || '').toUpperCase() === 'CN' &&
        next.type === 'GEOIP' &&
        (next.parts[1] || '').toUpperCase() === 'CN' &&
        cur.parts[2] &&
        cur.parts[2] === next.parts[2]
      ) {
        parsedItems.push({
          targetName: cur.parts[2],
          match: { kind: 'preset', preset: 'cn' },
          routeNameHint: '国内',
        });
        i += 1;
        continue;
      }
    }

    if (cur.parts.length < 3) {
      const fallbackTarget = cur.parts[1] || 'DIRECT';
      parsedItems.push({
        targetName: fallbackTarget,
        match: { kind: 'raw', target: 'mihomo', line: cur.rawLine },
      });
      findings.push({
        id: generateUuid(),
        kind: 'raw-rule',
        message: `无法解析的 Mihomo 规则已原样保留：${cur.rawLine}`,
        details: { target: 'mihomo', line: cur.rawLine },
      });
      continue;
    }

    const value = cur.parts[1];
    const targetName = cur.parts[2];
    const options = cur.parts.slice(3).map((o) => o.toLowerCase());
    const hasNoResolve = options.includes('no-resolve');
    const extraOptions = options.filter((o) => o !== 'no-resolve');

    // RULE-SET
    if (cur.type === 'RULE-SET' && extraOptions.length === 0) {
      const entry = ruleProviderMap.get(value) ?? ruleProviderMap.get(value.toUpperCase());
      if (entry) {
        parsedItems.push({
          targetName,
          match: {
            kind: 'ruleset',
            ruleSetId: entry.id,
            ...(hasNoResolve ? { noResolve: true } : {}),
          },
        });
        continue;
      }
    }

    // Known RuleType
    const normalizedType = cur.type === 'DEST-PORT' ? 'DST-PORT' : cur.type;
    if (MODEL_RULE_TYPES.has(normalizedType as RuleType) && extraOptions.length === 0) {
      parsedItems.push({
        targetName,
        match: {
          kind: 'rule',
          type: normalizedType as RuleType,
          value,
          ...(hasNoResolve ? { noResolve: true } : {}),
        },
      });
      continue;
    }

    // Unknown rule type -> raw (target: 'mihomo')
    parsedItems.push({
      targetName,
      match: { kind: 'raw', target: 'mihomo', line: cur.rawLine },
    });
    findings.push({
      id: generateUuid(),
      kind: 'raw-rule',
      message: `规则类型「${cur.type || 'UNKNOWN'}」暂不支持编辑，导出 Mihomo 配置时会原样保留：${cur.rawLine}`,
      details: { target: 'mihomo', line: cur.rawLine },
    });
  }

  project.routes = groupImportedRules(parsedItems, project.settings.ruleSets, resolveExitRefByName);

  inferRouteExceptions(project, opts?.ruleSetContents);
  project.routes = groupImportedDomains(project.routes);

  return { project, secrets, findings, source: 'mihomo' };
}
