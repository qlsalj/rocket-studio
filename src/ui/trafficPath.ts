import { matchNodesByFilter } from '@shared/compile/filters';
import { resolveExitRefName } from '@shared/compile/names';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import { primaryPath } from '@shared/model/routing';
import type { ExitRef, Policy, Project } from '@shared/model/types';
import { isInfoNodeName } from '@shared/shadowrocket-spec';
import { lineLabel } from './lineModel';

export interface TrafficHop {
  ref: ExitRef;
  label: string;
  role: '入口' | '中转' | '落地' | '出口';
  choice?: string;
  flag?: string;
}

function selectionHint(project: Project, policy: Policy) {
  const candidates = policy.members.flatMap(member => {
    if (member.kind !== 'filter') return [lineLabel(project, member)];
    const pool = project.subscriptions.filter(s => member.filter.subscriptionIds.includes(s.id))
      .flatMap(s => s.cache?.nodes ?? []).filter(n => !isInfoNodeName(n.name));
    return matchNodesByFilter(pool, member.filter).map(n => n.name);
  });
  const mode = POLICY_TYPE_LABEL[policy.type];
  const first = candidates[0];
  if (!first) return mode + ' · 暂无可用节点';
  if (policy.type === 'fallback' || policy.type === 'select') return mode + ' · 首选 ' + first;
  // A desktop project has no client latency or availability readings.
  if (candidates.length === 1) return mode + ' · 唯一候选 ' + first;
  return mode + ' · 由客户端决定（候选 ' + first + ' 等 ' + candidates.length + ' 个）';
}

/** primaryPath follows references from the service to its entry. Display one hop per
 * actual line in traffic order, without duplicating the raw node behind each chain. */
export function trafficPath(project: Project, start: ExitRef): TrafficHop[] {
  const hops: TrafficHop[] = [];
  let preference: string | undefined;
  for (const step of primaryPath(project, start)) {
    if (step.note === '落地') continue;
    const ref = step.ref;
    if (!ref || !resolveExitRefName(project, ref)) return [];
    let choice = preference;
    if (ref.kind === 'policy') {
      const group = project.policies.find(g => g.id === ref.policyId)!;
      if (!group.members.length) return [];
      if ((group.type === 'select' || group.type === 'fallback') && group.members[0].kind !== 'filter') {
        if (group.type === 'fallback') preference = '故障转移 · 首选 ' + lineLabel(project, group.members[0]);
        continue;
      }
      choice = [choice, selectionHint(project, group)].filter(Boolean).join(' · ');
    }
    // A direct front adds no intermediate server.
    if (ref.kind === 'builtin' && ref.name === 'DIRECT' && hops.length) continue;
    const flag = ref.kind === 'chain' ? step.label.match(/^\p{Regional_Indicator}{2}/u)?.[0] : undefined;
    hops.push({ ref, label: ref.kind === 'node' ? step.label : lineLabel(project, ref), role: '中转', choice, flag });
    preference = undefined;
  }
  hops.reverse();
  if (hops.length) {
    hops[0].role = '入口';
    const last = hops[hops.length - 1];
    const ref = last.ref;
    const node = ref.kind === 'node' ? ref.node :
      ref.kind === 'chain' ? project.chains.find(c => c.id === ref.chainId)?.landing : undefined;
    // A chain can also terminate at an ordinary airport node.
    const landing = node?.kind === 'sub'
      ? project.subscriptions.some(s => s.id === node.subscriptionId && s.kind === 'landing')
      : node?.kind === 'manual' && ref.kind === 'chain';
    last.role = landing ? '落地' : '出口';
  }
  return hops;
}

export function pathVerdict(hops: TrafficHop[]) {
  const last = hops.at(-1);
  if (!last) return '无法确定线路';
  return last.ref.kind === 'builtin' && last.ref.name !== 'PROXY' ? last.label : '走 ' + last.label;
}
