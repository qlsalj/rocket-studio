import { sameExitRef } from '../analysis';
import { resolveExitRefName, resolveNodeRefName } from '../compile/names';
import { addPolicy, updatePolicy } from './ops';
import { validateProject } from './validate';
import type { ExitRef, Project } from './types';

export type Usage = {
  key: string;
  kind: 'route' | 'first' | 'other' | 'via' | 'final';
  label: string;
  special?: boolean;
};

export function references(p: Project, source: ExitRef): Usage[] {
  const rows: Usage[] = [];
  for (const r of p.routes) {
    if (sameExitRef(r.target, source)) rows.push({
      key: 'route:' + r.id, kind: 'route', label: r.name + (r.exceptionOf ? ' · 例外' : '') + (!r.enabled ? ' · 停用' : ''),
      special: !!r.exceptionOf || !r.enabled,
    });
  }
  for (const g of p.policies) {
    const i = g.members.findIndex(m => m.kind !== 'filter' && sameExitRef(m, source));
    if (i >= 0) rows.push({
      key: 'policy:' + g.id, kind: i === 0 && g.type === 'select' ? 'first' : 'other',
      label: g.name, special: g.type !== 'select' || g.defaultProxy,
    });
  }
  for (const c of p.chains) {
    if (sameExitRef(c.via, source)) rows.push({ key: 'via:' + c.id, kind: 'via', label: c.name, special: true });
  }
  if (sameExitRef(p.final, source)) rows.push({ key: 'final', kind: 'final', label: 'FINAL' });
  return rows;
}

function checked(p: Project, next: Project) {
  const errors = (project: Project) => validateProject(project).filter(i =>
    i.severity === 'error' || i.code === 'CHAIN_CYCLE' || i.code === 'REF_DANGLING');
  const previous = new Set(errors(p).map(i => JSON.stringify(i)));
  const added = errors(next).find(i => !previous.has(JSON.stringify(i)));
  if (added) throw new Error(added.code === 'CHAIN_CYCLE' ? '此出口会让流量绕回原处，形成循环。请更换出口或取消勾选相关项。' : added.message);
  return next;
}

export function replaceReferences(p: Project, source: ExitRef, dest: ExitRef, keys: string[]): Project {
  if (sameExitRef(source, dest)) throw new Error('请选择不同的出口。');
  const available = new Set(references(p, source).map(r => r.key));
  const chosen = new Set(keys);
  if (!chosen.size || keys.some(k => !available.has(k))) throw new Error('请重新勾选要更换出口的位置。');
  if (dest.kind === 'builtin' && dest.name === 'REJECT' && keys.some(k => k.startsWith('via:'))) {
    throw new Error('链路前置不能使用 REJECT。');
  }
  return checked(p, {
    ...p, updatedAt: new Date().toISOString(),
    routes: p.routes.map(r => chosen.has('route:' + r.id) ? { ...r, target: dest } : r),
    final: chosen.has('final') ? dest : p.final,
    chains: p.chains.map(c => chosen.has('via:' + c.id) ? { ...c, via: dest } : c),
    policies: p.policies.map(g => {
      if (!chosen.has('policy:' + g.id)) return g;
      let seen = false;
      const members = g.members.map(m => m.kind !== 'filter' && sameExitRef(m, source) ? dest : m)
        .filter(m => {
          if (m.kind === 'filter' || !sameExitRef(m, dest)) return true;
          if (seen) return false;
          seen = true;
          return true;
        });
      return { ...g, members };
    }),
  });
}

// A real select group keeps both native exports functional without redefining PROXY.
export function setDefaultProxy(p: Project, dest: ExitRef, from?: ExitRef, keys: string[] = []) {
  const group = p.policies.find(g => g.defaultProxy);
  if (group && (group.type !== 'select' || group.members.length !== 1)) {
    throw new Error('默认代理已手动编辑，请在属性中调整为只有一个成员的手动选择组。');
  }
  const next = group ? updatePolicy(p, group.id, { members: [dest] })
    : addPolicy(p, { name: '默认代理', type: 'select', defaultProxy: true, members: [dest] });
  const policyId = next.policies.find(g => g.defaultProxy)!.id;
  if (keys.includes('policy:' + policyId)) throw new Error('默认代理不能引用自身。');
  return checked(p, from && keys.length ? replaceReferences(next, from, { kind: 'policy', policyId }, keys) : next);
}

export type Step = { label: string; ref?: ExitRef; note?: string; dynamic?: boolean };

export function primaryPath(p: Project, start: ExitRef): Step[] {
  const path: Step[] = [];
  let ref = start;
  const seen = new Set<string>();
  const landings: Step[] = [];
  while (true) {
    const label = resolveExitRefName(p, ref) ?? '出口缺失';
    const key = JSON.stringify(ref);
    if (seen.has(key)) { path.push({ label: '循环引用', dynamic: true }); break; }
    seen.add(key);
    const step: Step = { ref, label };
    path.push(step);
    if (ref.kind === 'chain') {
      const id = ref.chainId;
      const chain = p.chains.find(c => c.id === id);
      if (!chain) break;
      step.note = '链路';
      landings.unshift({ label: resolveNodeRefName(p, chain.landing) ?? '落地缺失', note: '落地', ref: { kind: 'node', node: chain.landing } });
      ref = chain.via;
    } else if (ref.kind === 'policy') {
      const id = ref.policyId;
      const g = p.policies.find(g => g.id === id);
      if (!g) break;
      const first = g.members[0];
      if (!first) { step.note = '空组'; step.dynamic = true; break; }
      if (g.type === 'url-test' || g.type === 'load-balance' || g.type === 'random') {
        step.note = g.type === 'url-test' ? '自动测速' : g.type === 'random' ? '随机' : '负载均衡';
        step.dynamic = true;
        break;
      }
      if (g.type === 'fallback') { step.note = '故障转移'; step.dynamic = true; }
      if (first.kind === 'filter') { step.note = '动态筛选'; step.dynamic = true; break; }
      ref = first;
    } else {
      if (ref.kind === 'builtin' && ref.name === 'PROXY') { step.note = '客户端当前节点'; step.dynamic = true; }
      break;
    }
  }
  return path.concat(landings);
}
