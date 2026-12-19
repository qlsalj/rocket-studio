import { generateUuid } from '@shared/model/defaults';
import { addPolicy, updateChain, updatePolicy } from '@shared/model/ops';
import { LANDING_FRONT_REGIONS } from '@shared/model/landingSetup';
import { references } from '@shared/model/routing';
import type { Chain, NodeFilter, Project } from '@shared/model/types';
import { matchingNodes, updateMemberFilter } from './memberOps';

/** Only use the short form when a round trip preserves the user's keywords. */
export function selectedRegions(filter: NodeFilter): string[] | null {
  if (filter.includeRegex?.trim() || filter.excludeRegex?.trim()) return null;
  const groups = filter.keywordGroups.filter((g) => g.length);
  if (groups.length > 1) return null;
  const words = groups[0] ?? [];
  const regions = LANDING_FRONT_REGIONS.filter((region) => region.keywords.every((kw) => words.includes(kw)));
  if (words.some((word) => !regions.some((r) => r.keywords.includes(word)))) return null;
  return regions.map((r) => r.code);
}

// Exclusions in the project are substrings, so "HK 1" could also hide "HK 10".
// Check the full source, including nodes outside the currently selected regions.
export function toggleFrontNode(project: Project, filter: NodeFilter, name: string, include: boolean) {
  const next = { ...filter, excludeKeywords: include
    ? filter.excludeKeywords.filter((word) => word !== name)
    : [...filter.excludeKeywords, name],
  };
  const before = new Set(matchingNodes(project, { ...filter, keywordGroups: [] }));
  const after = new Set(matchingNodes(project, { ...next, keywordGroups: [] }));
  const changed = [...new Set([...before, ...after])].filter((node) => before.has(node) !== after.has(node));
  return changed.length === 1 && changed[0].name === name ? next : null;
}

// A group with multiple filters needs the full policy editor to choose a member.
export function chainFront(project: Project, chain: Chain) {
  const via = chain.via;
  if (via.kind !== 'policy') return null;
  const policy = project.policies.find((p) => p.id === via.policyId);
  if (!policy) return null;
  const index = policy.members.findIndex((m) => m.kind === 'filter');
  const member = policy.members[index];
  if (member?.kind !== 'filter' || policy.members.slice(index + 1).some((m) => m.kind === 'filter')) return null;
  return { chain, policy, index, filter: member.filter };
}

type Front = NonNullable<ReturnType<typeof chainFront>>;

export function isSharedFront(project: Project, main: Project, { chain, policy }: Front) {
  const usedElsewhere = (p: Project) =>
    references(p, chain.via).some((ref) => ref.key !== 'via:' + chain.id);
  // The draft projection may omit consumers that will still exist after Apply.
  return !!(policy.defaultProxy || policy.autoForRouteId || usedElsewhere(project)
    || (main !== project && usedElsewhere(main)));
}

export function saveChainFront(project: Project, main: Project, original: Front, filter: NodeFilter): Project {
  const chain = project.chains.find((c) => c.id === original.chain.id);
  const front = chain && chainFront(project, chain);
  if (!front || front.policy.id !== original.policy.id ||
      JSON.stringify(front.filter) !== JSON.stringify(original.filter) ||
      !filter.subscriptionIds.length || JSON.stringify(filter) === JSON.stringify(front.filter)) return project;

  const { policy, index } = front;
  const members = updateMemberFilter(policy.members, index, filter);
  if (!isSharedFront(project, main, front)) return updatePolicy(project, policy.id, { members });

  // Only rebind this chain. The copy must not inherit default/auto-route ownership.
  const id = generateUuid();
  const next = addPolicy(project, {
    id, name: front.chain.name.replace(/\s*出口$/, '') + ' 前置', role: 'front',
    type: policy.type, members, healthCheck: policy.healthCheck,
    loadBalanceStrategy: policy.loadBalanceStrategy,
  });
  return updateChain(next, front.chain.id, { via: { kind: 'policy', policyId: id } });
}
