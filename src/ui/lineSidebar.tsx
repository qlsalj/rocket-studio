import { formatAppDate } from '@/lib/display';
import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Cloud, Loader2, Plus, Server, SlidersHorizontal } from 'lucide-react';
import { sameExitRef } from '@shared/analysis';
import { subscriptionNotice } from '@shared/subscription/userinfo';
import { usableNodeCount } from '@shared/subscription/cache';
import { matchNodesByFilter } from '@shared/compile/filters';
import type { ExitRef, NodeRef, Policy, Project, Subscription } from '@shared/model/types';
import type { LeftSidebarProps } from './LeftSidebar';
import { defaultGroups, getDefaultLine, lineInfo, lineLabel } from './lineModel';
import { useCredentialStorage } from '@/lib/projectStore';
import './lineSidebar.css';

type Props = Pick<LeftSidebarProps, 'project' | 'selected' | 'refreshingSubIds' | 'onSelect' |
  'onCreateChainFromNode' | 'onCreateLine' | 'onChangeDefault'> & {
  onAddSubscription: () => void;
  onLibrary: () => void;
};

interface SidebarLine {
  ref: ExitRef;
  title: string;
  detail: string;
  current: boolean;
}

function isLanding(p: Project, node: NodeRef) {
  return node.kind === 'sub' && p.subscriptions.some(s => s.id === node.subscriptionId && s.kind === 'landing');
}

function policySummary(p: Project, group: Policy) {
  const info = lineInfo(p, { kind: 'policy', policyId: group.id });
  if (group.type === 'select') return info.type + ' · ' + (info.steps[0] ?? '未设置');
  let nodes = 0;
  let lines = 0;
  for (const m of group.members) {
    if (m.kind === 'filter') {
      const cache = p.subscriptions.filter(s => m.filter.subscriptionIds.includes(s.id)).flatMap(s => s.cache?.nodes ?? []);
      nodes += matchNodesByFilter(cache, m.filter).length;
    } else if (m.kind === 'node' && !isLanding(p, m.node)) nodes++;
    else lines++;
  }
  const counts = [lines && lines + ' 条线路', nodes && nodes + ' 个节点'].filter(Boolean);
  return info.type + ' · ' + (counts.join(' + ') || '暂无成员');
}

export function sidebarLines(p: Project) {
  const current = getDefaultLine(p);
  const followers = defaultGroups(p);
  const frontIds = new Set(p.chains.flatMap(c => c.via.kind === 'policy' ? [c.via.policyId] : []));
  const childIds = new Set(p.policies.flatMap(g => g.members.flatMap(m => m.kind === 'policy' ? [m.policyId] : [])));
  const routed = new Set(p.routes.flatMap(r => r.target.kind === 'policy' ? [r.target.policyId] : []));
  const primary: SidebarLine[] = [];
  const rest: SidebarLine[] = [];
  const add = (ref: ExitRef, title: string, detail: string, visible: boolean) => {
    const entry = { ref, title, detail, current: sameExitRef(ref, current) };
    if (entry.current) primary.unshift(entry);
    else (visible ? primary : rest).push(entry);
  };
  const chainNames = new Map<string, string>();
  const landing = new Map<string, { node: NodeRef; name: string }>();
  const keepNode = (node: NodeRef, name: string) => {
    const key = node.kind === 'sub' ? JSON.stringify([node.subscriptionId, node.nodeName]) : node.manualNodeId;
    if (!landing.has(key)) landing.set(key, { node, name });
  };
  for (const g of p.policies) {
    const first = g.members[0];
    const ref: ExitRef = { kind: 'policy', policyId: g.id };
    const visible = !followers.has(g.id) && g.role !== 'front' && !frontIds.has(g.id) &&
      (!childIds.has(g.id) || routed.has(g.id)) &&
      (g.type !== 'select' || first?.kind !== 'builtin');
    add(ref, g.name, policySummary(p, g), visible);
    if (!visible && !sameExitRef(ref, current)) continue;
    const { steps } = lineInfo(p, ref);
    g.members.forEach((member, i) => {
      if (!steps[i]) return;
      if (member.kind === 'chain' && (!chainNames.has(member.chainId) || sameExitRef(ref, current))) {
        chainNames.set(member.chainId, steps[i]);
      }
      if (member.kind === 'node' && isLanding(p, member.node)) keepNode(member.node, steps[i]);
    });
  }
  for (const c of p.chains) {
    const ref: ExitRef = { kind: 'chain', chainId: c.id };
    const via = lineLabel(p, c.via);
    add(ref, chainNames.get(c.id) ?? lineLabel(p, ref), c.via.kind === 'builtin' ? via : '经 ' + via, true);
  }
  for (const r of p.routes) {
    if (r.target.kind === 'node' && isLanding(p, r.target.node)) keepNode(r.target.node, lineLabel(p, r.target));
  }
  if (current.kind === 'node') keepNode(current.node, lineLabel(p, current));
  for (const { node, name } of landing.values()) add({ kind: 'node', node }, name, '直连', true);
  if (current.kind === 'builtin') add(current, lineLabel(p, current), current.name, true);
  return { primary, rest };
}

