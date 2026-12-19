import { lastSuccessAt, usableNodes } from '../subscription/cache';
import { updatePolicy } from './ops';
import type { Policy, PolicyMember, Project } from './types';

export interface WholeSubscriptionMatch {
  subscriptionId: string;
  nodeCount: number;
  startIndex: number;
}

/**
 * Shadowrocket appends the provider pool after the fixed members. A set
 * comparison alone can reorder a fallback or change a select's first choice.
 * Only replace an exact suffix in provider order, never a hand-picked subset.
 */
export function wholeSubscriptionMatches(project: Project, policy: Policy): WholeSubscriptionMatch[] {
  const { members } = policy;
  const tail = members.at(-1);
  if (tail?.kind !== 'node' || tail.node.kind !== 'sub' || members.some(m => m.kind === 'filter')) return [];
  const { subscriptionId } = tail.node;
  const sub = project.subscriptions.find(s => s.id === subscriptionId);
  if (sub?.kind !== 'airport' || sub.shadowrocketMode !== 'policy-path' ||
      sub.cache?.error || !lastSuccessAt(sub.cache)) return [];
  const nodes = usableNodes(sub.cache?.nodes);
  const startIndex = members.length - nodes.length;
  if (startIndex < 0 || !nodes.length) return [];
  const seen = new Set<string>();
  for (const [i, member] of members.entries()) {
    if (i < startIndex) {
      if (member.kind === 'node' && member.node.kind === 'sub' && member.node.subscriptionId === subscriptionId) return [];
      continue;
    }
    const node = nodes[i - startIndex];
    if (member.kind !== 'node' || member.node.kind !== 'sub' ||
        member.node.subscriptionId !== subscriptionId || member.node.nodeName !== node.name) return [];
    const key = node.name.trim().toUpperCase();
    if (seen.has(key)) return [];
    seen.add(key);
  }
  return [{ subscriptionId, nodeCount: nodes.length, startIndex }];
}

export function wholeSubscriptionMembers(policy: Policy, match: WholeSubscriptionMatch): PolicyMember[] {
  return [...policy.members.slice(0, match.startIndex), {
    kind: 'filter',
    filter: { subscriptionIds: [match.subscriptionId], keywordGroups: [], excludeKeywords: [] },
  }];
}

export function convertWholeSubscription(project: Project, policyId: string, subscriptionId: string): Project {
  const policy = project.policies.find(p => p.id === policyId);
  if (!policy) return project;
  const match = wholeSubscriptionMatches(project, policy).find(m => m.subscriptionId === subscriptionId);
  return match ? updatePolicy(project, policyId, { members: wholeSubscriptionMembers(policy, match) }) : project;
}
