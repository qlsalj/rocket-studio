export type BuiltinPolicy =
  | 'DIRECT'
  | 'PROXY'
  | 'REJECT'
  | 'REJECT-TINYGIF'
  | 'REJECT-DROP'
  | 'REJECT-IMG'
  | 'REJECT-NO-DROP';

export type ProxyGroupType =
  | 'select'
  | 'url-test'
  | 'fallback'
  | 'load-balance'
  | 'random';

export type ShadowrocketRuleType =
  | 'DOMAIN'
  | 'DOMAIN-SUFFIX'
  | 'DOMAIN-KEYWORD'
  | 'DOMAIN-WILDCARD'
  | 'DOMAIN-SET'
  | 'RULE-SET'
  | 'IP-CIDR'
  | 'IP-CIDR6'
  | 'IP-ASN'
  | 'GEOIP'
  | 'USER-AGENT'
  | 'URL-REGEX'
  | 'DEST-PORT'
  | 'DST-PORT'
  | 'IN-PORT'
  | 'SRC-IP'
  | 'PROTOCOL'
  | 'SCRIPT'
  | 'AND'
  | 'OR'
  | 'NOT'
  | 'FINAL';

export interface GeneralEntry {
  id: string;
  key: string;
  value: string;
  comment?: string;
  enabled: boolean;
}

export interface NodePoolItem {
  id: string;
  name: string;
  protocol?: string;
  server?: string;
  port?: number;
  region?: string;
  source?: string; // 'imported-conf' | 'subscription' | 'manual' | 'chain-wizard'
  subscriptionGroup?: string;
  resolvedServerIp?: string;
  /** Manually annotated real landing/exit IP (distinguished from entry/relay server IP) */
  exitIp?: string;
  exitLabel?: string;
  /** Metadata for Shadowrocket chained nodes ("代理通过") */
  chainRelay?: {
    landingNode: string;
    relayNode: string;
  };
}

export interface ExitProbeResult {
  ok: boolean;
  ip?: string;
  country?: string;
  region?: string;
  city?: string;
  isp?: string;
  latencyMs?: number;
  viaProxy?: string;
  probedAt: string;
  error?: string;
}

export interface PolicyExitEstimate {
  kind: 'direct' | 'reject' | 'current-proxy' | 'node' | 'group-dynamic' | 'unknown';
  policyChain: string[];
  finalNodeName?: string;
  finalNode?: NodePoolItem;
  /** '主用 + N 备用' for fallback, '预估' for url-test/select, etc. */
  modeTag?: string;
  backupCount?: number;
  backupNodes?: string[];
  /** Real exit IP (landing IP) if manually annotated */
  landingIp?: string;
  landingLabel?: string;
  /** Server/entry IP (from node.server or DNS) */
  entryIp?: string;
  entryServer?: string;
}

export interface ProxyGroup {
  id: string;
  name: string;
  type: ProxyGroupType | string;
  members: string[];
  policyRegexFilter?: string;
  policyPath?: string;
  policySelectName?: string;
  url?: string;
  interval?: number;
  timeout?: number;
  tolerance?: number;
  updateInterval?: number;
  hidden?: boolean;
  noAlert?: boolean;
  icon?: string;
  extraParams: Record<string, string>;
  comment?: string;
  enabled: boolean;
  position?: { x: number; y: number };
}

export interface RoutingRule {
  id: string;
  type: string;
  value: string;
  policy: string;
  options: string[];
  comment?: string;
  enabled: boolean;
  rawLine?: string;
}

export interface HostEntry {
  id: string;
  domain: string;
  value: string;
  comment?: string;
  enabled: boolean;
}

export interface UrlRewriteEntry {
  id: string;
  pattern: string;
  replacement: string;
  action: string;
  comment?: string;
  enabled: boolean;
  rawLine?: string;
}

export interface ScriptEntry {
  id: string;
  name: string;
  rawValue: string;
  comment?: string;
  enabled: boolean;
}

export interface ExtraSection {
  name: string;
  lines: string[];
}

