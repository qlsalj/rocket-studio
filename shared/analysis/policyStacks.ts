import type { Policy, PolicyMember } from '../model/types';

/**
 * Topology "精简" view: policy groups whose members are identical (same type, same
 * set of members, order ignored) are drawn as one stacked card. Hand-written
 * Shadowrocket configs often have 20+ select groups that each list every node; as
 * separate cards they turn the graph into a hairball of identical edges.
 */
export interface PolicyStack {
  /** Stable id: the first policy's id */
  id: string;
  policyIds: string[];
}

function memberKey(m: PolicyMember): string {
  switch (m.kind) {
    case 'filter':
      return `filter:${JSON.stringify(m.filter)}`;
    case 'node':
      return m.node.kind === 'sub'
        ? `node:sub:${m.node.subscriptionId}:${m.node.nodeName}`
        : `node:manual:${m.node.manualNodeId}`;
    case 'policy':
      return `policy:${m.policyId}`;
    case 'chain':
      return `chain:${m.chainId}`;
    case 'builtin':
      return `builtin:${m.name}`;
  }
}

export function policySignature(p: Policy): string {
  const keys = [...new Set(p.members.map(memberKey))].sort();
  return `${p.type}|${keys.join('\n')}`;
}

/** Groups of two or more policies with identical members, in the given order. */
export function findPolicyStacks(policies: Policy[], options?: { distinguishDefault?: boolean }): PolicyStack[] {
  const bySig = new Map<string, string[]>();
  for (const p of policies) {
    if (p.members.length === 0) continue;
    // Only the flow overview depends on a select group's first member. The
    // merge tool still compares the full set independently of ordering.
    const sig = options?.distinguishDefault && p.type === 'select'
      ? JSON.stringify([policySignature(p), memberKey(p.members[0])])
      : policySignature(p);
    const list = bySig.get(sig);
    if (list) list.push(p.id);
    else bySig.set(sig, [p.id]);
  }
  const stacks: PolicyStack[] = [];
  for (const ids of bySig.values()) {
    if (ids.length >= 2) stacks.push({ id: ids[0], policyIds: ids });
  }
  return stacks;
}
