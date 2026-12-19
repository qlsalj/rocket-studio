// Intent model types per docs/DESIGN.md Section 4, 5, 6, 8, 10

export interface Project {
  schemaVersion: 1;
  id: string; // uuid
  name: string;
  createdAt: string; // ISO
  updatedAt: string;
  subscriptions: Subscription[];
  manualNodes: ManualNode[];
  policies: Policy[];
  chains: Chain[];
  routes: Route[]; // ordered, higher = higher priority
  final: ExitRef;
  settings: ProjectSettings;
  passthrough: Passthrough;
  layout?: ProjectLayout; // canvas arrangement only; never affects compiled output
}

// ---------- Canvas layout ----------
export interface CanvasPoint {
  /** Positions explicitly placed on the default-flow canvas, after the five-column redesign. */
  flow?: true;
  x: number;
  y: number;
}

/** A second (third …) card for the same group / chain / subscription, placed by the user. */
export interface OverviewAlias extends CanvasPoint {
  id: string;
  of: string; // overview card key, e.g. "policy:<id>", "sub:<id>"
}

export interface OverviewLayout {
  /** Display only these explicitly expanded routes as separate cards on this canvas. */
  expandedRoutes?: string[];
  positions?: Record<string, CanvasPoint>; // card key -> position the user dragged it to
  aliases?: OverviewAlias[];
  /**
   * Exit cards in the order they had on the canvas before the app itself reordered routes (placing a
   * new route above the one that swallowed it). Rule order decides the default column order; this
   * keeps cards from jumping around until the user asks for 自动排版.
   */
  exitOrder?: string[];
  /**
   * 图层: more boards over the same config. 「全部」 (everything above) is always there; each extra
   * layer shows only the cards put on it, laid out on its own. Layout only: never compiled.
   */
  boards?: OverviewBoard[];
}

export interface LayerDraft {
  policies: Policy[];
  chains: Chain[];
  routes: Route[];
  final?: ExitRef;
  ruleSets: RuleSetEntry[];
  /** Keys of main-project items explicitly imported/referenced in this sandbox. Upstream references stay intact. */
  sourceCardKeys?: string[];
  /** Main route IDs explicitly removed inside this sandbox (keeps untouched imported routes clean). */
  omittedRouteIds?: string[];
  /** Optional non-builtin policy/chain exit that takes over main project's remaining PROXY traffic on apply. */
  proxyTakeoverExit?: ExitRef;
}

export interface OverviewBoard {
  /** Display only these explicitly expanded routes as separate cards on this canvas. */
  expandedRoutes?: string[];
  id: string;
  name: string;
  cards: string[]; // card keys on this layer (keys of cards that no longer exist are kept, and skipped)
  positions?: Record<string, CanvasPoint>; // where the user put them on this layer
  /** Omit or 'view' = existing view layer; 'sandbox' = isolated draft layer. */
  mode?: 'view' | 'sandbox';
  /** Isolated draft state when mode === 'sandbox'. Never stores subscription URLs, secrets, passwords, or node URIs. */
  draft?: LayerDraft;
  /** Visual-only local-device anchor connections (e.g. ['sub:<id>']). */
  localEntryTargets?: string[];
}

export interface ProjectLayout {
  overview?: OverviewLayout;
}

// ---------- Subscriptions & Nodes ----------
export type SubscriptionKind = 'landing' | 'airport';

export interface SubscriptionUserInfo {
  upload?: number;
  download?: number;
  total?: number;
  expire?: number;
}

export interface Subscription {
  id: string;
  name: string; // unique, used as Mihomo provider name
  kind: SubscriptionKind;
  urlSecretRef: string; // keychain key; URL is never stored in project file
  userAgent?: string; // default 'clash.meta'
  updateIntervalHours: number; // default 24
  /** How Shadowrocket uses this subscription (Section 6.2) */
  // Negative guards only. Never use as selectable nodes or a subscription cache.
  shadowrocketGuardNames?: string[];
  shadowrocketMode: 'policy-path' | 'app'; // landing default 'app', airport default 'policy-path'
  cache?: {
    /** Most recent refresh attempt (or legacy cache creation time). */
    fetchedAt: string;
    /** Absent on legacy projects, null when no successful fetch is known. */
    lastSuccessAt?: string | null;
    nodes: CachedNode[]; // metadata only, no credentials
    userInfo?: SubscriptionUserInfo;
    error?: string;
  };
}

