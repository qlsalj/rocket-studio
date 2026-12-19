import { groupImportedDomains, groupImportedRules, type ParsedRuleItem } from './routeGroups';
import { sourceCategory } from '../model/routeNames';
import { tryDecompileFilterRegex } from '../compile/filters';
import { CN_ACL4SSR_URL, LAN_CIDRS } from '../compile/presets';
import { catalogToRuleSetEntry, findCatalogByUrl } from '../compile/rulesets';
import { DEFAULT_STRICT_TEMPLATE } from '../github-catalog';
import {
  createEmptyProject,
  dedupeName,
  DEFAULT_HEALTH_CHECK,
  generateUuid,
} from '../model/defaults';
import type {
  CachedNode,
  ExitRef,
  HealthCheck,
  ImportFinding,
  ImportResult,
  ManualNode,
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
import { parseShadowrocketConf } from '../parser';
import { serializeRule } from '../serializer';
import {
  inferRegionFromNodeName,
  KNOWN_GENERAL_KEYS,
  normalizeGitHubUrl,
} from '../shadowrocket-spec';
import { mihomoProxyToUri } from '../subscription/parse';
import type { ProxyGroup } from '../types';
import { inferRouteExceptions } from './exceptions';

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
const NORMALIZED_CN_ACL4SSR_URL = normalizeGitHubUrl(CN_ACL4SSR_URL).normalized.trim();

const CORE_SR_SECTIONS = new Set(['general', 'proxy', 'proxy group', 'rule']);

let cachedDefaultGeneralMap: Map<string, string> | null = null;
function getDefaultGeneralMap(): Map<string, string> {
  if (!cachedDefaultGeneralMap) {
    const parsed = parseShadowrocketConf(DEFAULT_STRICT_TEMPLATE, 'default');
    cachedDefaultGeneralMap = new Map<string, string>();
    for (const entry of parsed.general) {
      cachedDefaultGeneralMap.set(entry.key.trim().toLowerCase(), entry.value.trim());
    }
  }
  return cachedDefaultGeneralMap;
}

function deriveSubNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname) return u.hostname;
  } catch {
    // ignore
  }
  return '订阅';
}

function deriveRuleSetNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const segments = u.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || u.hostname;
    const stripped = last.replace(/\.(list|txt|yaml|yml|conf|mrs)$/i, '');
    if (stripped) return stripped;
  } catch {
    // ignore
  }
  return '自定义规则集';
}

function extractLeadingCommentTitle(comment?: string): string | undefined {
  if (!comment) return undefined;
  const lines = comment
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:#|;|\/\/)+\s*/, '').trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : undefined;
}

/**
 * Extract non-core sections (e.g. [Host], [URL Rewrite], [Header Rewrite], [MITM], [Script], [Replica])
 * in their original order from raw Shadowrocket conf text for lossless passthrough.
 */
function extractPassthroughSections(text: string): { name: string; lines: string[] }[] {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n');
  const sections: { name: string; lines: string[] }[] = [];
  let current: { name: string; lines: string[] } | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      const name = secMatch[1].trim();
      if (CORE_SR_SECTIONS.has(name.toLowerCase())) {
        current = null;
      } else {
        current = { name, lines: [] };
        sections.push(current);
      }
      continue;
    }
    if (current) {
      current.lines.push(rawLine);
    }
  }

  // Trim trailing blank lines on each section
  return sections
    .map((sec) => {
      const trimmedLines = sec.lines.slice();
      while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1].trim() === '') {
        trimmedLines.pop();
      }
      while (trimmedLines.length > 0 && trimmedLines[0].trim() === '') {
        trimmedLines.shift();
      }
      return { name: sec.name, lines: trimmedLines };
    })
    .filter((sec) => sec.lines.length > 0);
}

const SR_PROXY_VERBATIM_KEYS = new Set([
  'password',
  'obfs-password',
  'auth',
  'auth-str',
  'uuid',
  'username',
  'pbk',
  'sid',
  'secret',
  'token',
]);

