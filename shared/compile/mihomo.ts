import { providerUrl } from '../subscription/source';
import { Document, Scalar, YAMLMap, YAMLSeq } from 'yaml';
import { safeNote } from '../model/note';
import { encodeMetaHeader } from '../meta';
import { DEFAULT_HEALTH_CHECK } from '../model/defaults';
import type {
  Chain,
  CompileIssue,
  ExitRef,
  NodeFilter,
  Policy,
  Project,
  RuleSetEntry,
  Subscription,
} from '../model/types';
import { uriToMihomoProxy } from '../subscription/parse';
import { compileSubscriptionFilter } from './filters';
import {
  chainLandingProviderName,
  chainViaWrapperGroupName,
  escapeExactNodeFilter,
  policySubgroupName,
  resolveExitRefName,
  resolveNodeRefName,
} from './names';
import { projectUsesBuiltin } from '../model/ops';
import { expandPresetMihomo } from './presets';
import { inspectMihomoRuleText, ruleSetFileExtension } from './rulesets';

export interface MihomoCompileOptions {
  /** Only the cached response to the exact exported URL can replace a remote list. */
  ruleSetCache?: Record<string, { text?: string; error?: string } | undefined>;
  keepRemoteRules?: boolean;
  /** Supplied only to an explicitly requested local save, never persisted in project metadata. */
  providerBackups?: ReadonlyMap<string, Record<string, unknown>[]>;
}

export interface CompileMihomoResult {
  ruleSnapshots: { name: string; omitted: number; retained: number }[];
  providerSubscriptionIds: string[];
  yaml: string;
  warnings: CompileIssue[];
}

const SHADOWROCKET_ONLY_RULE_TYPES = new Set(['USER-AGENT', 'URL-REGEX']);

const DEFAULT_MIHOMO_DNS = {
  enable: true,
  ipv6: false,
  'enhanced-mode': 'fake-ip',
  'fake-ip-range': '198.18.0.1/16',
  'fake-ip-filter': ['*.lan', '+.local'],
  'default-nameserver': ['223.5.5.5', '119.29.29.29'],
  nameserver: ['https://223.5.5.5/dns-query', 'https://doh.pub/dns-query'],
} as const;

const UNQUOTED_ENUM_KEYS = new Set([
  'type',
  'behavior',
  'format',
  'mode',
  'log-level',
  'enhanced-mode',
  'strategy',
]);

function quotedScalar(value: string): Scalar<string> {
  const s = new Scalar(value);
  s.type = Scalar.QUOTE_DOUBLE;
  return s;
}

function plainScalar<T>(value: T): Scalar<T> {
  const s = new Scalar(value);
  s.type = Scalar.PLAIN;
  return s;
}

function seqOfQuoted(items: string[]): YAMLSeq<Scalar<string>> {
  const seq = new YAMLSeq<Scalar<string>>();
  seq.flow = false;
  for (const item of items) {
    seq.add(quotedScalar(item));
  }
  return seq;
}

/**
 * Convert an arbitrary JS value into a YAML AST node, honoring Section 5.1 quoting rules
 * (block sequences, double-quoted user strings, unquoted fixed keywords / numbers / booleans).
 */
function toYamlNode(doc: Document, value: unknown, parentKey?: string): unknown {
  if (typeof value === 'string') {
    if (parentKey && UNQUOTED_ENUM_KEYS.has(parentKey)) {
      return plainScalar(value);
    }
    return quotedScalar(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.flow = false;
    for (const item of value) {
      seq.add(toYamlNode(doc, item));
    }
    return seq;
  }
  if (typeof value === 'object' && value !== null) {
    const map = new YAMLMap();
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      map.set(plainScalar(k), toYamlNode(doc, v, k));
    }
    return map;
  }
  return doc.createNode(value);
}

function applyRuleSetPin(url: string, pinRef?: string): string {
  const trimmed = url.trim();
  const ref = pinRef?.trim();
  if (!ref) return trimmed;
  // raw.githubusercontent.com/<owner>/<repo>/(refs/heads/|refs/tags/)?<branch>/<path>
  const rawMatch = trimmed.match(
    /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)(?:refs\/(?:heads|tags)\/)?[^/]+(\/.+)$/,
  );
  if (rawMatch) {
    return `${rawMatch[1]}${ref}${rawMatch[2]}`;
  }
  // (cdn|fastly).jsdelivr.net/gh/<owner>/<repo>[@<branch>]/<path>
  const jsdMatch = trimmed.match(
    /^(https:\/\/(?:cdn|fastly)\.jsdelivr\.net\/gh\/[^/]+\/[^/@]+)(?:@[^/]+)?(\/.+)$/,
  );
  if (jsdMatch) {
    return `${jsdMatch[1]}@${ref}${jsdMatch[2]}`;
  }
  return trimmed;
}

/**
 * The node's name as the subscription's own provider reports it. Cached names are sanitized
 * for Shadowrocket (`HK,01` → `HK，01`); an exact Mihomo filter has to match the original.
 */
function providerNodeName(sub: Subscription, nodeName: string): string {
  return sub.cache?.nodes.find((n) => n.name === nodeName)?.rawName ?? nodeName;
}

function isNonEmptyFilter(filter: NodeFilter): boolean {
  if (filter.includeRegex && filter.includeRegex.trim() !== '') return true;
  if (filter.keywordGroups.some((g) => g.some((k) => k.length > 0))) return true;
  return false;
}