export interface CachedNode {
  name: string; // already passed through sanitizeNodeName
  /**
   * The name as the subscription itself sends it, kept only when sanitizing changed it
   * (`HK,01` → `HK，01`, collapsed spaces). Mihomo's provider still sees this one, so exact
   * Mihomo filters must match it rather than `name`.
   */
  rawName?: string;
  type: string; // ss / vmess / trojan / vless / hysteria2 / tuic / ...
  server?: string;
  port?: number;
  region?: string; // inferRegionFromNodeName
}

export interface ManualNode {
  id: string;
  name: string;
  uriSecretRef: string; // full URI stored in keychain
  meta: CachedNode;
}

/** Node reference: subscription node or manual node */
export type NodeRef =
  | { kind: 'sub'; subscriptionId: string; nodeName: string }
  | { kind: 'manual'; manualNodeId: string };

// ---------- Node Filter ----------
export interface NodeFilter {
  /** Preserve a single named pool across Shadowrocket imports and exports. */
  namedPool?: boolean;
  subscriptionIds: string[]; // at least 1
  /** Groups are AND-ed; keywords inside a group are OR-ed. Case-insensitive literal match. Max 3 groups */
  keywordGroups: string[][];
  excludeKeywords: string[]; // match any -> exclude
  /** Advanced: raw regex. If set, ignores keywordGroups. Must be RE2 compatible for Mihomo (Section 5.4) */
  includeRegex?: string;
  excludeRegex?: string;
}

// ---------- Policies ----------
export type PolicyType = 'select' | 'url-test' | 'fallback' | 'load-balance' | 'random';

export interface HealthCheck {
  url: string; // default 'http://www.gstatic.com/generate_204'
  intervalSec: number; // default 300
  timeoutMs: number; // default 5000
  toleranceMs: number; // default 50 (url-test only)
  lazy: boolean; // default true (Mihomo only)
}

export type PolicyMember =
  | { kind: 'filter'; filter: NodeFilter }
  | { kind: 'node'; node: NodeRef }
  | { kind: 'policy'; policyId: string }
  | { kind: 'chain'; chainId: string }
  | { kind: 'builtin'; name: BuiltinExitName };

export interface NoteFields {
  note?: string;
  /** A cleared user note remains protected even when note itself is omitted on disk. */
  noteSource?: 'user' | 'agent' | 'group';
}

export interface Policy extends NoteFields {
  defaultProxy?: boolean;
  id: string;
  name: string;
  type: PolicyType;
  members: PolicyMember[]; // ordered (fallback follows this order)
  healthCheck: HealthCheck;
  loadBalanceStrategy?: 'consistent-hashing' | 'round-robin' | 'sticky-sessions'; // Mihomo
  /** Auto-created exit policy for a multi-exit route (Section 4.6) */
  autoForRouteId?: string;
  role?: 'front' | 'exit' | 'general'; // UI placement only
  ui?: { x: number; y: number; collapsed?: boolean };
}

// ---------- Chains ----------
export interface Chain extends NoteFields {
  id: string;
  name: string; // exit name, e.g. "TW 出口"; must not equal any node name
  landing: NodeRef; // landing node
  via: ExitRef; // front-proxy: usually a Policy, can also be a Chain or Node
  ui?: { x: number; y: number };
}

// ---------- Exit Reference ----------
/**
 * Built-in exits. PROXY is Shadowrocket's "currently selected server" (picked on
 * the App's home screen); Mihomo has no equivalent, so the Mihomo compiler
 * emits a `select` group named PROXY for it.
 */
export type BuiltinExitName = 'DIRECT' | 'REJECT' | 'PROXY';

export type ExitRef =
  | { kind: 'builtin'; name: BuiltinExitName }
  | { kind: 'policy'; policyId: string }
  | { kind: 'chain'; chainId: string }
  | { kind: 'node'; node: NodeRef };

// ---------- Routes ----------
export type RouteMatch =
  | { kind: 'ruleset'; ruleSetId: string; noResolve?: boolean }
  | { kind: 'rule'; type: RuleType; value: string; noResolve?: boolean }
  | { kind: 'preset'; preset: 'cn' | 'lan' }
  | { kind: 'raw'; target: 'shadowrocket' | 'mihomo'; line: string };