export interface ShadowrocketConfig {
  meta: {
    name: string;
    sourceUrl?: string;
    updatedAt: string;
  };
  headerComments: string[];
  general: GeneralEntry[];
  proxyGroups: ProxyGroup[];
  rules: RoutingRule[];
  hosts: HostEntry[];
  urlRewrites: UrlRewriteEntry[];
  headerRewrites: string[];
  mitm: GeneralEntry[];
  scripts: ScriptEntry[];
  extraSections: ExtraSection[];
  nodePool: NodePoolItem[];
  /** Comments that sit at the end of a known section (keyed by lower-case section name), kept for lossless round-trips */
  trailingComments?: Record<string, string[]>;
}

export type ValidationSeverity = 'error' | 'warning' | 'info';

export type ValidationSection =
  | 'Structure'
  | 'General'
  | 'Proxy Group'
  | 'Rule'
  | 'Host'
  | 'URL Rewrite'
  | 'MITM'
  | 'Script';

export interface QuickFixAction {
  label: string;
  actionType:
    | 'FIX_MATCH_TO_FINAL'
    | 'FIX_GITHUB_BLOB_URL'
    | 'MOVE_FINAL_TO_END'
    | 'ADD_NO_RESOLVE'
    | 'ADD_FINAL_RULE'
    | 'FIX_GEOSITE_TO_RULESET'
    | 'FIX_BOOL_LOWERCASE'
    | 'REMOVE_DUPLICATE_RULE'
    | 'SET_POLICY_PROXY'
    | 'ADD_MITM_HOSTNAME'
    | 'STRIP_DNS_SUFFIX'
    | 'FIX_BLOCK_QUIC';
  payload?: Record<string, string>;
}

export interface ValidationIssue {
  id: string;
  severity: ValidationSeverity;
  section: ValidationSection;
  targetId?: string;
  code: string;
  message: string;
  suggestion?: string;
  quickFix?: QuickFixAction;
}

export interface RuleSetInspection {
  originalUrl: string;
  normalizedUrl: string;
  convertedFromBlob: boolean;
  ok: boolean;
  statusCode?: number;
  error?: string;
  detectedFormat: 'shadowrocket-list' | 'domain-set' | 'clash-yaml' | 'html' | 'unknown';
  totalLines: number;
  validRuleCount: number;
  invalidLineCount: number;
  unsupportedTypes: string[];
  typeBreakdown: Record<string, number>;
  previewLines: string[];
  convertedRules?: string[];
  memoryWarning?: string;
  fetchedAt: string;
}

export interface ShadowedRuleMatch {
  ruleId: string;
  ruleIndex: number;
  ruleSummary: string;
  policy: string;
  insideRuleSetLine?: string;
}

export interface MatchTraceResult {
  query: string;
  queryType: 'domain' | 'ipv4' | 'ipv6';
  matched: boolean;
  matchedRuleId?: string;
  matchedRuleIndex?: number;
  matchedRuleSummary?: string;
  matchedInsideRuleSetLine?: string;
  policyChain: string[];
  finalAction: string;
  exitEstimate: PolicyExitEstimate;
  checkedCount: number;
  /** Rules above the match that could not be evaluated locally (the real result may differ) */
  uncertainRules?: UncertainRuleNote[];
  /** IPs used for IP-type rules when the query is a domain (only when DNS resolution was requested) */
  resolvedIps?: string[];
  /** Lower-priority rules that would also match this query (excluding FINAL), per Section 13.7 step 5 */
  shadowed?: ShadowedRuleMatch[];
}

export interface UncertainRuleNote {
  ruleId: string;
  index: number;
  summary: string;
  reason: string;
  /** true when the rule could be decided after resolving the queried domain */
  needsDns?: boolean;
}

export interface CatalogRuleSet {
  id: string;
  name: string;
  category: 'AI' | '开发与工具' | '游戏' | '流媒体' | '社交与通讯' | '国内与直连' | '广告与隐私' | '苹果与微软' | '综合分流';
  description: string;
  url: string;
  ruleType: 'RULE-SET' | 'DOMAIN-SET';
  recommendedPolicy: string;
  /** Verified examples from the public files. Never used for matching or compiling. */
  preview?: { shadowrocket: string[]; mihomo: string[] };
  recommendedOptions?: string[];
  repo: string;
  mihomo?: {
    url: string;
    behavior: 'classical' | 'domain' | 'ipcidr';
    format: 'yaml' | 'text' | 'mrs';
  };
}