function buildSubscriptionProviderMap(
  sub: Subscription,
  url: string,
  defaultHealthCheck: Project['settings']['defaultHealthCheck'],
): YAMLMap {
  const map = new YAMLMap();
  map.set(plainScalar('type'), plainScalar('http'));
  map.set(plainScalar('url'), quotedScalar(url));
  map.set(plainScalar('path'), quotedScalar(`./providers/${sub.id}.yaml`));
  map.set(plainScalar('interval'), Math.max(60, Math.round(sub.updateIntervalHours * 3600)));

  if (sub.userAgent && sub.userAgent.trim()) {
    const headerMap = new YAMLMap();
    headerMap.set(plainScalar('User-Agent'), seqOfQuoted([sub.userAgent.trim()]));
    map.set(plainScalar('header'), headerMap);
  }

  const hc = new YAMLMap();
  hc.set(plainScalar('enable'), true);
  hc.set(plainScalar('url'), quotedScalar(defaultHealthCheck.url || DEFAULT_HEALTH_CHECK.url));
  hc.set(
    plainScalar('interval'),
    defaultHealthCheck.intervalSec || DEFAULT_HEALTH_CHECK.intervalSec,
  );
  map.set(plainScalar('health-check'), hc);

  return map;
}

function buildChainLandingProviderMap(
  chain: Chain,
  sub: Subscription,
  url: string,
  nodeName: string,
  viaExitName: string,
): YAMLMap {
  const map = new YAMLMap();
  map.set(plainScalar('type'), plainScalar('http'));
  map.set(plainScalar('url'), quotedScalar(url));
  map.set(plainScalar('path'), quotedScalar(`./providers/${chain.id}.yaml`));
  map.set(plainScalar('interval'), Math.max(60, Math.round(sub.updateIntervalHours * 3600)));

  if (sub.userAgent && sub.userAgent.trim()) {
    const headerMap = new YAMLMap();
    headerMap.set(plainScalar('User-Agent'), seqOfQuoted([sub.userAgent.trim()]));
    map.set(plainScalar('header'), headerMap);
  }

  map.set(plainScalar('filter'), quotedScalar(escapeExactNodeFilter(nodeName)));

  const overrideMap = new YAMLMap();
  overrideMap.set(plainScalar('dialer-proxy'), quotedScalar(viaExitName));
  map.set(plainScalar('override'), overrideMap);

  return map;
}

interface BuiltProxyGroup {
  note?: string;
  name: string;
  type: 'select' | 'url-test' | 'fallback' | 'load-balance';
  healthCheck?: Policy['healthCheck'];
  strategy?: 'consistent-hashing' | 'round-robin' | 'sticky-sessions';
  hidden?: boolean;
  proxies?: string[];
  use?: string[];
  filter?: string;
  excludeFilter?: string;
}

function buildProxyGroupMap(group: BuiltProxyGroup): YAMLMap {
  const map = new YAMLMap();
  const note = safeNote(group.note);
  if (note) map.commentBefore = ' ' + note;
  map.set(plainScalar('name'), quotedScalar(group.name));
  map.set(plainScalar('type'), plainScalar(group.type));

  if (
    group.healthCheck &&
    (group.type === 'url-test' || group.type === 'fallback' || group.type === 'load-balance')
  ) {
    map.set(plainScalar('url'), quotedScalar(group.healthCheck.url));
    map.set(plainScalar('interval'), group.healthCheck.intervalSec);
    map.set(plainScalar('timeout'), group.healthCheck.timeoutMs);
    if (group.type === 'url-test') {
      map.set(plainScalar('tolerance'), group.healthCheck.toleranceMs);
    }
    map.set(plainScalar('lazy'), group.healthCheck.lazy);
  }

  if (group.type === 'load-balance' && group.strategy) {
    map.set(plainScalar('strategy'), plainScalar(group.strategy));
  }

  if (group.hidden) {
    map.set(plainScalar('hidden'), true);
  }

  if (group.proxies && group.proxies.length > 0) {
    map.set(plainScalar('proxies'), seqOfQuoted(group.proxies));
  }

  if (group.use && group.use.length > 0) {
    map.set(plainScalar('use'), seqOfQuoted(group.use));
  }

  if (group.filter) {
    map.set(plainScalar('filter'), quotedScalar(group.filter));
  }

  if (group.excludeFilter) {
    map.set(plainScalar('exclude-filter'), quotedScalar(group.excludeFilter));
  }

  return map;
}

function buildManualProxyMap(doc: Document, proxyObj: Record<string, unknown>): YAMLMap {
  const map = new YAMLMap();
  for (const [k, v] of Object.entries(proxyObj)) {
    if (v === undefined) continue;
    map.set(plainScalar(k), toYamlNode(doc, v, k));
  }
  return map;
}

