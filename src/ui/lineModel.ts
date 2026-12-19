import { exceptionLabel } from '@shared/model/routeException';
import { sameExitRef } from '@shared/analysis';
import { resolveExitRefName } from '@shared/compile/names';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import { validateProject } from '@shared/model/validate';
import type { ExitRef, Policy, Project, Route, RouteMatch } from '@shared/model/types';

function policyFor(p: Project, ref: ExitRef) {
  return ref.kind === 'policy' ? p.policies.find(g => g.id === ref.policyId) : undefined;
}

function preferred(group?: Policy): ExitRef | undefined {
  const first = group?.members[0];
  return group?.type === 'select' && first?.kind !== 'filter' ? first : undefined;
}

// Imported profiles commonly use a dedicated "Final" selector as a wrapper
// around the line shared with their service selectors. A named selector is
// itself a line, even when its first member happens to be another group.
export function getDefaultLine(p: Project): ExitRef {
  const final = policyFor(p, p.final);
  return final?.name.trim().toUpperCase() === 'FINAL' ? preferred(final) ?? p.final : p.final;
}

// The change dialog edits a selector's preference, not its identity.
export function defaultLineChoice(p: Project): ExitRef {
  return preferred(policyFor(p, p.final)) ?? p.final;
}

export function defaultGroups(p: Project) {
  const line = getDefaultLine(p);
  return new Set(p.policies.filter(g => {
    if (g.type !== 'select') return false;
    if (p.final.kind === 'policy' && p.final.policyId === g.id) return true;
    const first = preferred(g);
    return first && sameExitRef(first, line);
  }).map(g => g.id));
}

export function defaultLineCount(p: Project) {
  const groups = defaultGroups(p);
  return 1 + p.routes.filter(r => r.target.kind === 'policy' && groups.has(r.target.policyId)).length;
}

export function applyDefaultLine(p: Project, next: ExitRef): Project {
  if (sameExitRef(defaultLineChoice(p), next)) return p;
  const groups = defaultGroups(p);
  const selector = p.final.kind === 'policy' && groups.has(p.final.policyId) ? p.final : undefined;
  // Followers of an explicit default group already point at it. Preserve
  // their references so switching preference keeps working on later edits.
  const ids = selector && sameExitRef(getDefaultLine(p), selector) ? new Set([selector.policyId]) : groups;
  const updated = {
    ...p,
    final: selector ?? next,
    policies: p.policies.map(g => !ids.has(g.id) ? g : {
      ...g, members: [next, ...g.members.slice(preferred(g) ? 1 : 0).filter(m => m.kind === 'filter' || !sameExitRef(m, next))],
    }),
    updatedAt: new Date().toISOString(),
  };
  // A candidate may refer back through a chain, a filter or another group.
  const risks = (project: Project) => validateProject(project)
    .filter(i => i.code === 'CHAIN_CYCLE' || i.code === 'REF_DANGLING');
  const previous = new Set(risks(p).map(issue => JSON.stringify(issue)));
  if (risks(updated).some(issue => !previous.has(JSON.stringify(issue)))) return p;
  return updated;
}

export function lineLabel(p: Project, ref: ExitRef): string {
  if (ref.kind === 'builtin') return { DIRECT: '直连', REJECT: '拦截', PROXY: '客户端当前节点' }[ref.name];
  const name = resolveExitRefName(p, ref) ?? '线路缺失';
  if (ref.kind === 'policy') return name;
  const clean = name.replace(/^\p{Regional_Indicator}{2}\s*/u, '');
  return ref.kind === 'chain' ? clean.replace(/\s+出口$/, '') : clean;
}

function shortMember(p: Project, ref: ExitRef, parent: string) {
  const label = lineLabel(p, ref);
  const prefix = parent + ' ';
  const text = label.toLowerCase().startsWith(prefix.toLowerCase()) ? label.slice(prefix.length) : label;
  return text.replace(/^\p{Script=Han}{2}三网入口$/u, '三网入口');
}

export function lineInfo(p: Project, ref: ExitRef) {
  const group = policyFor(p, ref);
  const type = group ? POLICY_TYPE_LABEL[group.type] :
    ref.kind === 'chain' ? '线路' : ref.kind === 'node' ? '单节点' : ref.kind === 'builtin' ? ref.name : '';
  const name = lineLabel(p, ref);
  const active = group?.type === 'select' ? group.members.slice(0, 1) : group?.members;
  const steps = active?.map(m => m.kind === 'filter' ? '筛选节点' : shortMember(p, m, name)) ?? [];
  return { name, type, steps };
}

