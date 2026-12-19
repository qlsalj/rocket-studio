import type { Project } from '@shared/model/types';
import { projectForBoard } from '@shared/model/layerDraft';
import { validateProject } from '@shared/model/validate';
import type { AgentEdit } from './agentActivity';

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
type Row = Record<string, unknown> & { id: string; name?: string };
const record = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v);
const labels: Record<string, string> = {
  name: '名称', members: '线路成员', target: '目标线路', final: '默认线路', matches: '规则',
  type: '选择方式', landing: '落地节点', via: '前置', enabled: '启用状态', note: '说明',
  healthCheck: '连接检测', cache: '订阅节点', acceptedShadows: '遮挡标记', cards: '卡片',
  draft: '草稿', boards: '图层', policies: '线路', routes: '分流', subscriptions: '订阅', chains: '链路',
  proxyTakeoverExit: '默认线路', ruleSets: '规则集', settings: '项目设置', layout: '画布布局',
};
const collections = new Set(['policies', 'chains', 'routes', 'subscriptions', 'ruleSets', 'boards']);

// Apply only the inverse of the agent's edits. Unrelated user edits, even edits between two
// calls of an explicit group, are absent from these deltas and survive a grouped undo.
export function planGroupUndo(project: Project, steps: AgentEdit[]) {
  const warnings = new Set<string>();
  function restore(was: unknown, wanted: unknown, now: unknown, key: string, owner: string): unknown {
    if (same(was, wanted) || same(now, wanted)) return now;
    if (same(was, now)) return wanted;
    if (collections.has(key) && [was, wanted, now].every(v => v == null || Array.isArray(v))) {
      const from = (was ?? []) as Row[], to = (wanted ?? []) as Row[], live = (now ?? []) as Row[];
      const seen = new Map(from.map(r => [r.id, r]));
      const dest = new Map(to.map(r => [r.id, r]));
      const out = new Map(live.map(r => [r.id, r]));
      for (const id of new Set([...seen.keys(), ...dest.keys()])) {
        const a = seen.get(id), b = dest.get(id), c = out.get(id);
        if (same(a, b) || same(b, c)) continue;
        const rowName = labels[key] + '「' + (c?.name || a?.name || b?.name || '未命名') + '」';
        if (!same(a, c) && key !== 'boards') {
          const changed = a && c ? Object.keys({ ...a, ...c }).filter(k => !same(a[k], c[k]))
            .map(k => k === 'name' ? '名称改为「' + c.name + '」' : labels[k] || '设置') : [];
          warnings.add(rowName + ' · ' + (!c ? '已删除' : !a ? '已重新创建' : changed.join('、') + '已修改'));
        }
        if (!b) {
          if (key === 'boards' && c && !same(a, c)) warnings.add(rowName + ' · 草稿已修改');
          out.delete(id);
        } else if (a && c && key === 'boards') {
          out.set(id, restore(a, b, c, 'board', rowName) as Row);
        } else out.set(id, b);
      }
      // Only restore order when the tool reordered pre-existing rows. Keep new, unrelated
      // rows in place and reinsert deleted rows next to the nearest surviving neighbour.
      const left = from.filter(r => dest.has(r.id)).map(r => r.id);
      const right = to.filter(r => seen.has(r.id)).map(r => r.id);
      const order = live.filter(r => out.has(r.id)).map(r => r.id);
      if (!same(left, right)) {
        const current = order.filter(id => seen.has(id) && dest.has(id));
        const expected = left.filter(id => out.has(id));
        if (!same(expected, current) && !same(right, current)) warnings.add(labels[key] + '顺序已修改');
        const reorder = right.filter(id => out.has(id) && order.includes(id));
        let index = 0;
        order.forEach((id, i) => { if (seen.has(id) && dest.has(id)) order[i] = reorder[index++]; });
      }
      to.forEach(({ id }, i) => {
        if (!out.has(id) || order.includes(id)) return;
        const prev = i ? order.indexOf(to[i - 1].id) : -1;
        const next = to.slice(i + 1).find(r => order.includes(r.id));
        order.splice(prev >= 0 ? prev + 1 : next ? order.indexOf(next.id) : order.length, 0, id);
      });
      return order.map(id => out.get(id)!);
    }
    if (['root', 'board', 'layout', 'overview', 'draft', 'settings'].includes(key) &&
        [was, wanted, now].every(v => v == null || record(v)) && record(now)) {
      const a = record(was) ? was : {}, b = record(wanted) ? wanted : {};
      const copy = { ...now };
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (k === 'updatedAt') continue;
        const v = restore(a[k], b[k], now[k], k, owner);
        if (v === undefined) delete copy[k];
        else copy[k] = v;
      }
      return copy;
    }
    warnings.add(owner + ' · ' + (labels[key] || '设置') + '已修改');
    return wanted;
  }
  let next = project;
  for (const change of [...steps].reverse()) {
    next = restore(change.after, change.before, next, 'root', '项目') as Project;
  }
  next = { ...next, updatedAt: project.updatedAt };
  const errors = (p: Project) => new Set([p, ...(p.layout?.overview?.boards ?? [])
    .filter(b => b.mode === 'sandbox').map(b => projectForBoard(p, b.id))]
    .flatMap(view => validateProject(view).filter(i => i.severity === 'error')
      .map(i => JSON.stringify([i.code, i.ref]))));
  const previous = errors(project);
  const broken = [...errors(next)].some(err => !previous.has(err));
  return { next, warnings: [...warnings], broken, changed: !same(next, project) };
}