export function compileMihomo(
  project: Project,
  secrets: Record<string, string>,
  options: MihomoCompileOptions = {},
): CompileMihomoResult {
  const ruleSnapshots: CompileMihomoResult['ruleSnapshots'] = [];
  const providerSubscriptionIds = new Set<string>();
  const warnings: CompileIssue[] = [];
  const doc = new Document();
  const root = new YAMLMap();
  doc.contents = root;

  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const manualById = new Map(project.manualNodes.map((m) => [m.id, m]));
  const policyById = new Map(project.policies.map((p) => [p.id, p]));
  const chainById = new Map(project.chains.map((c) => [c.id, c]));
  const ruleSetById = new Map(project.settings.ruleSets.map((r) => [r.id, r]));

  // ---------- 1. Base Settings & DNS (Section 5.7) ----------
  const overrides = (project.settings.mihomo?.overrides ?? {}) as Record<string, unknown>;
  const ipv6 = project.settings.ipv6;

  if (project.settings.mihomo?.base === 'minimal') {
    const baseEntries: Record<string, unknown> = {
      mode: 'rule',
      ipv6,
      ...overrides,
    };
    for (const [k, v] of Object.entries(baseEntries)) {
      if (v === undefined) continue;
      root.set(plainScalar(k), toYamlNode(doc, v, k));
    }
  } else {
    const baseKeysOrder = [
      'mixed-port',
      'allow-lan',
      'mode',
      'log-level',
      'ipv6',
      'unified-delay',
      'tcp-concurrent',
    ] as const;

    const baseDefaults: Record<string, unknown> = {
      'mixed-port': 7890,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'info',
      ipv6,
      'unified-delay': true,
      'tcp-concurrent': true,
    };

    for (const key of baseKeysOrder) {
      const val = key in overrides ? overrides[key] : baseDefaults[key];
      if (val !== undefined) {
        root.set(plainScalar(key), toYamlNode(doc, val, key));
      }
    }

    // Extra non-dns overrides placed before dns
    for (const [k, v] of Object.entries(overrides)) {
      if (k === 'dns' || (baseKeysOrder as readonly string[]).includes(k) || v === undefined) {
        continue;
      }
      root.set(plainScalar(k), toYamlNode(doc, v, k));
    }

    // DNS section
    const overrideDns =
      overrides.dns && typeof overrides.dns === 'object' && !Array.isArray(overrides.dns)
        ? (overrides.dns as Record<string, unknown>)
        : undefined;

    const dnsDefaults: Record<string, unknown> = {
      ...DEFAULT_MIHOMO_DNS,
      ipv6,
    };
    const mergedDns = overrideDns ? { ...dnsDefaults, ...overrideDns } : dnsDefaults;
    const dnsMap = new YAMLMap();
    for (const [k, v] of Object.entries(mergedDns)) {
      if (v === undefined) continue;
      dnsMap.set(plainScalar(k), toYamlNode(doc, v, k));
    }
    root.set(plainScalar('dns'), dnsMap);
  }

  // ---------- 2. Collect referenced subscriptions, chains, manual nodes & groups ----------
  // Track which subscriptions need a regular provider (used in filters or direct node refs)
  const regularSubIds = new Set<string>();
  const addRegularSub = (subId: string) => {
    if (subById.has(subId)) regularSubIds.add(subId);
  };

  for (const policy of project.policies) {
    for (const member of policy.members) {
      if (member.kind === 'filter') {
        for (const subId of member.filter.subscriptionIds) {
          addRegularSub(subId);
        }
      } else if (member.kind === 'node' && member.node.kind === 'sub') {
        addRegularSub(member.node.subscriptionId);
      }
    }
  }
  for (const chain of project.chains) {
    if (chain.via.kind === 'node' && chain.via.node.kind === 'sub') {
      addRegularSub(chain.via.node.subscriptionId);
    }
  }
  for (const route of project.routes) {
    if (route.enabled && route.target.kind === 'node' && route.target.node.kind === 'sub') {
      addRegularSub(route.target.node.subscriptionId);
    }
  }
  if (project.final.kind === 'node' && project.final.node.kind === 'sub') {
    addRegularSub(project.final.node.subscriptionId);
  }
  // The synthesized PROXY group stands for "any server picked on the home screen":
  // offer every airport subscription, even ones no policy references. Those extra
  // providers are optional, so a missing link is skipped quietly rather than an error.
  const proxyOnlySubIds = new Set<string>();
  if (projectUsesBuiltin(project, 'PROXY')) {
    for (const sub of project.subscriptions) {
      if (sub.kind !== 'airport' || regularSubIds.has(sub.id)) continue;
      regularSubIds.add(sub.id);
      proxyOnlySubIds.add(sub.id);
    }
  }

  // Global proxy & proxy-group namespace (Mihomo puts proxies: and proxy-groups: in one map).
  // Reserve every explicit policy, chain, manual node, and built-in BEFORE allocating any
  // generated hidden subgroup, wrapper group, or cloned landing proxy.
  const MIHOMO_BUILTIN_NAMES_UPPER = new Set([
    'DIRECT',
    'REJECT',
    'REJECT-DROP',
    'PASS',
    'COMPATIBLE',
    'PROXY',
  ]);
  const usedProxyAndGroupNames = new Set<string>([
    ...project.policies.map((p) => p.name),
    ...project.chains.map((c) => c.name),
    ...project.manualNodes.map((m) => m.name),
  ]);
  const isProxyOrGroupNameTaken = (n: string): boolean =>
    usedProxyAndGroupNames.has(n) || MIHOMO_BUILTIN_NAMES_UPPER.has(n.toUpperCase());
  const allocProxyOrGroupName = (base: string): string => {
    let name = base;
    for (let i = 2; isProxyOrGroupNameTaken(name); i += 1) name = `${base} (${i})`;
    usedProxyAndGroupNames.add(name);
    return name;
  };

  // Resolve Chain via names (and prepare wrapper groups for node `via`)
  const chainViaWrapperGroups: BuiltProxyGroup[] = [];
  const chainViaNameById = new Map<string, string>();

  for (const chain of project.chains) {
    if (chain.via.kind === 'node') {
      if (chain.via.node.kind === 'sub') {
        const sub = subById.get(chain.via.node.subscriptionId);
        if (!sub) {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `链路「${chain.name}」的前置节点引用了不存在的订阅`,
            ref: { kind: 'chain', id: chain.id },
          });
          continue;
        }
        const wrapperName = allocProxyOrGroupName(chainViaWrapperGroupName(chain.name));
        chainViaWrapperGroups.push({
          name: wrapperName,
          type: 'select',
          use: [sub.name],
          filter: escapeExactNodeFilter(providerNodeName(sub, chain.via.node.nodeName)),
        });
        chainViaNameById.set(chain.id, wrapperName);
      } else {
        const manual = manualById.get(chain.via.node.manualNodeId);
        if (!manual) {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `链路「${chain.name}」的前置节点引用了不存在的手动节点`,
            ref: { kind: 'chain', id: chain.id },
          });
          continue;
        }
        const wrapperName = allocProxyOrGroupName(chainViaWrapperGroupName(chain.name));
        chainViaWrapperGroups.push({
          name: wrapperName,
          type: 'select',
          proxies: [manual.name],
        });
        chainViaNameById.set(chain.id, wrapperName);
      }
    } else {
      const resolved = resolveExitRefName(project, chain.via);
      if (!resolved) {
        warnings.push({
          severity: 'error',
          code: 'REF_DANGLING',
          message: `链路「${chain.name}」找不到原来的前置，请重新选择中转节点或策略组。`,
          ref: { kind: 'chain', id: chain.id },
        });
        continue;
      }
      chainViaNameById.set(chain.id, resolved);
    }
  }

  // ---------- 3. Manual Nodes -> proxies: (ONLY when manualNodes exist, Section 5.1 & 5.3) ----------
  const manualLandingProxyNameByChainId = new Map<string, string>();
  const proxiesSeq = new YAMLSeq<YAMLMap>();
  proxiesSeq.flow = false;
  /** Manual nodes emitted as-is (not as a chain landing), for the synthesized PROXY group */
  const plainManualProxyNames: string[] = [];

  if (project.manualNodes.length > 0) {
    // Map manualNodeId -> chains using it as landing
    const chainsByManualId = new Map<string, Chain[]>();
    for (const chain of project.chains) {
      if (chain.landing.kind === 'manual') {
        const list = chainsByManualId.get(chain.landing.manualNodeId) ?? [];
        list.push(chain);
        chainsByManualId.set(chain.landing.manualNodeId, list);
      }
    }

    for (const manual of project.manualNodes) {
      const uri = secrets[manual.uriSecretRef];
      if (!uri || !uri.trim()) {
        warnings.push({
          severity: 'error',
          code: 'SUB_NO_SECRET',
          message: `手动节点「${manual.name}」缺少连接信息，请重新添加这个节点。`,
          ref: { kind: 'manualNode', id: manual.id },
        });
        continue;
      }

      let baseProxy: Record<string, unknown>;
      try {
        baseProxy = uriToMihomoProxy(uri, manual.name);
      } catch (err) {
        warnings.push({
          severity: 'error',
          code: 'UNSUPPORTED_MANUAL_NODE',
          message: `手动节点「${manual.name}」转换为 Mihomo 代理失败: ${err instanceof Error ? err.message : String(err)}`,
          ref: { kind: 'manualNode', id: manual.id },
        });
        continue;
      }

      const landingChains = chainsByManualId.get(manual.id) ?? [];
      if (landingChains.length === 0) {
        proxiesSeq.add(buildManualProxyMap(doc, baseProxy));
        plainManualProxyNames.push(manual.name);
      } else {
        // First chain attaches dialer-proxy directly onto the manual node (Section 5.3)
        const firstChain = landingChains[0];
        const firstVia = chainViaNameById.get(firstChain.id);
        const firstObj = firstVia ? { ...baseProxy, 'dialer-proxy': firstVia } : { ...baseProxy };
        proxiesSeq.add(buildManualProxyMap(doc, firstObj));
        manualLandingProxyNameByChainId.set(firstChain.id, manual.name);

        // Additional chains sharing the same manual node get cloned proxies with distinct names
        for (let i = 1; i < landingChains.length; i += 1) {
          const ch = landingChains[i];
          const viaName = chainViaNameById.get(ch.id);
          const cloneName = allocProxyOrGroupName(chainLandingProviderName(ch.name));
          const cloneObj: Record<string, unknown> = {
            ...baseProxy,
            name: cloneName,
            ...(viaName ? { 'dialer-proxy': viaName } : {}),
          };
          proxiesSeq.add(buildManualProxyMap(doc, cloneObj));
          manualLandingProxyNameByChainId.set(ch.id, cloneName);
        }
      }
    }

    if (proxiesSeq.items.length > 0) {
      root.set(plainScalar('proxies'), proxiesSeq);
    }
  }

  // ---------- 4. proxy-providers: (Section 5.2 & 5.3) ----------
  const proxyProvidersMap = new YAMLMap();
  const usedProviderNames = new Set<string>(
    project.subscriptions.filter((s) => regularSubIds.has(s.id)).map((s) => s.name),
  );
  const allocProviderName = (base: string): string => {
    let name = base;
    for (let i = 2; usedProviderNames.has(name); i += 1) name = `${base} (${i})`;
    usedProviderNames.add(name);
    return name;
  };

  const addProvider = (name: string, sub: Subscription, provider: YAMLMap, landing?: string) => {
    const backup = options.providerBackups?.get(sub.id);
    if (backup) {
      // The provider still updates via HTTP. On a first start without a
      // successful download, Mihomo can initialize from this local payload.
      const nodes = landing === undefined ? backup : backup.filter(n => n.name === landing);
      if (!nodes.length) throw new Error('备用节点中缺少链路使用的落地，请先核对订阅。');
      provider.set(plainScalar('payload'), toYamlNode(doc, nodes));
    }
    providerSubscriptionIds.add(sub.id);
    proxyProvidersMap.set(plainScalar(name), provider);
  };

  // 4a. Regular subscription providers in project.subscriptions order
  const emittedSubProviderNames: string[] = [];
  for (const sub of project.subscriptions) {
    if (!regularSubIds.has(sub.id)) continue;
    const url = providerUrl(secrets[sub.urlSecretRef]);
    if (!url || !url.trim()) {
      if (proxyOnlySubIds.has(sub.id)) continue;
      warnings.push({
        severity: 'error',
        code: 'SUB_NO_SECRET',
        message:
          sub.shadowrocketMode === 'app'
            ? `订阅「${sub.name}」缺少链接。请在订阅属性中填写链接，否则 Mihomo 无法获取这些节点。`
            : `订阅「${sub.name}」缺少订阅链接`,
        ref: { kind: 'subscription', id: sub.id },
      });
      continue;
    }
    emittedSubProviderNames.push(sub.name);
    addProvider(
      sub.name, sub,
      buildSubscriptionProviderMap(sub, url.trim(), project.settings.defaultHealthCheck),
    );
  }

  // 4b. Chain landing providers (landing.kind === 'sub') in project.chains order
  const chainLandingProviderNameById = new Map<string, string>();
  for (const chain of project.chains) {
    if (chain.landing.kind !== 'sub') continue;
    const sub = subById.get(chain.landing.subscriptionId);
    if (!sub) {
      warnings.push({
        severity: 'error',
        code: 'REF_DANGLING',
        message: `链路「${chain.name}」引用了不存在的落地订阅`,
        ref: { kind: 'chain', id: chain.id },
      });
      continue;
    }
    const url = providerUrl(secrets[sub.urlSecretRef]);
    if (!url || !url.trim()) {
      warnings.push({
        severity: 'error',
        code: 'SUB_NO_SECRET',
        message: `链路「${chain.name}」的落地订阅「${sub.name}」缺少订阅链接，请在订阅属性中填写。`,
        ref: { kind: 'subscription', id: sub.id },
      });
      continue;
    }
    const viaName = chainViaNameById.get(chain.id);
    if (!viaName) continue;

    const providerName = allocProviderName(chainLandingProviderName(chain.name));
    const landing = providerNodeName(sub, chain.landing.nodeName);
    addProvider(providerName, sub, buildChainLandingProviderMap(chain, sub, url.trim(), landing, viaName), landing);
    chainLandingProviderNameById.set(chain.id, providerName);
  }

  for (const id of options.providerBackups?.keys() ?? []) {
    if (!providerSubscriptionIds.has(id)) throw new Error('所选订阅已不在导出范围内，请重新选择。');
  }
  if (proxyProvidersMap.items.length > 0) {
    root.set(plainScalar('proxy-providers'), proxyProvidersMap);
  }

  // ---------- 5. proxy-groups: (Section 5.3 & 5.4) ----------
  const builtGroups: BuiltProxyGroup[] = [];

  for (const policy of project.policies) {
    let compiledType: BuiltProxyGroup['type'];
    let strategy = policy.loadBalanceStrategy;

    if (policy.type === 'random') {
      compiledType = 'load-balance';
      strategy = 'round-robin';
      warnings.push({
        severity: 'warning',
        code: 'POLICY_RANDOM_FALLBACK',
        message: `策略组「${policy.name}」使用随机选择。Mihomo 不支持此方式，已改为轮流使用各出口（round-robin）。`,
        ref: { kind: 'policy', id: policy.id },
      });
    } else {
      compiledType = policy.type;
    }

    const filterMembers = policy.members.filter(
      (m): m is Extract<(typeof policy.members)[number], { kind: 'filter' }> => m.kind === 'filter',
    );
    const hasMultiFilters = filterMembers.length > 1;

    const proxiesList: string[] = [];
    let useList: string[] | undefined;
    let groupFilter: string | undefined;
    let groupExcludeFilter: string | undefined;
    let filterSeq = 0;
    // Node names picked from more than one subscription in this policy: their hidden
    // subgroups carry the subscription name too, so each stays a separate choice.
    const nodeMemberGroups = new Map<string, string>();
    const subsByMemberName = new Map<string, Set<string>>();
    for (const m of policy.members) {
      if (m.kind !== 'node' || m.node.kind !== 'sub') continue;
      const set = subsByMemberName.get(m.node.nodeName) ?? new Set<string>();
      set.add(m.node.subscriptionId);
      subsByMemberName.set(m.node.nodeName, set);
    }

    for (const member of policy.members) {
      if (member.kind === 'filter') {
        filterSeq += 1;
        const subNames: string[] = [];
        for (const subId of member.filter.subscriptionIds) {
          const sub = subById.get(subId);
          if (sub) {
            subNames.push(sub.name);
          } else {
            warnings.push({
              severity: 'error',
              code: 'REF_DANGLING',
              message: `策略组「${policy.name}」筛选引用了不存在的订阅`,
              ref: { kind: 'policy', id: policy.id },
            });
          }
        }

        const compiled = compileSubscriptionFilter(member.filter, subById);
        const inc = isNonEmptyFilter(member.filter) ? compiled.include : undefined;
        const exc = compiled.exclude;

        if (hasMultiFilters) {
          const subGroupName = allocProxyOrGroupName(policySubgroupName(policy.name, filterSeq));
          builtGroups.push({
            name: subGroupName,
            type: compiledType,
            healthCheck: policy.healthCheck,
            strategy: compiledType === 'load-balance' ? strategy : undefined,
            hidden: true,
            use: subNames,
            filter: inc,
            excludeFilter: exc,
          });
          proxiesList.push(subGroupName);
        } else {
          useList = subNames;
          groupFilter = inc;
          groupExcludeFilter = exc;
        }
      } else if (member.kind === 'builtin') {
        proxiesList.push(member.name);
      } else if (member.kind === 'policy') {
        const target = policyById.get(member.policyId);
        if (target) {
          proxiesList.push(target.name);
        } else {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的子策略组`,
            ref: { kind: 'policy', id: policy.id },
          });
        }
      } else if (member.kind === 'chain') {
        const target = chainById.get(member.chainId);
        if (target) {
          proxiesList.push(target.name);
        } else {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `策略组「${policy.name}」引用了不存在的链路`,
            ref: { kind: 'policy', id: policy.id },
          });
        }
      } else if (member.kind === 'node') {
        if (member.node.kind === 'manual') {
          const manual = manualById.get(member.node.manualNodeId);
          if (manual) {
            proxiesList.push(manual.name);
          } else {
            warnings.push({
              severity: 'error',
              code: 'REF_DANGLING',
              message: `策略组「${policy.name}」引用了不存在的手动节点`,
              ref: { kind: 'policy', id: policy.id },
            });
          }
        } else {
          const sub = subById.get(member.node.subscriptionId);
          if (!sub) {
            warnings.push({
              severity: 'error',
              code: 'REF_DANGLING',
              message: `策略组「${policy.name}」的节点成员引用了不存在的订阅`,
              ref: { kind: 'policy', id: policy.id },
            });
          } else {
            // Wrap subscription node in a hidden select subgroup so Mihomo can reference it in proxies:
            const memberKey = `${sub.id}\u0000${member.node.nodeName}`;
            if (nodeMemberGroups.has(memberKey)) continue; // same node listed twice
            const shared = (subsByMemberName.get(member.node.nodeName)?.size ?? 0) > 1;
            const subGroupName = allocProxyOrGroupName(
              policySubgroupName(policy.name, shared ? `${member.node.nodeName} · ${sub.name}` : member.node.nodeName),
            );
            nodeMemberGroups.set(memberKey, subGroupName);
            builtGroups.push({
              name: subGroupName,
              type: 'select',
              hidden: true,
              use: [sub.name],
              filter: escapeExactNodeFilter(providerNodeName(sub, member.node.nodeName)),
            });
            proxiesList.push(subGroupName);
          }
        }
      }
    }

    builtGroups.push({
      name: policy.name,
      note: policy.note,
      type: compiledType,
      healthCheck: policy.healthCheck,
      strategy: compiledType === 'load-balance' ? strategy : undefined,
      proxies: proxiesList.length > 0 ? proxiesList : undefined,
      use: useList && useList.length > 0 ? useList : undefined,
      filter: groupFilter,
      excludeFilter: groupExcludeFilter,
    });
  }

  // Wrapper groups for chains whose `via` is a node
  for (const wrapper of chainViaWrapperGroups) {
    builtGroups.push(wrapper);
  }

  // Chain exit groups
  for (const chain of project.chains) {
    if (chain.landing.kind === 'sub') {
      const providerName = chainLandingProviderNameById.get(chain.id);
      if (!providerName) continue;
      builtGroups.push({
        name: chain.name,
        note: chain.note,
        type: 'select',
        use: [providerName],
      });
    } else {
      const proxyName = manualLandingProxyNameByChainId.get(chain.id);
      if (!proxyName) continue;
      builtGroups.push({
        name: chain.name,
        note: chain.note,
        type: 'select',
        proxies: [proxyName],
      });
    }
  }

  // Rules (and the final exit) may point straight at one subscription node. Mihomo
  // can't name provider nodes in rules, so wrap each in a select group carrying the
  // node's own name (provider + exact filter); the rule line then reads the same.
  // Two subscriptions can carry a node with the same name, and a node can share its
  // name with a group: then the wrapper is named "<node> · <subscription>" so each
  // rule still reaches the node it was written for.
  const nodeExitRefs = [
    ...project.routes.filter((r) => r.enabled).map((r) => r.target),
    project.final,
  ];
  const nodeWrapperKey = (subId: string, nodeName: string) => `${subId}\u0000${nodeName}`;
  const subsByNodeName = new Map<string, Set<string>>();
  for (const ref of nodeExitRefs) {
    if (ref.kind !== 'node' || ref.node.kind !== 'sub') continue;
    const set = subsByNodeName.get(ref.node.nodeName) ?? new Set<string>();
    set.add(ref.node.subscriptionId);
    subsByNodeName.set(ref.node.nodeName, set);
  }
  const nodeWrapperNames = new Map<string, string>();
  for (const ref of nodeExitRefs) {
    if (ref.kind !== 'node' || ref.node.kind !== 'sub') continue;
    const key = nodeWrapperKey(ref.node.subscriptionId, ref.node.nodeName);
    if (nodeWrapperNames.has(key)) continue;
    const sub = subById.get(ref.node.subscriptionId);
    if (!sub || !emittedSubProviderNames.includes(sub.name)) continue;
    const nodeName = ref.node.nodeName;
    const shared = (subsByNodeName.get(nodeName)?.size ?? 0) > 1;
    let name = shared || isProxyOrGroupNameTaken(nodeName) ? `${nodeName} · ${sub.name}` : nodeName;
    for (let i = 2; isProxyOrGroupNameTaken(name); i += 1) name = `${nodeName} · ${sub.name} ${i}`;
    usedProxyAndGroupNames.add(name);
    nodeWrapperNames.set(key, name);
    builtGroups.push({
      name,
      type: 'select',
      use: [sub.name],
      filter: escapeExactNodeFilter(providerNodeName(sub, nodeName)),
    });
  }
  const exitRefName = (ref: ExitRef): string | null =>
    ref.kind === 'node' && ref.node.kind === 'sub'
      ? (nodeWrapperNames.get(nodeWrapperKey(ref.node.subscriptionId, ref.node.nodeName)) ??
        resolveExitRefName(project, ref))
      : resolveExitRefName(project, ref);

  // Shadowrocket's built-in PROXY ("the server picked on the home screen") has no
  // Mihomo equivalent: synthesize a select group with everything selectable.
  if (
    projectUsesBuiltin(project, 'PROXY') &&
    !builtGroups.some((g) => g.name.toUpperCase() === 'PROXY')
  ) {
    // A chain whose front hop leads back to PROXY would dial PROXY → chain → … → PROXY.
    const policyById = new Map(project.policies.map((p) => [p.id, p]));
    const chainById = new Map(project.chains.map((c) => [c.id, c]));
    const reachesProxy = (ref: ExitRef, seen: Set<string>): boolean => {
      if (ref.kind === 'builtin') return ref.name === 'PROXY';
      if (ref.kind === 'node') return false;
      const key = `${ref.kind}:${ref.kind === 'policy' ? ref.policyId : ref.chainId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      if (ref.kind === 'chain') {
        const chain = chainById.get(ref.chainId);
        return chain ? reachesProxy(chain.via, seen) : false;
      }
      const policy = policyById.get(ref.policyId);
      return (policy?.members ?? []).some((m) =>
        m.kind === 'builtin'
          ? m.name === 'PROXY'
          : m.kind === 'policy'
            ? reachesProxy({ kind: 'policy', policyId: m.policyId }, seen)
            : m.kind === 'chain'
              ? reachesProxy({ kind: 'chain', chainId: m.chainId }, seen)
              : false,
      );
    };
    const proxies = [
      ...project.chains
        .filter((c) => !reachesProxy({ kind: 'chain', chainId: c.id }, new Set()))
        .map((c) => c.name)
        .filter((n) => builtGroups.some((g) => g.name === n)),
      ...plainManualProxyNames,
    ];
    builtGroups.unshift({
      name: 'PROXY',
      type: 'select',
      // A select group needs at least one member: fall back to DIRECT when empty.
      proxies:
        proxies.length > 0
          ? proxies
          : emittedSubProviderNames.length === 0
            ? ['DIRECT']
            : undefined,
      use: emittedSubProviderNames.length > 0 ? [...emittedSubProviderNames] : undefined,
    });
  }

  if (builtGroups.length > 0) {
    const groupsSeq = new YAMLSeq<YAMLMap>();
    groupsSeq.flow = false;
    for (const g of builtGroups) {
      groupsSeq.add(buildProxyGroupMap(g));
    }
    root.set(plainScalar('proxy-groups'), groupsSeq);
  }

  // ---------- 6. rule-providers: & rules: (Section 5.5, 5.6, 5.8) ----------
  const ruleProvidersMap = new YAMLMap();
  const emittedRuleProviderNameById = new Map<string, string>();
  const usedRuleProviderNames = new Set<string>();
  const rules = new YAMLSeq<Scalar<string>>();
  rules.flow = false;

  const registerRuleProvider = (entry: RuleSetEntry): string | null => {
    const existing = emittedRuleProviderNameById.get(entry.id);
    if (existing !== undefined) return existing;

    const pinRef = (entry as RuleSetEntry & { pin?: { ref?: string } }).pin?.ref;
    let providerName = entry.name;
    for (let i = 2; usedRuleProviderNames.has(providerName); i += 1) {
      providerName = `${entry.name} (${i})`;
    }

    const explicit = entry.mihomo?.url.trim() ? entry.mihomo : undefined;
    const source = explicit?.url ?? entry.shadowrocketUrl;
    const ref = { kind: 'ruleset' as const, id: entry.id };
    if (!source?.trim()) {
      warnings.push({ severity: 'error', code: 'RULESET_NO_TARGET_URL',
        message: `规则集「${entry.name}」没有可用的规则链接。`, ref });
      return null;
    }
    const url = applyRuleSetPin(source, pinRef);
    const behavior = explicit?.behavior ?? 'classical';
    const format = explicit?.format ?? 'text';
    const cached = options.ruleSetCache?.[url];
    const check = inspectMihomoRuleText({ url, behavior, format }, cached?.error ? undefined : cached?.text);
    const rpMap = new YAMLMap();
    if (check.status === 'inline') {
      ruleSnapshots.push({ name: providerName, omitted: check.removedCount, retained: check.payload.length });
    }
    if (check.status === 'inline' && !options.keepRemoteRules) {
      rpMap.set(plainScalar('type'), plainScalar('inline'));
      rpMap.set(plainScalar('behavior'), plainScalar('classical'));
      rpMap.set(plainScalar('payload'), seqOfQuoted(check.payload));
      warnings.push({ severity: 'warning', code: 'RULESET_COMPATIBLE_SNAPSHOT',
        message: `「${providerName}」已写入 ${check.payload.length} 条可用规则，跳过 ${check.removedCount} 条不支持的规则。这份名单需重新导出才能更新。`, ref });
    } else {
      if (check.status === 'empty') {
        warnings.push({ severity: 'error', code: 'RULESET_NO_COMPATIBLE_RULES',
          message: `「${providerName}」没有可用的规则。已保留原链接，请换用兼容的名单。`, ref });
      } else if (check.status === 'unknown' || check.status === 'inline') {
        const detail = check.status === 'unknown' ? `另有 ${check.unknownCount} 条无法确认。` : '';
        warnings.push({ severity: 'warning', code: 'RULESET_UNSUPPORTED_REMOTE',
          message: `「${providerName}」保留远程更新。${check.removedCount ? `Mihomo 会忽略 ${check.removedCount} 条不支持的规则。` : ''}${detail}`, ref });
      } else if (check.status === 'unverified' && (!explicit || /\.list(?:[?#]|$)/i.test(url))) {
        warnings.push({ severity: 'warning', code: 'RULESET_FALLBACK_TEXT',
          message: `「${providerName}」尚无可供检查的规则内容，已保留原链接。请下载规则集后再导出。`, ref });
      }
      rpMap.set(plainScalar('type'), plainScalar('http'));
      rpMap.set(plainScalar('behavior'), plainScalar(behavior));
      rpMap.set(plainScalar('format'), plainScalar(format));
      rpMap.set(plainScalar('url'), quotedScalar(url));
      rpMap.set(plainScalar('path'), quotedScalar(`./rules/${entry.id}.${ruleSetFileExtension(format)}`));
      rpMap.set(plainScalar('interval'), 86400);
    }
    ruleProvidersMap.set(plainScalar(providerName), rpMap);
    usedRuleProviderNames.add(providerName);
    emittedRuleProviderNameById.set(entry.id, providerName);
    return providerName;
  };

  for (const route of project.routes) {
    if (!route.enabled) continue;
    const exitName = exitRefName(route.target);
    if (!exitName) {
      warnings.push({
        severity: 'error',
        code: 'REF_DANGLING',
        message: `分流「${route.name}」的出口已不存在，请重新选择出口。`,
        ref: { kind: 'route', id: route.id },
      });
      continue;
    }

    const ruleLines: string[] = [];
    for (const match of route.matches) {
      if (match.kind === 'preset') {
        ruleLines.push(...expandPresetMihomo(match.preset, exitName));
      } else if (match.kind === 'ruleset') {
        const entry = ruleSetById.get(match.ruleSetId);
        if (!entry) {
          warnings.push({
            severity: 'error',
            code: 'REF_DANGLING',
            message: `分流「${route.name}」引用了不存在的规则集（${match.ruleSetId}）`,
            ref: { kind: 'route', id: route.id },
          });
          continue;
        }
        const rpName = registerRuleProvider(entry);
        if (!rpName) continue;
        ruleLines.push(
          `RULE-SET,${rpName},${exitName}${match.noResolve ? ',no-resolve' : ''}`,
        );
      } else if (match.kind === 'rule') {
        const typeUpper = match.type.toUpperCase();
        if (SHADOWROCKET_ONLY_RULE_TYPES.has(typeUpper)) {
          warnings.push({
            severity: 'warning',
            code: 'RULE_UNSUPPORTED_TARGET',
            message: `分流「${route.name}」中的规则 ${typeUpper},${match.value} 仅 Shadowrocket 支持，导出 Mihomo 配置时已跳过`,
            ref: { kind: 'route', id: route.id },
          });
          continue;
        }
        ruleLines.push(
          `${typeUpper},${match.value},${exitName}${match.noResolve ? ',no-resolve' : ''}`,
        );
      } else if (match.kind === 'raw') {
        if (match.target === 'mihomo') {
          const line = match.line.trim();
          if (line) ruleLines.push(line);
        }
      }
    }
    const note = safeNote(route.note);
    for (const [index, line] of ruleLines.entries()) {
      const item = quotedScalar(line);
      if (index === 0 && note) item.commentBefore = ' ' + note;
      rules.add(item);
    }
  }

  const finalExitName = exitRefName(project.final);
  if (finalExitName) {
    rules.add(quotedScalar(`MATCH,${finalExitName}`));
  } else {
    warnings.push({
      severity: 'error',
      code: 'REF_DANGLING',
      message: '找不到原来的默认出口。未匹配规则的流量将直接连接（DIRECT）。',
      ref: { kind: 'project', id: project.id },
    });
    rules.add(quotedScalar('MATCH,DIRECT'));
  }

  if (ruleProvidersMap.items.length > 0) {
    root.set(plainScalar('rule-providers'), ruleProvidersMap);
  }

  root.set(plainScalar('rules'), rules);

  // ---------- 7. passthrough.mihomo (Section 5.1) ----------
  if (project.passthrough.mihomo) {
    for (const [k, v] of Object.entries(project.passthrough.mihomo)) {
      if (v === undefined) continue;
      root.set(plainScalar(k), toYamlNode(doc, v, k));
    }
  }

  // ---------- 8. Serialize & prepend meta header (Section 9) ----------
  const bodyYaml = doc.toString({ indent: 2, lineWidth: 0 });
  const meta = encodeMetaHeader(project, bodyYaml);
  if (meta.warning) {
    warnings.push({
      severity: 'warning',
      code: 'META_TOO_LARGE',
      message: meta.warning,
      ref: { kind: 'project', id: project.id },
    });
  }

  const yaml = meta.line ? `${meta.line}\n${bodyYaml}` : bodyYaml;
  return { yaml, warnings, ruleSnapshots, providerSubscriptionIds: [...providerSubscriptionIds] };
}