export type RuleType =
  | 'DOMAIN'
  | 'DOMAIN-SUFFIX'
  | 'DOMAIN-KEYWORD'
  | 'DOMAIN-WILDCARD'
  | 'DOMAIN-REGEX'
  | 'IP-CIDR'
  | 'IP-CIDR6'
  | 'IP-ASN'
  | 'GEOIP'
  | 'GEOSITE'
  | 'DST-PORT'
  | 'PROCESS-NAME'
  | 'USER-AGENT'
  | 'URL-REGEX';

export interface AcceptedShadow {
  byRouteId: string;
  /** Original upper route id included in the saved fingerprint before sandbox remapping. */
  fingerprintRouteId?: string;
  fingerprint: string;
}

export interface Route extends NoteFields {
  id: string;
  name: string; // UI display + comment header
  matches: RouteMatch[]; // any match triggers this route
  target: ExitRef;
  enabled: boolean;
  acceptedShadows?: AcceptedShadow[];
  exceptionOf?: string;
  /** Explicit promotion keeps the exception linked to its parent across draft application. */
  priorityBeforeId?: string;
}

export interface MihomoRuleSetSpec {
  url: string;
  behavior: 'classical' | 'domain' | 'ipcidr';
  format: 'yaml' | 'text' | 'mrs';
}

export interface RuleSetPin {
  ref: string;
  pinnedAt: string;
  originalShadowrocketUrl?: string;
  originalMihomoUrl?: string;
}

export interface RuleSetEntry {
  id: string;
  name: string;
  category?: string;
  shadowrocketUrl?: string;
  mihomo?: MihomoRuleSetSpec;
  pin?: RuleSetPin;
}

export interface ProjectSettings {
  ruleSets: RuleSetEntry[];
  defaultHealthCheck: HealthCheck;
  ipv6: boolean; // default false
  shadowrocket: {
    generalOverrides: Record<string, string>;
    // 'template' (default): start [General] from the built-in template and apply overrides.
    // 'imported': the project came from a config; emit only its own [General] keys, in its order.
    generalBase?: 'template' | 'imported';
  };
  mihomo: { base: 'strict-default' | 'minimal'; overrides: Record<string, unknown> };
}

export interface Passthrough {
  shadowrocket?: {
    general?: { key: string; value: string }[];
    sections?: { name: string; lines: string[] }[];
  };
  mihomo?: Record<string, unknown>;
}

// ---------- Compile / Validate / Import Types ----------
export type CompileTarget = 'shadowrocket' | 'mihomo';

export type ModelIssueSeverity = 'error' | 'warning' | 'info';

export type ModelRef =
  | { kind: 'project'; id: string }
  | { kind: 'subscription'; id: string }
  | { kind: 'manualNode'; id: string }
  | { kind: 'policy'; id: string }
  | { kind: 'chain'; id: string }
  | { kind: 'route'; id: string }
  | { kind: 'ruleset'; id: string };

export type ModelFix = { label: string; targetId: string } & (
  | { action: 'REMOVE_POLICY' | 'SET_FINAL_DIRECT' }
  | { action: 'REFERENCE_SUBSCRIPTION'; subscriptionId: string }
);

export interface ModelIssue {
  severity: ModelIssueSeverity;
  code: string;
  message: string;
  ref: ModelRef;
  target?: CompileTarget;
  fix?: ModelFix;
  suggestedName?: string;
  members?: string[];
}

export interface CompileIssue {
  severity: ModelIssueSeverity;
  code: string;
  message: string;
  ref?: ModelRef;
}

export type ChecklistItem =
  | { kind: 'add-subscription'; subscriptionName: string }
  | { kind: 'proxy-via'; text?: string; landingNodeName: string; viaName: string };

export interface ImportFinding {
  id: string;
  kind:
    | 'missing-sub-url'
    | 'possible-chain'
    | 'unsupported-provider'
    | 'deprecated-relay'
    | 'ambiguous-chain-landing'
    | 'raw-rule'
    | 'provider-filter'
    | 'meta-modified'
    | 'identical-groups';
  message: string;
  ref?: ModelRef;
  details?: Record<string, unknown>;
}

export interface ImportResult {
  project: Project;
  secrets: Record<string, string>;
  findings: ImportFinding[];
  source: CompileTarget;
  restoredFromMeta: boolean;
}
