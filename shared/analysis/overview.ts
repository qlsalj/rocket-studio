// Topology overview: the project as "where traffic goes" rather than a node per rule.
//
//   出口 cards (one per destination, listing the routes that go there)
//     (a chain or group nothing uses yet sits in the next column, marked unused)
//     → 子组 / 链路 they are built from
//       → 订阅 / 手动节点 the nodes come from
//
// Routes are not separate nodes here; they are chips on the card of the exit they use. Groups with
// identical members that are used as exits share one card. Pure data, no layout.

import type { BuiltinExitName, ExitRef, Policy, PolicyMember, Project, Route, RouteMatch } from '../model/types';
import { findPolicyStacks } from './policyStacks';
import { projectUsesBuiltin } from '../model/ops';

export interface OverviewRouteChip {
  routeId: string; // '__FINAL__' for the final route
  name: string;
  kindLabel: string; // 规则集 / 后缀 / 域名 / IP … ('' for FINAL)
  isFinal: boolean;
  isException: boolean;
  enabled: boolean;
  /** The group it goes to, when its exit is a group: tells a stack card's routes apart. */
  targetPolicyId?: string;
}

export type OverviewCard =
  | { key: string; kind: 'policy'; policyId: string }
  | { key: string; kind: 'stack'; policyIds: string[] }
  | { key: string; kind: 'chain'; chainId: string }
  | { key: string; kind: 'builtin'; name: BuiltinExitName }
  | { key: string; kind: 'node'; exit: Extract<ExitRef, { kind: 'node' }> }
  | { key: string; kind: 'sub'; subscriptionId: string }
  | { key: string; kind: 'manual' };

export interface OverviewExit {
  card: OverviewCard;
  routes: OverviewRouteChip[]; // in rule order
}

export interface OverviewModel {
  exits: OverviewExit[]; // ordered by their first route
  inner: { card: OverviewCard; unused: boolean }[]; // groups / chains the exits are built from
  sources: OverviewCard[]; // subscriptions + manual nodes
  links: { from: string; to: string }[];
  builtinMembers: Map<string, BuiltinExitName[]>; // card key -> DIRECT / PROXY / REJECT it may pick
}

export const MANUAL_KEY = 'sub:__manual__';

const RULE_TYPE_LABEL: Record<string, string> = {
  DOMAIN: '域名',
  'DOMAIN-SUFFIX': '后缀',
  'DOMAIN-KEYWORD': '关键词',
  'DOMAIN-WILDCARD': '通配',
  'IP-CIDR': 'IP',
  'IP-CIDR6': 'IP',
  'IP-ASN': 'ASN',
  GEOIP: 'GeoIP',
  'USER-AGENT': 'UA',
  'URL-REGEX': 'URL',
  'PROCESS-NAME': '进程',
  'DST-PORT': '端口',
};

export function matchKindLabel(m: RouteMatch): string {
  if (m.kind === 'ruleset') return '规则集';
  if (m.kind === 'preset') return '预设';
  if (m.kind === 'raw') return '原样';
  return RULE_TYPE_LABEL[m.type] ?? m.type;
}

/** What kind of matches a route has, in a word: 规则集, 后缀, IP, … or 混合. */
export function routeKindLabel(route: Route): string {
  const labels = new Set(route.matches.map(matchKindLabel));
  if (labels.size === 0) return '';
  return labels.size === 1 ? [...labels][0] : '混合';
}

const BUILTINS: BuiltinExitName[] = ['DIRECT', 'PROXY', 'REJECT'];

/** DIRECT is a permanent drop target. The other builtins need a real consumer. */
export function visibleTopologyBuiltins(project: Project): BuiltinExitName[] {
  return BUILTINS.filter(name => name === 'DIRECT' || projectUsesBuiltin(project, name));
}

function nodeRefKey(ref: Extract<ExitRef, { kind: 'node' }>): string {
  return ref.node.kind === 'sub'
    ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
    : `node:manual:${ref.node.manualNodeId}`;
}

export interface BuildOverviewOptions {
  /** When true, keep every exit policy as its own `policy:<id>` card instead of collapsing identical exits into `stack:<id>`. */
  disableStacking?: boolean;
  /** Keep distinct default paths and a dedicated FINAL visible, with single-node exits at the bottom. */
  defaultFlow?: boolean;
  /** Main canvas only. Keep the full inventory for pickers and explicitly placed draft cards. */
  hideUnusedBuiltins?: boolean;
}

