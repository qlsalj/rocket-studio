import { matchNodesByFilter } from '../compile/filters';
import type { NodeRef, PolicyMember, Project } from '../model/types';
import { MANUAL_KEY, type OverviewModel } from './overview';

export const LOCAL_NET_KEY = 'local:network';
export type FlowColumn = 0 | 1 | 2 | 3 | 4;

export interface FlowLink {
  from: string; // consumer, drawn on the right
  to: string; // provider, drawn on the left
  // A fallback backup stays visible; a select option only appears on selection.
  kind: 'default' | 'fallback' | 'direct' | 'reject' | 'optional' | 'node';
  /** A direct reference to a VPS node, as distinct from a chain using that VPS. */
  landingNodeName?: string;
}

export interface OverviewFlow {
  links: FlowLink[];
  columns: Map<string, FlowColumn>;
  options: Map<string, string>;
}

const nodeSource = (n: NodeRef) => n.kind === 'sub' ? 'sub:' + n.subscriptionId : MANUAL_KEY;

/**
 * Project default paths onto the overview's actual keys, including stacks.
 * Keep membership in OverviewModel intact for editing and other consumers.
 */
export function buildOverviewFlow(
  project: Project, overview: OverviewModel, expandedRoutes: readonly string[] = [],
): OverviewFlow {
  const columns = new Map<string, FlowColumn>([[LOCAL_NET_KEY, 0]]);
  const options = new Map<string, string>();
  const cards = [...overview.exits, ...overview.inner].map(item => item.card);
  const policies = new Map(project.policies.map(p => [p.id, p]));
  const chains = new Map(project.chains.map(c => [c.id, c]));
  const subscriptions = new Map(project.subscriptions.map(s => [s.id, s]));
  const policyKeys = new Map<string, string>();
  for (const c of cards) {
    if (c.kind === 'stack') for (const id of c.policyIds) policyKeys.set(id, c.key);
    if (c.kind === 'policy') policyKeys.set(c.policyId, c.key);
  }

  // Incoming references, including optional ones, determine placement even if
  // the same card has route chips of its own. Chain fronts take precedence.
  const fronts = new Set<string>();
  const referenced = new Set<string>();
  for (const { from, to } of overview.links) {
    referenced.add(to);
    if (from.startsWith('chain:') && (to.startsWith('policy:') || to.startsWith('stack:'))) fronts.add(to);
  }
  for (const src of overview.sources) {
    columns.set(src.key, src.kind === 'sub' && subscriptions.get(src.subscriptionId)?.kind === 'landing' ? 2 : 0);
  }
  const exits = new Set(overview.exits.map(e => e.card.key));
  for (const c of cards) {
    // A filter fed entirely by airports belongs beside them even if routes
    // use it directly. Leave landing filters and mixed paths downstream.
    const members = c.kind === 'policy' || c.kind === 'stack'
      ? policies.get(c.kind === 'policy' ? c.policyId : c.policyIds[0])?.members : undefined;
    const airportFilter = members?.length && members.every(m =>
      m.kind === 'filter' && m.filter.subscriptionIds.length > 0
      && m.filter.subscriptionIds.every(id => subscriptions.get(id)?.kind === 'airport'));
    if (fronts.has(c.key) || airportFilter) columns.set(c.key, 1);
    else if (referenced.has(c.key) || !exits.has(c.key)) columns.set(c.key, 3);
    else columns.set(c.key, 4);
  }

  const edges = new Map<string, FlowLink>();
  const connect = (from: string, to: string | undefined, kind: FlowLink['kind'], landingNodeName?: string) => {
    if (!to || from === to || !columns.has(to)) return;
    const key = JSON.stringify([from, to, landingNodeName]);
    // Many individual nodes share one source. A real default from that source
    // always wins over a possible one, independent of member order.
    const prev = edges.get(key);
    if (!prev || prev.kind === 'optional') {
      edges.set(key, { from, to, kind, ...(landingNodeName ? { landingNodeName } : {}) });
    }
  };
  const connectNode = (from: string, node: NodeRef, kind: FlowLink['kind']) =>
    connect(from, nodeSource(node), kind,
      node.kind === 'sub' && subscriptions.get(node.subscriptionId)?.kind === 'landing' ? node.nodeName : undefined);

  function connectMember(from: string, m: PolicyMember, kind: 'default' | 'optional' | 'fallback') {
    switch (m.kind) {
      case 'policy': return connect(from, policyKeys.get(m.policyId), kind);
      case 'chain': return connect(from, 'chain:' + m.chainId, kind);
      case 'node': return connectNode(from, m.node, kind);
      case 'filter':
        for (const id of m.filter.subscriptionIds) connect(from, 'sub:' + id, kind);
        return;
      case 'builtin':
        if (m.name === 'DIRECT') connect(from, LOCAL_NET_KEY, kind === 'optional' ? 'optional' : 'direct');
        else connect(from, 'builtin:' + m.name, kind);
    }
  }

  for (const c of cards) {
    if (c.kind === 'node') connectNode(c.key, c.exit.node, 'node');
    if (c.kind === 'builtin' && c.name === 'DIRECT') connect(c.key, LOCAL_NET_KEY, 'direct');
    if (c.kind === 'chain') {
      const chain = chains.get(c.chainId);
      if (!chain) continue;
      connectMember(c.key, chain.via, 'default');
      // The row renderer folds this pair onto the VPS card if the row exists.
      connect(c.key, nodeSource(chain.landing), 'default');
    }
    if (c.kind !== 'policy' && c.kind !== 'stack') continue;
    const p = policies.get(c.kind === 'stack' ? c.policyIds[0] : c.policyId);
    if (!p) continue;
    const labels = new Set<string>();
    const nodes = new Set<string>();
    let missingCache = false;
    p.members.forEach((m, index) => {
      const optional = p.type === 'select' && index > 0;
      const backup = p.type === 'fallback' && index > 0;
      connectMember(c.key, m, optional ? 'optional' : backup ? 'fallback' : 'default');
      if (!optional) return;
      if (m.kind === 'builtin') labels.add(m.name);
      if (m.kind === 'policy') labels.add(policies.get(m.policyId)?.name ?? '缺失的组');
      if (m.kind === 'chain') labels.add(chains.get(m.chainId)?.name ?? '缺失的链路');
      if (m.kind === 'node') {
        const n = m.node;
        nodes.add(n.kind === 'sub' ? n.subscriptionId + ':' + n.nodeName : 'manual:' + n.manualNodeId);
      }
      if (m.kind === 'filter') {
        for (const id of m.filter.subscriptionIds) {
          const cache = subscriptions.get(id)?.cache;
          if (!cache) missingCache = true;
          else for (const n of matchNodesByFilter(cache.nodes, m.filter)) nodes.add(id + ':' + n.name);
        }
      }
    });
    if (nodes.size) labels.add(nodes.size + ' 个节点');
    if (missingCache) labels.add('待更新的订阅');
    if (labels.size) options.set(c.key, [...labels].join(' · '));
  }

  // Walk only defaults from exits and standalone components (e.g. a new
  // chain being edited). An Auto group that only occurs as a select option
  // must not light up its entire upstream subscription on the idle canvas.
  const links = [...edges.values()];
  const providers = new Map<string, string[]>();
  for (const l of links) {
    if (l.kind === 'optional') continue;
    const list = providers.get(l.from) ?? [];
    list.push(l.to);
    providers.set(l.from, list);
  }
  const active = new Set(cards.filter(c => exits.has(c.key) || !referenced.has(c.key)).map(c => c.key));
  for (const key of active) {
    for (const provider of providers.get(key) ?? []) active.add(provider);
  }
  for (const edge of links) if (!active.has(edge.from)) edge.kind = 'optional';
  // Each rule is a chip unless explicitly expanded on this board. Add display-only
  // edges after reachability, so expanding a rule never changes the selected path.
  const expanded = new Set(expandedRoutes);
  for (const { card, routes } of overview.exits) {
    const policy = card.kind === 'policy' ? policies.get(card.policyId) : undefined;
    if (policy?.type === 'select' && policy.members[0]?.kind === 'chain' && columns.get(card.key) === 4) {
      columns.set(card.key, 3);
    }
    for (const route of routes) {
      if (!expanded.has(route.routeId)) continue;
      const key = 'route:' + route.routeId;
      if (card.key === 'builtin:REJECT') {
        columns.set(key, 3);
        links.push({ from: card.key, to: key, kind: 'reject' });
      } else {
        if (columns.get(card.key) === 4) columns.set(card.key, 3);
        columns.set(key, 4);
        links.push({ from: key, to: card.key, kind: 'default' });
      }
    }
  }
  return { links, columns, options };
}