function splitProxyParams(rhs: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < rhs.length; i += 1) {
    const ch = rhs[i];
    if (ch === '"' && (i === 0 || rhs[i - 1] !== '\\')) {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ',' && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Convert a Shadowrocket `[Proxy]` line (`Name = protocol, server, port, key=value, ...`)
 * into a standard URI and CachedNode metadata.
 */
export function shadowrocketProxyLineToManualNodeData(
  line: string,
): { name: string; uri: string; meta: CachedNode } | null {
  const eq = line.indexOf('=');
  if (eq <= 0) return null;
  const rawName = line.slice(0, eq).trim();
  const name = sanitizeNodeName(rawName);
  if (!name) return null;

  // Preserve trailing spaces in credential values (e.g. `password= secret `)
  const rhs = line.slice(eq + 1).replace(/\r$/, '');
  const rawParts = splitProxyParams(rhs).filter((s) => s.trim().length > 0);
  if (rawParts.length < 3) return null;

  const rawProto = rawParts[0].trim().toLowerCase();
  const protocol = rawProto === 'hy2' ? 'hysteria2' : rawProto;
  const server = rawParts[1].trim().replace(/^\[|\]$/g, '');
  const port = Number(rawParts[2].trim());
  if (!server || !Number.isFinite(port)) return null;

  const kv: Record<string, string> = {};
  for (const rawToken of rawParts.slice(3)) {
    const token = rawToken.replace(/^\s+/, '');
    const idx = token.indexOf('=');
    if (idx > 0) {
      const k = token.slice(0, idx).trim().toLowerCase();
      const rawVal = token.slice(idx + 1);
      const trimmedVal = rawVal.trim();
      if (trimmedVal.length >= 2 && trimmedVal.startsWith('"') && trimmedVal.endsWith('"')) {
        kv[k] = trimmedVal.slice(1, -1);
      } else {
        kv[k] = SR_PROXY_VERBATIM_KEYS.has(k) ? rawVal : trimmedVal;
      }
    }
  }

  const proxyObj: Record<string, unknown> = {
    name,
    type: protocol,
    server,
    port,
  };

  const isTrue = (v?: string) => v === 'true' || v === '1';

  if (protocol === 'ss') {
    proxyObj.cipher = kv['encrypt-method'] || kv.method || 'aes-256-gcm';
    proxyObj.password = kv.password || '';
    if (kv.obfs) {
      proxyObj.plugin = 'obfs';
      proxyObj['plugin-opts'] = {
        mode: kv.obfs,
        ...(kv['obfs-host'] ? { host: kv['obfs-host'] } : {}),
      };
    }
  } else if (protocol === 'vmess') {
    proxyObj.uuid = kv.username || kv.uuid || '';
    proxyObj.cipher = kv.method || 'auto';
    const alterIdNum = kv.alterid ? Number(kv.alterid) : 0;
    proxyObj.alterId = Number.isFinite(alterIdNum) ? alterIdNum : 0;
    if (isTrue(kv.tls)) proxyObj.tls = true;
    if (kv.sni || kv.peer) proxyObj.servername = kv.sni || kv.peer;
    if (isTrue(kv['skip-cert-verify'])) proxyObj['skip-cert-verify'] = true;
    if (isTrue(kv.ws)) {
      proxyObj.network = 'ws';
      const wsOpts: Record<string, unknown> = {};
      if (kv['ws-path']) wsOpts.path = kv['ws-path'];
      if (kv['ws-headers']) {
        const hostMatch = kv['ws-headers'].match(/host\s*:\s*([^|;]+)/i);
        if (hostMatch) wsOpts.headers = { Host: hostMatch[1].trim() };
      }
      proxyObj['ws-opts'] = wsOpts;
    }
  } else if (protocol === 'trojan') {
    proxyObj.password = kv.password || '';
    if (kv.sni || kv.peer) proxyObj.sni = kv.sni || kv.peer;
    if (isTrue(kv['skip-cert-verify'])) proxyObj['skip-cert-verify'] = true;
    if (isTrue(kv.ws)) {
      proxyObj.network = 'ws';
      const wsOpts: Record<string, unknown> = {};
      if (kv['ws-path']) wsOpts.path = kv['ws-path'];
      if (kv['ws-headers']) {
        const hostMatch = kv['ws-headers'].match(/host\s*:\s*([^|;]+)/i);
        if (hostMatch) wsOpts.headers = { Host: hostMatch[1].trim() };
      }
      proxyObj['ws-opts'] = wsOpts;
    }
  } else if (protocol === 'vless') {
    proxyObj.uuid = kv.username || kv.uuid || '';
    if (isTrue(kv.tls) || kv.pbk) proxyObj.tls = true;
    if (kv.sni || kv.peer) proxyObj.servername = kv.sni || kv.peer;
    if (kv.flow) proxyObj.flow = kv.flow;
    if (kv.fp) proxyObj['client-fingerprint'] = kv.fp;
    if (kv.pbk) {
      proxyObj['reality-opts'] = {
        'public-key': kv.pbk,
        ...(kv.sid ? { 'short-id': kv.sid } : {}),
      };
    }
    if (isTrue(kv['skip-cert-verify'])) proxyObj['skip-cert-verify'] = true;
    if (isTrue(kv.ws)) {
      proxyObj.network = 'ws';
      const wsOpts: Record<string, unknown> = {};
      if (kv['ws-path']) wsOpts.path = kv['ws-path'];
      if (kv['ws-headers']) {
        const hostMatch = kv['ws-headers'].match(/host\s*:\s*([^|;]+)/i);
        if (hostMatch) wsOpts.headers = { Host: hostMatch[1].trim() };
      }
      proxyObj['ws-opts'] = wsOpts;
    }
  } else if (protocol === 'hysteria2') {
    proxyObj.password = kv.password || kv.auth || '';
    if (kv.sni || kv.peer) proxyObj.sni = kv.sni || kv.peer;
    if (kv.obfs) proxyObj.obfs = kv.obfs;
    if (kv['obfs-password']) proxyObj['obfs-password'] = kv['obfs-password'];
    if (isTrue(kv['skip-cert-verify'])) proxyObj['skip-cert-verify'] = true;
  } else if (protocol === 'tuic') {
    proxyObj.uuid = kv.uuid || kv.username || '';
    if (kv.password) proxyObj.password = kv.password;
    if (kv.sni || kv.peer) proxyObj.sni = kv.sni || kv.peer;
    if (kv['congestion-controller']) proxyObj['congestion-controller'] = kv['congestion-controller'];
    if (isTrue(kv['skip-cert-verify'])) proxyObj['skip-cert-verify'] = true;
  }

  let uri: string;
  try {
    uri = mihomoProxyToUri(proxyObj);
  } catch {
    // Fallback for protocols not convertible by mihomoProxyToUri (e.g. http/socks5/snell)
    uri = line.trim();
  }

  const meta: CachedNode = {
    name,
    type: protocol,
    server,
    port,
    region: inferRegionFromNodeName(name),
  };

  return { name, uri, meta };
}

function normalizePolicyType(raw: string): PolicyType {
  const t = raw.trim().toLowerCase();
  if (t === 'select' || t === 'url-test' || t === 'fallback' || t === 'load-balance' || t === 'random') {
    return t;
  }
  return 'select';
}

function parseHealthCheck(g: ProxyGroup): HealthCheck {
  return {
    url: g.url && g.url.trim() ? g.url.trim() : DEFAULT_HEALTH_CHECK.url,
    intervalSec:
      g.interval !== undefined && Number.isFinite(g.interval) && g.interval > 0
        ? g.interval
        : DEFAULT_HEALTH_CHECK.intervalSec,
    // Shadowrocket timeout is in seconds; model stores milliseconds
    timeoutMs:
      g.timeout !== undefined && Number.isFinite(g.timeout) && g.timeout > 0
        ? Math.round(g.timeout * 1000)
        : DEFAULT_HEALTH_CHECK.timeoutMs,
    toleranceMs:
      g.tolerance !== undefined && Number.isFinite(g.tolerance) && g.tolerance >= 0
        ? g.tolerance
        : DEFAULT_HEALTH_CHECK.toleranceMs,
    lazy: DEFAULT_HEALTH_CHECK.lazy,
  };
}

function makeFilterFromSrRegex(subscriptionIds: string[], regex?: string): NodeFilter {
  if (!regex?.trim()) return { subscriptionIds, keywordGroups: [], excludeKeywords: [] };
  const decompiled = tryDecompileFilterRegex(regex);
  return {
    subscriptionIds,
    keywordGroups: decompiled.keywordGroups ?? [],
    excludeKeywords: decompiled.excludeKeywords ?? [],
    ...(decompiled.includeRegex ? { includeRegex: decompiled.includeRegex } : {}),
    ...(decompiled.excludeRegex ? { excludeRegex: decompiled.excludeRegex } : {}),
  };
}

interface MergedSubgroupRun {
  /** Index in parent.members where this merged run starts */
  startMemberIdx: number;
  /** Number of consecutive members in parent.members replaced by this filter */
  length: number;
  policyPaths: string[];
  regex?: string;
}

/**
 * Import a Shadowrocket `.conf` configuration into the intent model (Section 8.3).
 */
export function importShadowrocketConf(
  text: string,
  opts?: { name?: string; ruleSetContents?: Record<string, string> },
): Omit<ImportResult, 'restoredFromMeta'> {
  const parsed = parseShadowrocketConf(text, opts?.name || '导入的小火箭配置');
  const project = createEmptyProject(opts?.name || '导入的小火箭配置');
  const secrets: Record<string, string> = {};
  const findings: ImportFinding[] = [];
  const usedNames = new Set<string>();

  // ---------- 1. [General] -> ipv6, generalOverrides, passthrough.shadowrocket.general ----------
  // Keep the config's own [General] as is (keys and order); exporting must not add template keys.
  project.settings.shadowrocket.generalBase = 'imported';
  const defaultGeneral = getDefaultGeneralMap();
  const passthroughGeneral: { key: string; value: string }[] = [];

  for (const entry of parsed.general) {
    if (!entry.enabled) continue;
    const rawKey = entry.key.trim();
    const keyLower = rawKey.toLowerCase();
    const val = entry.value.trim();

    if (keyLower === 'ipv6') {
      project.settings.ipv6 = val.toLowerCase() === 'true' || val === '1';
      project.settings.shadowrocket.generalOverrides[rawKey] = val; // keeps its position
      continue;
    }

    const isKnown = Object.prototype.hasOwnProperty.call(KNOWN_GENERAL_KEYS, keyLower) || defaultGeneral.has(keyLower);
    if (isKnown) {
      project.settings.shadowrocket.generalOverrides[rawKey] = val;
    } else {
      passthroughGeneral.push({ key: rawKey, value: val });
    }
  }

  // ---------- 2. Non-core sections -> passthrough.shadowrocket.sections ----------
  const passthroughSections = extractPassthroughSections(text);
  if (passthroughGeneral.length > 0 || passthroughSections.length > 0) {
    project.passthrough.shadowrocket = {
      ...(passthroughGeneral.length > 0 ? { general: passthroughGeneral } : {}),
      ...(passthroughSections.length > 0 ? { sections: passthroughSections } : {}),
    };
  }

  // ---------- 3. [Proxy] section lines -> ManualNodes ----------
  const manualNodeByNameUpper = new Map<string, ManualNode>();
  for (const sec of parsed.extraSections) {
    if (sec.name.trim().toLowerCase() !== 'proxy') continue;
    for (const rawLine of sec.lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('//')) {
        continue;
      }
      // Keep trailing whitespace intact so credentials with trailing spaces survive import
      const data = shadowrocketProxyLineToManualNodeData(rawLine.replace(/^\s+/, '').replace(/\r$/, ''));
      if (!data) continue;
      const id = generateUuid();
      const uriSecretRef = `sec-node-${id}`;
      secrets[uriSecretRef] = data.uri;
      const mn: ManualNode = {
        id,
        name: data.name,
        uriSecretRef,
        meta: data.meta,
      };
      project.manualNodes.push(mn);
      manualNodeByNameUpper.set(mn.name.toUpperCase(), mn);
      usedNames.add(mn.name);
    }
  }

  // ---------- 4. Analyze [Proxy Group] & detect "<P> · <订阅名>" subgroups (reverse of Section 6.3) ----------
  const enabledGroups = parsed.proxyGroups.filter((g) => g.enabled);
  const groupByName = new Map<string, ProxyGroup>();
  // use=true changes the entire member list to home-screen subscription
  // names. They do not reference policies, nodes or built-in exits.
  const namedSources = new Map<ProxyGroup, string[]>();
  for (const g of enabledGroups) {
    groupByName.set(g.name.trim(), g);
    if (/^(true|1)$/i.test(g.extraParams.use ?? '')) {
      const names = [...new Set(g.members.map(m => m.trim()).filter(Boolean))];
      // Never expose a misplaced provider URL as a subscription label.
      const valid = !names.some(n => n.includes('://') || /[=\u0000-\u001f\u007f\u2028\u2029]/.test(n));
      namedSources.set(g, valid ? names : []);
      if (valid) for (const name of names) usedNames.add(name);
    }
  }

  // Count how many times each group name is referenced across groups and rules
  const groupRefCount = new Map<string, number>();
  for (const g of enabledGroups) {
    if (namedSources.has(g)) continue;
    for (const m of g.members) {
      groupRefCount.set(m.trim(), (groupRefCount.get(m.trim()) || 0) + 1);
    }
  }
  for (const r of parsed.rules) {
    if (!r.enabled) continue;
    const pol = r.policy.trim();
    if (pol) groupRefCount.set(pol, (groupRefCount.get(pol) || 0) + 1);
  }

  const mergedSubgroupNames = new Set<string>();
  const parentMergedRuns = new Map<string, MergedSubgroupRun[]>();
  const urlPreferredSubName = new Map<string, string>();

  for (const parent of enabledGroups) {
    if (namedSources.has(parent)) continue;
    const parentName = parent.name.trim();

    const runs: MergedSubgroupRun[] = [];
    let i = 0;

    while (i < parent.members.length) {
      const mName = parent.members[i].trim();
      const base = parentName + ' · ';
      const prefix = mName.startsWith('辅助 · ' + base) ? '辅助 · ' + base : base;
      const sg = mName.startsWith(prefix) ? groupByName.get(mName) : undefined;

      if (
        sg && !namedSources.has(sg) &&
        normalizePolicyType(sg.type) === normalizePolicyType(parent.type) &&
        sg.policyPath &&
        sg.policyPath.trim() &&
        sg.members.length === 0 &&
        (groupRefCount.get(mName) || 0) === 1
      ) {
        const baseRegex = (sg.policyRegexFilter || '').trim();
        const runGroups: { name: string; subLabel: string; group: ProxyGroup }[] = [
          { name: mName, subLabel: mName.slice(prefix.length).trim(), group: sg },
        ];

        let j = i + 1;
        while (j < parent.members.length) {
          const nextName = parent.members[j].trim();
          const nextSg = nextName.startsWith(prefix) ? groupByName.get(nextName) : undefined;
          if (
            nextSg && !namedSources.has(nextSg) &&
            normalizePolicyType(nextSg.type) === normalizePolicyType(parent.type) &&
            nextSg.policyPath &&
            nextSg.policyPath.trim() &&
            nextSg.members.length === 0 &&
            (groupRefCount.get(nextName) || 0) === 1 &&
            (nextSg.policyRegexFilter || '').trim() === baseRegex
          ) {
            runGroups.push({
              name: nextName,
              subLabel: nextName.slice(prefix.length).trim(),
              group: nextSg,
            });
            j += 1;
          } else {
            break;
          }
        }

        if (runGroups.length >= 2) {
          const policyPaths: string[] = [];
          for (const item of runGroups) {
            mergedSubgroupNames.add(item.name);
            const url = item.group.policyPath!.trim();
            policyPaths.push(url);
            if (item.subLabel && !urlPreferredSubName.has(url)) {
              urlPreferredSubName.set(url, item.subLabel);
            }
          }
          runs.push({
            startMemberIdx: i,
            length: runGroups.length,
            policyPaths,
            regex: baseRegex || undefined,
          });
          i = j;
          continue;
        }
      }

      i += 1;
    }

    if (runs.length > 0) {
      parentMergedRuns.set(parentName, runs);
    }
  }

  // ---------- 5. Deduplicate named and URL sources separately ----------
  const urlToSub = new Map<string, Subscription>();

  function getOrCreatePolicyPathSub(url: string, updateIntervalSec?: number): Subscription {
    const trimmedUrl = url.trim();
    const existing = urlToSub.get(trimmedUrl);
    if (existing) return existing;

    const preferred = urlPreferredSubName.get(trimmedUrl);
    const rawName = preferred || deriveSubNameFromUrl(trimmedUrl);
    const name = dedupeName(rawName, usedNames);
    usedNames.add(name);

    const id = generateUuid();
    const urlSecretRef = `sec-sub-${id}`;
    secrets[urlSecretRef] = trimmedUrl;

    const updateIntervalHours =
      updateIntervalSec !== undefined && Number.isFinite(updateIntervalSec) && updateIntervalSec > 0
        ? Math.max(1, Math.round(updateIntervalSec / 3600))
        : 24;

    const sub: Subscription = {
      id,
      name,
      kind: 'airport',
      urlSecretRef,
      updateIntervalHours,
      shadowrocketMode: 'policy-path',
    };
    urlToSub.set(trimmedUrl, sub);
    project.subscriptions.push(sub);
    return sub;
  }

  // Reserve exact home-screen names before deriving labels from URL hosts.
  // A named source has neither a URL nor a snapshot of its current nodes.
  const homeByName = new Map<string, Subscription>();
  for (const g of enabledGroups) {
    const names = namedSources.get(g);
    if (names) {
      for (const name of names) {
        if (homeByName.has(name)) continue;
        const id = generateUuid();
        const sub: Subscription = {
          id, name, kind: 'airport', shadowrocketMode: 'app',
          urlSecretRef: `sec-sub-${id}`, updateIntervalHours: 24,
        };
        homeByName.set(name, sub);
        project.subscriptions.push(sub);
      }
    } else if (g.policyPath && g.policyPath.trim()) {
      getOrCreatePolicyPathSub(g.policyPath, g.updateInterval);
    }
  }

  // ---------- 6. Convert active groups -> Policies ----------
  const activeGroups = enabledGroups.filter((g) => !mergedSubgroupNames.has(g.name.trim()));
  const activePolicyPairs: { group: ProxyGroup; policy: Policy }[] = [];
  const policyByName = new Map<string, Policy>();
  const policyByNameUpper = new Map<string, Policy>();

  // Pass 6a: Allocate Policies
  for (const g of activeGroups) {
    const name = g.name.trim();
    const id = generateUuid();
    usedNames.add(name);
    const policy: Policy = {
      id,
      name,
      type: normalizePolicyType(g.type),
      members: [],
      healthCheck: parseHealthCheck(g),
    };
    project.policies.push(policy);
    activePolicyPairs.push({ group: g, policy });
    policyByName.set(name, policy);
    policyByNameUpper.set(name.toUpperCase(), policy);
  }

  // Spelling of each name as written in [Rule]: rules are usually added through the
  // App's UI, which writes the node's real name, so prefer it over group spellings.
  const ruleSpelling = new Map<string, string>();
  for (const r of parsed.rules) {
    if (!r.enabled) continue;
    const pol = sanitizeNodeName(r.policy);
    if (pol && !ruleSpelling.has(pol.toUpperCase())) ruleSpelling.set(pol.toUpperCase(), pol);
  }
  // Groups that spell every rule-referenced name exactly as [Rule] does were most
  // likely written with the App's real names too: their spellings win next.
  const preferredSpelling = new Map(ruleSpelling);
  for (const g of enabledGroups) {
    if (namedSources.has(g)) continue;
    let agree = 0;
    let disagree = 0;
    for (const raw of g.members) {
      const m = sanitizeNodeName(raw);
      const fromRule = ruleSpelling.get(m.toUpperCase());
      if (fromRule === undefined) continue;
      if (fromRule === m) agree += 1;
      else disagree += 1;
    }
    if (agree === 0 || disagree > 0) continue;
    for (const raw of g.members) {
      const m = sanitizeNodeName(raw);
      if (m && !preferredSpelling.has(m.toUpperCase())) preferredSpelling.set(m.toUpperCase(), m);
    }
  }

  // Lazy placeholder subscription 「App 内订阅」 for node names not in [Proxy]
  let appSub: Subscription | null = null;
  function getOrCreateAppSub(): Subscription {
    if (!appSub) {
      const id = generateUuid();
      const name = dedupeName('App 内订阅', usedNames);
      usedNames.add(name);
      appSub = {
        id,
        name,
        kind: 'landing',
        urlSecretRef: `sec-sub-${id}`,
        updateIntervalHours: 24,
        shadowrocketMode: 'app',
        cache: {
          fetchedAt: new Date().toISOString(),
          nodes: [],
        },
      };
      project.subscriptions.push(appSub);
      findings.push({
        id: generateUuid(),
        kind: 'missing-sub-url',
        message: `已把配置中只有名称的节点放入「${name}」。小火箭会使用首页订阅。要刷新节点或导出 Mihomo 配置，请在属性中填写订阅链接。`,
        ref: { kind: 'subscription', id },
        details: { subscriptionName: name },
      });
    }
    return appSub;
  }

  function registerAppSubNode(nodeName: string): NodeRef {
    const sub = getOrCreateAppSub();
    let cleanName = sanitizeNodeName(nodeName);
    cleanName = preferredSpelling.get(cleanName.toUpperCase()) ?? cleanName;
    // Shadowrocket matches policy names case-insensitively, and hand-written
    // configs often mix "HONG KONG 01" / "Hong Kong 01": keep one spelling.
    const existing = sub.cache?.nodes.find(
      (n) => n.name.toUpperCase() === cleanName.toUpperCase(),
    );
    if (existing) cleanName = existing.name;
    if (sub.cache && !existing) {
      sub.cache.nodes.push({
        name: cleanName,
        type: 'unknown',
        region: inferRegionFromNodeName(cleanName),
      });
    }
    return { kind: 'sub', subscriptionId: sub.id, nodeName: cleanName };
  }

  function resolveTargetToExitRef(name: string): ExitRef {
    const trimmed = name.trim();
    const upper = trimmed.toUpperCase();
    if (upper === 'DIRECT') return { kind: 'builtin', name: 'DIRECT' };
    if (upper === 'REJECT' || upper.startsWith('REJECT-')) return { kind: 'builtin', name: 'REJECT' };

    const pol = policyByName.get(trimmed) ?? policyByNameUpper.get(upper);
    if (pol) return { kind: 'policy', policyId: pol.id };
    if (upper === 'PROXY') return { kind: 'builtin', name: 'PROXY' };

    const mn = manualNodeByNameUpper.get(upper);
    if (mn) return { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } };

    return { kind: 'node', node: registerAppSubNode(trimmed) };
  }

  // Pass 6b: Populate Policy members & emit possible-chain findings
  for (const { group: g, policy } of activePolicyPairs) {
    const name = g.name.trim();
    const members: PolicyMember[] = [];

    const names = namedSources.get(g);
    if (names) {
      // An empty scoped filter must never silently become an app-wide regex.
      if (!names.length || g.policyPath) {
        findings.push({
          id: generateUuid(), kind: 'unsupported-provider', ref: { kind: 'policy', id: policy.id },
          message: !names.length
            ? `「${name}」缺少有效的首页订阅名称，请重新选择订阅。`
            : `「${name}」同时指定了首页订阅和链接，已按首页订阅导入，请核对来源。`,
        });
      }
      if (names.length) {
        const ids = names.map(n => homeByName.get(n)!.id);
        const filter = makeFilterFromSrRegex(ids, g.policyRegexFilter);
        if (ids.length > 1) filter.namedPool = true;
        policy.members = [{ kind: 'filter', filter }];
      }
      continue;
    }

    // Explicit members (with merged subgroup runs collapsed)
    const runs = parentMergedRuns.get(name) || [];
    const runByStart = new Map(runs.map((r) => [r.startMemberIdx, r]));

    for (let idx = 0; idx < g.members.length; idx += 1) {
      const run = runByStart.get(idx);
      if (run) {
        const subIds: string[] = [];
        for (const url of run.policyPaths) {
          const sub = getOrCreatePolicyPathSub(url);
          if (!subIds.includes(sub.id)) subIds.push(sub.id);
        }
        members.push({
          kind: 'filter',
          filter: makeFilterFromSrRegex(subIds, run.regex),
        });
        idx += run.length - 1;
        continue;
      }

      const memberName = g.members[idx].trim();
      if (!memberName) continue;
      const upper = memberName.toUpperCase();

      if (upper === 'DIRECT') {
        members.push({ kind: 'builtin', name: 'DIRECT' });
      } else if (upper === 'REJECT' || upper.startsWith('REJECT-')) {
        members.push({ kind: 'builtin', name: 'REJECT' });
      } else if (policyByName.has(memberName) || policyByNameUpper.has(upper)) {
        const refPol = policyByName.get(memberName) ?? policyByNameUpper.get(upper)!;
        members.push({ kind: 'policy', policyId: refPol.id });
      } else if (upper === 'PROXY') {
        members.push({ kind: 'builtin', name: 'PROXY' });
      } else if (manualNodeByNameUpper.has(upper)) {
        const mn = manualNodeByNameUpper.get(upper)!;
        members.push({ kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } });
      } else {
        // Node name not in [Proxy] -> belongs to App subscription
        members.push({ kind: 'node', node: registerAppSubNode(memberName) });
      }
    }

    // Provider candidates follow the explicit members. Keep the first choice
    // and fallback order intact even when importing without a local snapshot.
    if (g.policyPath && g.policyPath.trim()) {
      const sub = getOrCreatePolicyPathSub(g.policyPath, g.updateInterval);
      members.push({
        kind: 'filter',
        filter: makeFilterFromSrRegex([sub.id], g.policyRegexFilter),
      });
    } else if (g.policyRegexFilter && g.policyRegexFilter.trim()) {
      // App-mode regex filter without policy-path
      const sub = getOrCreateAppSub();
      members.push({
        kind: 'filter',
        filter: makeFilterFromSrRegex([sub.id], g.policyRegexFilter),
      });
    }

    policy.members = members;

    // Single-node-member select group -> possible-chain finding (Section 8.3 & 7.7.2)
    if (policy.type === 'select' && policy.members.length === 1 && policy.members[0].kind === 'node') {
      findings.push({
        id: generateUuid(),
        kind: 'possible-chain',
        message: `组「${policy.name}」可能是链路出口，请选择它在小火箭里设置的「代理通过」`,
        ref: { kind: 'policy', id: policy.id },
        details: {
          policyId: policy.id,
          policyName: policy.name,
          landingNode: policy.members[0].node,
        },
      });
    }
  }

  // ---------- 7. [Rule] -> settings.ruleSets, routes, final ----------
  const enabledRules = parsed.rules.filter((r) => r.enabled);
  const urlToRuleSetEntry = new Map<string, RuleSetEntry>();
  const existingRuleSetIds = new Set<string>();
  const existingRuleSetNames = new Set<string>();

  function getOrCreateRuleSetByUrl(rawUrl: string): RuleSetEntry {
    const normalized = normalizeGitHubUrl(rawUrl).normalized.trim();
    const cached = urlToRuleSetEntry.get(normalized);
    if (cached) return cached;

    const catalogItem = findCatalogByUrl(normalized);
    let entry: RuleSetEntry;
    if (catalogItem) {
      entry = catalogToRuleSetEntry(catalogItem, existingRuleSetNames);
    } else {
      const baseName = deriveRuleSetNameFromUrl(normalized);
      entry = {
        id: generateUuid(),
        name: dedupeName(baseName, existingRuleSetNames),
        category: sourceCategory(normalized),
        shadowrocketUrl: rawUrl.trim(),
      };
    }

    if (!existingRuleSetIds.has(entry.id)) {
      existingRuleSetIds.add(entry.id);
      existingRuleSetNames.add(entry.name);
      project.settings.ruleSets.push(entry);
    }
    urlToRuleSetEntry.set(normalized, entry);
    return entry;
  }

  const parsedItems: ParsedRuleItem[] = [];

  for (let i = 0; i < enabledRules.length; i += 1) {
    const cur = enabledRules[i];
    const curType = cur.type.trim().toUpperCase();

    // FINAL / MATCH -> project.final
    if (curType === 'FINAL' || curType === 'MATCH') {
      if (cur.policy && cur.policy.trim()) {
        project.final = resolveTargetToExitRef(cur.policy);
      }
      continue;
    }

    const commentTitle = extractLeadingCommentTitle(cur.comment);

    // Preset: LAN (6 consecutive private CIDR lines with identical target)
    if (i + LAN_CIDRS.length <= enabledRules.length) {
      const slice = enabledRules.slice(i, i + LAN_CIDRS.length);
      const firstTarget = slice[0].policy.trim();
      if (
        firstTarget &&
        slice.every(
          (r) =>
            (r.type.toUpperCase() === 'IP-CIDR' || r.type.toUpperCase() === 'IP-CIDR6') &&
            r.policy.trim() === firstTarget &&
            LAN_CIDR_KEYS.has(`${r.type.toUpperCase()}|${r.value.trim().toLowerCase()}`),
        )
      ) {
        const uniqueKeys = new Set(
          slice.map((r) => `${r.type.toUpperCase()}|${r.value.trim().toLowerCase()}`),
        );
        if (uniqueKeys.size === LAN_CIDRS.length) {
          parsedItems.push({
            targetName: firstTarget,
            match: { kind: 'preset', preset: 'lan' },
            routeNameHint: commentTitle || '局域网',
            commentTitle,
          });
          i += LAN_CIDRS.length - 1;
          continue;
        }
      }
    }

    // Preset: CN (RULE-SET ChinaDomain.list + GEOIP,CN with identical target)
    if (i + 1 < enabledRules.length) {
      const next = enabledRules[i + 1];
      if (
        curType === 'RULE-SET' &&
        normalizeGitHubUrl(cur.value).normalized.trim() === NORMALIZED_CN_ACL4SSR_URL &&
        next.type.trim().toUpperCase() === 'GEOIP' &&
        next.value.trim().toUpperCase() === 'CN' &&
        cur.policy.trim() &&
        cur.policy.trim() === next.policy.trim()
      ) {
        parsedItems.push({
          targetName: cur.policy.trim(),
          match: { kind: 'preset', preset: 'cn' },
          routeNameHint: commentTitle || '国内',
          commentTitle,
        });
        i += 1;
        continue;
      }
    }

    const targetName = cur.policy.trim() || 'DIRECT';
    const optionsLower = (cur.options || []).map((o) => o.trim().toLowerCase());
    const hasNoResolve = optionsLower.includes('no-resolve');

    // RULE-SET,URL,T
    if (curType === 'RULE-SET' && cur.value.trim()) {
      const entry = getOrCreateRuleSetByUrl(cur.value);
      parsedItems.push({
        targetName,
        match: {
          kind: 'ruleset',
          ruleSetId: entry.id,
          ...(hasNoResolve ? { noResolve: true } : {}),
        },
        commentTitle,
      });
      continue;
    }

    // Known RuleType
    const normalizedType = curType === 'DEST-PORT' ? 'DST-PORT' : curType;
    const extraOptions = optionsLower.filter((o) => o !== 'no-resolve');
    if (
      !cur.rawLine &&
      MODEL_RULE_TYPES.has(normalizedType as RuleType) &&
      extraOptions.length === 0
    ) {
      parsedItems.push({
        targetName,
        match: {
          kind: 'rule',
          type: normalizedType as RuleType,
          value: cur.value.trim(),
          ...(hasNoResolve ? { noResolve: true } : {}),
        },
        commentTitle,
      });
      continue;
    }

    // Unknown or complex rule -> raw (target: 'shadowrocket')
    const rawLine = cur.rawLine || serializeRule(cur);
    parsedItems.push({
      targetName,
      match: { kind: 'raw', target: 'shadowrocket', line: rawLine },
      commentTitle,
    });
    findings.push({
      id: generateUuid(),
      kind: 'raw-rule',
      message: `暂不支持编辑这条规则，导出小火箭配置时会原样保留：${rawLine}`,
      details: { target: 'shadowrocket', line: rawLine },
    });
  }

  project.routes = groupImportedRules(parsedItems, project.settings.ruleSets, resolveTargetToExitRef);

  inferRouteExceptions(project, opts?.ruleSetContents);
  project.routes = groupImportedDomains(project.routes);

  // The App subscription is only a landing (VPS) when one of its nodes looks like
  // a chain exit; otherwise it is an ordinary airport the config picks nodes from.
  const placeholder = appSub as Subscription | null;
  if (placeholder) {
    const usedAsLanding = findings.some(
      (f) =>
        f.kind === 'possible-chain' &&
        (f.details as { landingNode?: NodeRef } | undefined)?.landingNode?.kind === 'sub' &&
        (f.details as { landingNode: Extract<NodeRef, { kind: 'sub' }> }).landingNode
          .subscriptionId === placeholder.id,
    );
    placeholder.kind = usedAsLanding ? 'landing' : 'airport';
  }

  return { project, secrets, findings, source: 'shadowrocket' };
}