export function buildOverview(project: Project, options?: BuildOverviewOptions): OverviewModel {
  const policyById = new Map(project.policies.map((p) => [p.id, p]));
  const chainById = new Map(project.chains.map((c) => [c.id, c]));

  // 1. Every route (top-level, exception, final) in rule order, grouped by the exit it uses
  type Pending = { ref: ExitRef; chip: OverviewRouteChip };
  const pending: Pending[] = project.routes.map((r) => ({
    ref: r.target,
    chip: {
      routeId: r.id,
      name: r.name,
      kindLabel: routeKindLabel(r),
      isFinal: false,
      isException: Boolean(r.exceptionOf),
      enabled: r.enabled !== false,
      ...(r.target.kind === 'policy' ? { targetPolicyId: r.target.policyId } : {}),
    },
  }));
  pending.push({
    ref: project.final,
    chip: {
      routeId: '__FINAL__',
      name: 'FINAL（兜底）',
      kindLabel: '',
      isFinal: true,
      isException: false,
      enabled: true,
      ...(project.final.kind === 'policy' ? { targetPolicyId: project.final.policyId } : {}),
    },
  });

  const exitPolicyIds = new Set<string>();
  for (const p of pending) if (p.ref.kind === 'policy' && policyById.has(p.ref.policyId)) exitPolicyIds.add(p.ref.policyId);

  // Identical exit groups share a card (unless stacking is disabled, e.g. on sandbox draft boards)
  const stackOf = new Map<string, string>();
  const stackMembers = new Map<string, string[]>();
  if (!options?.disableStacking) {
    const final = project.final;
    const dedicatedFinal = options?.defaultFlow && final.kind === 'policy' &&
      !project.routes.some(r => r.target.kind === 'policy' && r.target.policyId === final.policyId)
      ? final.policyId : undefined;
    const exitPolicies = project.policies.filter((p) => exitPolicyIds.has(p.id) && p.id !== dedicatedFinal);
    for (const st of findPolicyStacks(exitPolicies, { distinguishDefault: options?.defaultFlow })) {
      const key = `stack:${st.id}`;
      stackMembers.set(key, st.policyIds);
      for (const pid of st.policyIds) stackOf.set(pid, key);
    }
  }

  const policyKey = (id: string) => stackOf.get(id) ?? `policy:${id}`;
  const keyOfRef = (ref: ExitRef): string => {
    switch (ref.kind) {
      case 'policy':
        return policyKey(ref.policyId);
      case 'chain':
        return `chain:${ref.chainId}`;
      case 'builtin':
        return `builtin:${ref.name}`;
      case 'node':
        return nodeRefKey(ref);
    }
  };
  const cardOfRef = (ref: ExitRef, key: string): OverviewCard => {
    if (key.startsWith('stack:')) return { key, kind: 'stack', policyIds: stackMembers.get(key)! };
    switch (ref.kind) {
      case 'policy':
        return { key, kind: 'policy', policyId: ref.policyId };
      case 'chain':
        return { key, kind: 'chain', chainId: ref.chainId };
      case 'builtin':
        return { key, kind: 'builtin', name: ref.name };
      case 'node':
        return { key, kind: 'node', exit: ref };
    }
  };

  const exitsByKey = new Map<string, OverviewExit>();
  for (const p of pending) {
    const key = keyOfRef(p.ref);
    let ex = exitsByKey.get(key);
    if (!ex) {
      ex = { card: cardOfRef(p.ref, key), routes: [] };
      exitsByKey.set(key, ex);
    }
    ex.routes.push(p.chip);
  }
  for (const name of options?.hideUnusedBuiltins ? visibleTopologyBuiltins(project) : BUILTINS) {
    const key = `builtin:${name}`;
    if (!exitsByKey.has(key)) exitsByKey.set(key, { card: { key, kind: 'builtin', name }, routes: [] });
  }
  const exits = [...exitsByKey.values()];
  const frozen = project.layout?.overview?.exitOrder;
  if (frozen?.length) {
    const rank = new Map(frozen.map((k, i) => [k, i]));
    const at = (k: string) => rank.get(k) ?? Number.MAX_SAFE_INTEGER;
    exits.sort((a, b) => at(a.card.key) - at(b.card.key)); // stable: cards new since then keep rule order
  }

  if (options?.defaultFlow) {
    exits.sort((a, b) => Number(a.card.kind === 'node') - Number(b.card.kind === 'node'));
  }

  // 2. What each card is built from
  const links: { from: string; to: string }[] = [];
  const linkSeen = new Set<string>();
  const link = (from: string, to: string) => {
    const k = `${from}->${to}`;
    if (from === to || linkSeen.has(k)) return;
    linkSeen.add(k);
    links.push({ from, to });
  };
  const builtinMembers = new Map<string, BuiltinExitName[]>();
  const inner = new Map<string, { card: OverviewCard; unused: boolean }>();
  const queue: string[] = [];
  const reach = (key: string, card: () => OverviewCard, unused = false) => {
    if (exitsByKey.has(key) || inner.has(key)) return;
    inner.set(key, { card: card(), unused });
    queue.push(key);
  };

  const addMembers = (fromKey: string, members: PolicyMember[], unused: boolean) => {
    for (const m of members) {
      if (m.kind === 'filter') {
        for (const subId of m.filter.subscriptionIds) link(fromKey, `sub:${subId}`);
      } else if (m.kind === 'node') {
        link(fromKey, m.node.kind === 'sub' ? `sub:${m.node.subscriptionId}` : MANUAL_KEY);
      } else if (m.kind === 'policy') {
        if (!policyById.has(m.policyId)) continue;
        const to = policyKey(m.policyId);
        reach(to, () => ({ key: to, kind: 'policy', policyId: m.policyId }), unused);
        link(fromKey, to);
      } else if (m.kind === 'chain') {
        if (!chainById.has(m.chainId)) continue;
        const to = `chain:${m.chainId}`;
        reach(to, () => ({ key: to, kind: 'chain', chainId: m.chainId }), unused);
        link(fromKey, to);
      } else {
        const list = builtinMembers.get(fromKey) ?? [];
        if (!list.includes(m.name)) list.push(m.name);
        builtinMembers.set(fromKey, list);
      }
    }
  };
  const expand = (card: OverviewCard, unused = false) => {
    if (card.kind === 'policy') {
      const p = policyById.get(card.policyId);
      if (p) addMembers(card.key, p.members, unused);
    } else if (card.kind === 'stack') {
      const p = policyById.get(card.policyIds[0]);
      if (p) addMembers(card.key, p.members, unused);
    } else if (card.kind === 'chain') {
      const c = chainById.get(card.chainId);
      if (!c) return;
      if (
        (c.via.kind === 'policy' && policyById.has(c.via.policyId)) ||
        (c.via.kind === 'chain' && chainById.has(c.via.chainId))
      ) {
        const viaKey = keyOfRef(c.via);
        const via = c.via;
        reach(viaKey, () => cardOfRef(via, viaKey), unused);
        link(card.key, viaKey);
      } else if (c.via.kind === 'node') {
        link(card.key, c.via.node.kind === 'sub' ? `sub:${c.via.node.subscriptionId}` : MANUAL_KEY);
      }
      link(card.key, c.landing.kind === 'sub' ? `sub:${c.landing.subscriptionId}` : MANUAL_KEY);
    } else if (card.kind === 'node') {
      const n = card.exit.node;
      link(card.key, n.kind === 'sub' ? `sub:${n.subscriptionId}` : MANUAL_KEY);
    }
  };
  for (const ex of exits) expand(ex.card, false);
  while (queue.length > 0) {
    const entry = inner.get(queue.shift()!)!;
    expand(entry.card, entry.unused);
  }

  // Chains no route or group uses yet (e.g. just made for a 落地 node) sit with the groups, not
  // among the exits: the exit column is for where traffic goes. Routes can still be dropped on them.
  for (const c of project.chains) {
    const key = `chain:${c.id}`;
    if (exitsByKey.has(key) || inner.has(key)) continue;
    const card: OverviewCard = { key, kind: 'chain', chainId: c.id };
    inner.set(key, { card, unused: true });
    expand(card, false); // its 前置 group is in use: by this chain
    while (queue.length > 0) {
      const entry = inner.get(queue.shift()!)!;
      expand(entry.card, entry.unused); // …and so is everything that group is built from
    }
  }

  // Groups nothing uses still need a place on the canvas
  for (const p of project.policies) {
    const key = policyKey(p.id);
    if (exitsByKey.has(key) || inner.has(key)) continue;
    inner.set(key, { card: { key, kind: 'policy', policyId: p.id }, unused: true });
    queue.push(key);
    while (queue.length > 0) {
      const entry = inner.get(queue.shift()!)!;
      expand(entry.card, true);
    }
  }

  const sources: OverviewCard[] = project.subscriptions.map((s) => ({
    key: `sub:${s.id}`,
    kind: 'sub',
    subscriptionId: s.id,
  }));
  if (project.manualNodes.length > 0) sources.push({ key: MANUAL_KEY, kind: 'manual' });
  const sourceKeys = new Set(sources.map((s) => s.key));

  return {
    exits,
    inner: [...inner.values()],
    sources,
    links: links.filter((l) => !l.to.startsWith('sub:') || sourceKeys.has(l.to)),
    builtinMembers,
  };
}

/** Policies a card stands for (one, or all groups of a stack). */
export function cardPolicies(project: Project, card: OverviewCard): Policy[] {
  const ids = card.kind === 'policy' ? [card.policyId] : card.kind === 'stack' ? card.policyIds : [];
  return ids.map((id) => project.policies.find((p) => p.id === id)).filter((p): p is Policy => Boolean(p));
}