export type LineCategory = '代理' | '直连' | '拦截';
function pathInfo(p: Project, start: ExitRef) {
  const path = [lineLabel(p, start)];
  const seen = new Set<string>();
  let ref = start;
  while (ref.kind === 'policy' && !seen.has(ref.policyId)) {
    seen.add(ref.policyId);
    const g = policyFor(p, ref);
    if (!g || (g.type !== 'select' && g.type !== 'fallback')) break;
    const next = g.members[0];
    if (!next || next.kind === 'filter') break;
    path.push(shortMember(p, next, g.name));
    ref = next;
  }
  const category: LineCategory = ref.kind === 'builtin' && ref.name === 'DIRECT' ? '直连'
    : ref.kind === 'builtin' && ref.name === 'REJECT' ? '拦截' : '代理';
  return { category, label: category === '代理' ? path.join(' → ') : category };
}

export function ruleLabel(p: Project, m: RouteMatch) {
  switch (m.kind) {
    case 'ruleset': return p.settings.ruleSets.find(s => s.id === m.ruleSetId)?.name ?? '缺失的规则集';
    case 'preset': return m.preset === 'lan' ? '局域网' : '中国大陆';
    case 'raw': return m.line;
    case 'rule': return m.value;
  }
}

function describe(p: Project, r: Route, followers: Set<string>) {
  const follows = r.target.kind === 'policy' && followers.has(r.target.policyId);
  const path = pathInfo(p, follows ? getDefaultLine(p) : r.target);
  return { follows, ...path, rules: r.matches.map(m => ruleLabel(p, m)) };
}

export function lineRows(p: Project, main: Project, draft: boolean) {
  const line = getDefaultLine(p);
  const previousLine = getDefaultLine(main);
  const defaultChanged = draft && (!sameExitRef(line, previousLine) ||
    !sameExitRef(defaultLineChoice(p), defaultLineChoice(main)));
  const followers = defaultGroups(p);
  const prior = defaultGroups(main);
  const before = new Map(main.routes.map(r => [r.id, r]));
  // Group exceptions for display only. The stored rule order controls matching.
  const parents = new Map(p.routes.filter(r => !r.exceptionOf).map(r => [r.id, r]));
  const children = new Map<string, Route[]>();
  for (const r of p.routes) {
    if (r.priorityBeforeId || !r.exceptionOf || !parents.has(r.exceptionOf)) continue;
    const siblings = children.get(r.exceptionOf) ?? [];
    siblings.push(r);
    children.set(r.exceptionOf, siblings);
  }
  const ordered = p.routes.flatMap(r => !r.priorityBeforeId && r.exceptionOf && parents.has(r.exceptionOf) ? [] : [...(children.get(r.id) ?? []), r]);
  const rows = ordered.map(r => {
    const after = describe(p, r, followers);
    const old = draft ? before.get(r.id) : undefined;
    const oldInfo = old && describe(main, old, prior);
    const lineChanged = old && oldInfo && (!sameExitRef(old.target, r.target) || oldInfo.label !== after.label ||
      oldInfo.follows !== after.follows || (after.follows && defaultChanged));
    const changed = draft && (!old || lineChanged || old.name !== r.name || old.enabled !== r.enabled ||
      old.note !== r.note || old.exceptionOf !== r.exceptionOf || old.priorityBeforeId !== r.priorityBeforeId ||
      JSON.stringify(old.matches) !== JSON.stringify(r.matches) ||
      JSON.stringify(oldInfo?.rules) !== JSON.stringify(after.rules));
    return {
      ...after, route: r, changed, added: draft && !old,
      exception: r.exceptionOf ? exceptionLabel(r, parents.get(r.exceptionOf)) : undefined,
      previous: lineChanged ? (oldInfo?.follows && !after.follows ? '默认线路' : oldInfo?.label) : undefined,
      showDefault: after.follows && !oldInfo?.follows,
      merge: !!(after.follows && r.enabled && !r.exceptionOf && !children.has(r.id) && !changed),
    };
  });
  const final = pathInfo(p, line);
  const oldFinal = pathInfo(main, previousLine);
  const changed = draft && (defaultChanged || final.label !== oldFinal.label);
  return { rows, final: { ...final, changed, previous: changed ? oldFinal.label : undefined } };
}
