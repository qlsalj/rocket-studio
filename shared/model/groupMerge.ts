// Airport templates often ship a select group per app (Apple, Google, Netflix …) that all list the
// same nodes. Merging them into one group makes the config and the canvas much smaller, at a cost:
// those apps then switch nodes together. So it is only ever offered, never done on its own.

import { findPolicyStacks } from '../analysis/policyStacks';
import { hasInvalidNameChars } from '../compile/names';
import type { ExitRef, Policy, PolicyMember, Project } from './types';
import { validateProject } from './validate';

/** Groups named in a rule kept as written (raw): that text is exported as is, so they can't be merged */
function namedInRawRules(project: Project): Set<string> {
  const names = new Set<string>();
  const policyNames = new Set(project.policies.map((p) => p.name));
  for (const r of project.routes) {
    for (const m of r.matches) {
      if (m.kind !== 'raw') continue;
      for (const token of m.line.replace(/^\s*-\s*/, '').split(',')) {
        const t = token.trim();
        if (policyNames.has(t)) names.add(t);
      }
    }
  }
  return names;
}

export interface IdenticalGroups {
  policyIds: string[];
  names: string[];
}

/** Two or more select groups with exactly the same members (order aside), not 前置 / auto groups. */
export function findIdenticalGroups(project: Project): IdenticalGroups[] {
  const inRaw = namedInRawRules(project);
  const candidates = project.policies.filter(
    (p) => p.type === 'select' && p.role !== 'front' && !p.autoForRouteId && !inRaw.has(p.name),
  );
  return findPolicyStacks(candidates).map((s) => ({
    policyIds: s.policyIds,
    names: s.policyIds.map((id) => project.policies.find((p) => p.id === id)!.name),
  }));
}

export class MergeGroupsError extends Error {}

/**
 * Merge `policyIds` into one group: the first stays (renamed to `name`), the rest are removed and
 * every route, Final, group member and chain 前置 that pointed at them points at the one left.
 */
export function mergeGroups(project: Project, policyIds: string[], name: string): Project {
  const ids = policyIds.filter((id) => project.policies.some((p) => p.id === id));
  if (ids.length < 2) throw new MergeGroupsError('至少要两个策略组才能合并');
  const trimmed = name.trim();
  if (!trimmed) throw new MergeGroupsError('合并后的组要有名字');
  if (hasInvalidNameChars(trimmed)) throw new MergeGroupsError('名字不能包含 , = [ ] 换行或控制字符');
  const [keepId, ...dropIds] = ids;
  const drop = new Set(dropIds);
  const inRaw = namedInRawRules(project);
  const blocked = ids.map((id) => project.policies.find((p) => p.id === id)!.name).filter((n) => inRaw.has(n));
  if (blocked.length) {
    throw new MergeGroupsError(`有原样保留的规则直接写着「${blocked[0]}」，合并后导出会找不到这个组，所以不能合并`);
  }
  const taken = [
    ...project.policies.filter((p) => !ids.includes(p.id)).map((p) => p.name),
    ...project.chains.map((c) => c.name),
    'DIRECT',
    'REJECT',
    'PROXY',
  ].some((n) => n.toLowerCase() === trimmed.toLowerCase());
  if (taken) throw new MergeGroupsError(`已经有叫「${trimmed}」的策略组、链路或内置出口`);

  const retarget = (ref: ExitRef): ExitRef =>
    ref.kind === 'policy' && drop.has(ref.policyId) ? { kind: 'policy', policyId: keepId } : ref;
  const remember = (p: Policy): Policy => {
    const seen = new Set<string>();
    const members: PolicyMember[] = [];
    for (const m of p.members) {
      const next: PolicyMember = m.kind === 'policy' && drop.has(m.policyId) ? { kind: 'policy', policyId: keepId } : m;
      if (next.kind === 'policy' && next.policyId === p.id) continue; // a group never lists itself
      const key = JSON.stringify(next);
      if (seen.has(key)) continue;
      seen.add(key);
      members.push(next);
    }
    return { ...p, members, ...(p.id === keepId ? { name: trimmed } : {}) };
  };

  const next: Project = {
    ...project,
    policies: project.policies.filter((p) => !drop.has(p.id)).map(remember),
    chains: project.chains.map((c) => ({ ...c, via: retarget(c.via) })),
    routes: project.routes.map((r) => ({ ...r, target: retarget(r.target) })),
    final: retarget(project.final),
    updatedAt: new Date().toISOString(),
  };
  // The new name must not clash with a subscription or node either (exported references would be ambiguous)
  const clash = (x: Project) =>
    validateProject(x).filter(
      (i) => (i.code === 'NAME_DUPLICATE' || i.code === 'NAME_COLLIDES_NODE') && i.ref.kind === 'policy' && i.ref.id === keepId,
    );
  const found = clash(next);
  if (found.length > clash(project).length) throw new MergeGroupsError(found[0].message);
  return next;
}
