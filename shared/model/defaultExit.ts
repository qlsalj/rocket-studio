import type { ExitRef, Project } from './types';

export function sameExitRef(a: ExitRef, b: ExitRef): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'builtin':
      return a.name === (b as Extract<ExitRef, { kind: 'builtin' }>).name;
    case 'policy':
      return a.policyId === (b as Extract<ExitRef, { kind: 'policy' }>).policyId;
    case 'chain':
      return a.chainId === (b as Extract<ExitRef, { kind: 'chain' }>).chainId;
    case 'node': {
      const bNode = (b as Extract<ExitRef, { kind: 'node' }>).node;
      if (a.node.kind !== bNode.kind) return false;
      if (a.node.kind === 'sub' && bNode.kind === 'sub') {
        return a.node.subscriptionId === bNode.subscriptionId && a.node.nodeName === bNode.nodeName;
      }
      if (a.node.kind === 'manual' && bNode.kind === 'manual') {
        return a.node.manualNodeId === bNode.manualNodeId;
      }
      return false;
    }
  }
}

// Follow only deterministic configured preferences. Live health, random choices
// and filter results are unknown here. Keep those pools distinct by identity.
export function defaultExitResolver(project: Project) {
  const policies = new Map(project.policies.map(p => [p.id, p]));
  const resolved = new Map<string, ExitRef>();
  return (start: ExitRef): ExitRef => {
    let ref = start;
    const seen = new Set<string>();
    while (ref.kind === 'policy') {
      const id = ref.policyId;
      if (seen.has(id)) return start;
      const cached = resolved.get(id);
      if (cached) { ref = cached; break; }
      const policy = policies.get(id);
      if (!policy || (policy.type !== 'select' && policy.type !== 'fallback')) break;
      const first = policy.members[0];
      if (!first || first.kind === 'filter') break;
      seen.add(id);
      ref = first;
    }
    for (const id of seen) resolved.set(id, ref);
    return ref;
  };
}
