import type { ExitRef, NodeRef, Project } from '../model/types';
import { escapeRegex } from './filters';

/** Exact regex matching a single node name (Section 5.3 & 7.4) */
export function escapeExactNodeFilter(name: string): string {
  return `^${escapeRegex(name)}$`;
}

/** Resolve a NodeRef to its node name, or null if the referenced subscription / manual node does not exist. */
export function resolveNodeRefName(project: Project, ref: NodeRef): string | null {
  if (ref.kind === 'sub') {
    const sub = project.subscriptions.find((s) => s.id === ref.subscriptionId);
    if (!sub) return null;
    return ref.nodeName;
  }
  const manual = project.manualNodes.find((m) => m.id === ref.manualNodeId);
  return manual ? manual.name : null;
}

/** Resolve an ExitRef to its exported exit name, or null if dangling. */
export function resolveExitRefName(project: Project, ref: ExitRef): string | null {
  switch (ref.kind) {
    case 'builtin':
      return ref.name;
    case 'policy': {
      const policy = project.policies.find((p) => p.id === ref.policyId);
      return policy ? policy.name : null;
    }
    case 'chain': {
      const chain = project.chains.find((c) => c.id === ref.chainId);
      return chain ? chain.name : null;
    }
    case 'node':
      return resolveNodeRefName(project, ref.node);
  }
}

export function chainLandingProviderName(chainName: string): string {
  return `${chainName} · 落地`;
}

export function chainViaWrapperGroupName(chainName: string): string {
  return `${chainName} · 前置`;
}

export function policySubgroupName(policyName: string, suffix: string | number): string {
  return `${policyName} · ${suffix}`;
}

/** Check Section 10 NAME_INVALID_CHARS: comma, equals, brackets, line breaks, control chars */
export function hasInvalidNameChars(name: string): boolean {
  return /[,=[\]\r\n\u2028\u2029\u0000-\u001f\u007f]/.test(name);
}