export function subscriptionSummary(s: Subscription, notice = subscriptionNotice(s.cache?.nodes)) {
  const count = s.cache ? usableNodeCount(s.cache.nodes) + ' 个节点' : '未下载';
  if (s.kind === 'landing') return count + ' · 落地';
  const expiry = s.cache?.userInfo?.expire;
  if (!expiry || expiry <= 0 || notice.includes('到期')) return count;
  const d = new Date(expiry > 1e12 ? expiry : expiry * 1000);
  if (!Number.isFinite(d.getTime())) return count;
  const date = formatAppDate(d);
  return count + ' · ' + date + (d.getTime() <= Date.now() ? '已过期' : '到期');
}

export function LineSidebar({ project, selected, refreshingSubIds, onSelect, onCreateLine, onChangeDefault,
  onCreateChainFromNode, onAddSubscription, onLibrary }: Props) {
  const { primary, rest } = useMemo(() => sidebarLines(project), [project]);
  const [all, setAll] = useState(false);
  const { unread } = useCredentialStorage();
  function inspect(ref: ExitRef) {
    if (ref.kind === 'policy') onSelect({ kind: 'policy', id: ref.policyId });
    else if (ref.kind === 'chain') onSelect({ kind: 'chain', id: ref.chainId });
    else if (ref.kind === 'builtin') onSelect(ref);
    else if (ref.node.kind === 'sub') {
      const { subscriptionId, nodeName } = ref.node;
      const sub = project.subscriptions.find(s => s.id === subscriptionId);
      if (sub?.kind === 'landing') onCreateChainFromNode(sub.id, nodeName);
      else if (sub) onSelect({ kind: 'subscription', id: sub.id });
    } else onChangeDefault();
  }
  function row({ title, detail, current, ref }: SidebarLine) {
    const active = (selected?.kind === 'policy' && ref.kind === 'policy' && selected.id === ref.policyId) ||
      (selected?.kind === 'chain' && ref.kind === 'chain' && selected.id === ref.chainId) ||
      (selected?.kind === 'builtin' && ref.kind === 'builtin' && selected.name === ref.name);
    return <div key={JSON.stringify(ref)} className="ls-row" data-active={active}>
      <button className="ls-item" aria-pressed={active} onClick={() => inspect(ref)} title={title + ' · ' + detail}>
        <span className="ls-dot" data-kind={ref.kind} />
        <span className="ls-copy"><strong>{title}</strong><small>{detail}</small></span>
      </button>
      {current && <button className="ls-default" aria-label="更改默认线路" onClick={onChangeDefault}>默认</button>}
    </div>;
  }
  return <aside className="line-sidebar" aria-label="线路和订阅">
    <section>
      <header><h2>线路</h2>
        <button onClick={onCreateLine} aria-label="添加线路" title="添加线路"><Plus size={16} /></button>
      </header>
      {primary.map(row)}
      {rest.length > 0 && <>
        <button className="ls-all" aria-expanded={all} onClick={() => setAll(v => !v)}>
          {all ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {all ? '收起' : '全部线路'} <span>{primary.length + rest.length}</span>
        </button>
        {all && rest.map(row)}
      </>}
    </section>
    <section>
      <header><h2>订阅</h2>
        <button onClick={onLibrary} aria-label="订阅管理和规则集库" title="订阅管理和规则集库"><SlidersHorizontal size={14} /></button>
        <button onClick={onAddSubscription} aria-label="添加订阅" title="添加订阅"><Plus size={16} /></button>
      </header>
      {!project.subscriptions.length && <button className="ls-empty" onClick={onAddSubscription}>添加第一个订阅</button>}
      {project.subscriptions.map(s => {
        const active = selected?.kind === 'subscription' && selected.id === s.id;
        const Icon = s.kind === 'landing' ? Server : Cloud;
        const notice = subscriptionNotice(s.cache?.nodes);
        const summary = (unread(s.urlSecretRef) ? '链接未读取 · ' : '') + subscriptionSummary(s, notice);
        return <div key={s.id} className="ls-row" data-active={active}>
          <button className="ls-item" aria-pressed={active} onClick={() => onSelect({ kind: 'subscription', id: s.id })}
            title={[s.name, summary, notice].filter(Boolean).join(' · ')}>
            {refreshingSubIds.has(s.id) ? <Loader2 className="animate-spin" size={15} /> : <Icon size={15} />}
            <span className="ls-copy"><strong>{s.name}</strong><small>{summary}</small>{notice && <small className="ls-notice">{notice}</small>}</span>
          </button>
        </div>;
      })}
    </section>
  </aside>;
}
