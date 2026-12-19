import { sameExitRef } from '@shared/analysis';
import { matchNodesByFilter } from '@shared/compile/filters';
import type { ExitRef, NodeFilter, NodeRef, PolicyMember, Project, Subscription } from '@shared/model/types';
import { DEFAULT_INFO_EXCLUDE_KEYWORDS, isInfoNodeName } from '@shared/shadowrocket-spec';

export function isSubscriptionNode(member: PolicyMember, subId: string) {
  return member.kind === 'node' && member.node.kind === 'sub' && member.node.subscriptionId === subId;
}

export function applySubscriptionFilter(
  members: PolicyMember[],
  subId: string,
  mode: 'coexist' | 'replace',
  filter: NodeFilter,
): PolicyMember[] {
  const added: PolicyMember = { kind: 'filter', filter: { ...filter, subscriptionIds: [subId] } };
  const first = members.findIndex((m) => isSubscriptionNode(m, subId));
  if (mode === 'coexist' || first < 0) return [...members, added];
  // Keep the first replaced node's priority, including a default or primary slot.
  const next = members.filter((m) => !isSubscriptionNode(m, subId));
  next.splice(first, 0, added);
  return next;
}

export function updateMemberFilter(
  members: PolicyMember[],
  index: number,
  filter: NodeFilter,
): PolicyMember[] {
  return members.map((m, i) => (i === index && m.kind === 'filter' ? { kind: 'filter', filter } : m));
}

export function hasMember(members: PolicyMember[], ref: ExitRef) {
  return members.some((m) => m.kind !== 'filter' && sameExitRef(m, ref));
}

export function toggleMember(members: PolicyMember[], ref: ExitRef): PolicyMember[] {
  return hasMember(members, ref)
    ? members.filter((m) => m.kind === 'filter' || !sameExitRef(m, ref))
    : [...members, ref];
}

export function toggleSingleNodeMember(members: PolicyMember[], nodeRef: NodeRef) {
  return toggleMember(members, { kind: 'node', node: nodeRef });
}

function nodeKey(node: NodeRef) {
  return JSON.stringify(node.kind === 'sub' ? [node.subscriptionId, node.nodeName] : [node.manualNodeId]);
}

export function getLandingNodesUsedByChains(project: Project) {
  const used = new Map<string, string[]>();
  for (const { landing, name } of project.chains) {
    const key = nodeKey(landing);
    used.set(key, [...(used.get(key) ?? []), name]);
  }
  return used;
}

export function landingNotice(used: Map<string, string[]>, node: NodeRef) {
  const names = used.get(nodeKey(node));
  return names ? '已用于链路「' + names.join('」、「') + '」' : undefined;
}

export function buildSubscriptionNodeItems(project: Project, sub: Subscription, members: PolicyMember[]) {
  const used = getLandingNodesUsedByChains(project);
  const selected = new Set<string>();
  for (const m of members) {
    if (m.kind === 'node' && m.node.kind === 'sub' && m.node.subscriptionId === sub.id) {
      selected.add(m.node.nodeName);
    }
  }
  // Stale cache entries must remain removable even after a subscription refresh.
  const names = new Set((sub.cache?.nodes ?? []).map((n) => n.name).filter((name) => !isInfoNodeName(name)));
  for (const name of selected) names.add(name);
  return Array.from(names, (name) => {
    const nodeRef: NodeRef = { kind: 'sub', subscriptionId: sub.id, nodeName: name };
    const checked = selected.has(name);
    const notice = sub.kind !== 'airport' ? landingNotice(used, nodeRef) : undefined;
    return { name, nodeRef, checked, notice, disabled: Boolean(notice) && !checked };
  });
}

function splitKeywords(value: string) {
  return [
    ...new Set(
      value
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function subscriptionFilter(subId: string, include: string, exclude: string): NodeFilter {
  return {
    subscriptionIds: [subId],
    keywordGroups: [splitKeywords(include)],
    excludeKeywords: [...new Set([...DEFAULT_INFO_EXCLUDE_KEYWORDS, ...splitKeywords(exclude)])],
  };
}

export function matchingNodes(project: Project, filter: NodeFilter) {
  const pool = project.subscriptions
    .filter((s) => filter.subscriptionIds.includes(s.id))
    .flatMap((s) => s.cache?.nodes ?? [])
    .filter((n) => !isInfoNodeName(n.name));
  return matchNodesByFilter(pool, filter);
}

export function countMatchingNodes(project: Project, filter: NodeFilter) {
  return matchingNodes(project, filter).length;
}

// A keyword filter can also match a chain's raw landing even when direct selection is locked.
export function matchedLandingChains(project: Project, sub: Subscription, filter: NodeFilter) {
  if (sub.kind === 'airport') return [];
  const names = new Set(matchingNodes(project, filter).map((node) => node.name));
  return project.chains
    .filter(
      ({ landing }) =>
        landing.kind === 'sub' && landing.subscriptionId === sub.id && names.has(landing.nodeName),
    )
    .map((chain) => chain.name);
}

export interface MemberRange {
  start: number;
  size: number;
}

export function removeMembers(members: PolicyMember[], { start, size }: MemberRange) {
  return members.filter((_, i) => i < start || i >= start + size);
}

export function groupMembers(members: PolicyMember[]) {
  const groups: MemberRange[] = [];
  for (let start = 0; start < members.length;) {
    const m = members[start];
    let size = 1;
    if (m.kind === 'node' && m.node.kind === 'sub') {
      while (
        start + size < members.length &&
        isSubscriptionNode(members[start + size], m.node.subscriptionId)
      )
        size++;
    }
    groups.push({ start, size });
    start += size;
  }
  return groups;
}

export function moveMembers(members: PolicyMember[], from: MemberRange, to: MemberRange) {
  if (from.start === to.start) return members;
  const next = [...members];
  const moving = next.splice(from.start, from.size);
  const at = from.start < to.start ? to.start + to.size - from.size : to.start;
  next.splice(at, 0, ...moving);
  return next;
}
