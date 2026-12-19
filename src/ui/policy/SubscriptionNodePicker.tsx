import { displayNotice } from '../displayLabels';
import { useState } from 'react';
import { ChevronDown, ChevronRight, Filter } from 'lucide-react';
import type { PolicyMember, Project, Subscription } from '@shared/model/types';
import {
  applySubscriptionFilter,
  buildSubscriptionNodeItems,
  countMatchingNodes,
  isSubscriptionNode,
  subscriptionFilter,
  toggleSingleNodeMember,
  matchedLandingChains,
} from './memberOps';

interface Props {
  project: Project;
  sub: Subscription;
  members: PolicyMember[];
  query: string;
  onChange: (members: PolicyMember[]) => void;
  onAddedFilter: (members: PolicyMember[]) => void;
}

export function SubscriptionNodePicker({ project, sub, members, query, onChange, onAddedFilter }: Props) {
  const airport = sub.kind === 'airport';
  const [open, setOpen] = useState(false);
  const [byFilter, setByFilter] = useState(airport);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [confirm, setConfirm] = useState(false);
  const count = members.filter((m) => isSubscriptionNode(m, sub.id)).length;
  const filters = members.filter(
    (m) => m.kind === 'filter' && m.filter.subscriptionIds.includes(sub.id),
  ).length;
  const searchNodes = Boolean(query && !sub.name.toLowerCase().includes(query));
  const items = searchNodes || (open && !byFilter) ? buildSubscriptionNodeItems(project, sub, members) : [];
  const visible = searchNodes ? items.filter((i) => i.name.toLowerCase().includes(query)) : items;
  if (searchNodes && !visible.length) return null;
  const filter = subscriptionFilter(sub.id, include, exclude);
  const apply = (mode: 'coexist' | 'replace') => {
    onAddedFilter(applySubscriptionFilter(members, sub.id, mode, filter));
  };
  const expanded = open || searchNodes;
  const filtering = byFilter && !searchNodes;
  const matchedChains = expanded && filtering ? matchedLandingChains(project, sub, filter) : [];

  return (
    <div className="rounded-md border border-[var(--border-subtle)]">
      <button
        className="flex w-full items-center gap-1.5 p-2 text-left hover:bg-[var(--bg-subtle)]"
        aria-expanded={expanded}
        disabled={searchNodes}
        onClick={() => {
          setOpen(!open);
          setConfirm(false);
        }}
      >
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span className="min-w-0 flex-1 truncate" title={sub.name}>
          {sub.name}
        </span>
        {count > 0 && <span className="text-[var(--accent)]">已选 {count}</span>}
        {filters > 0 && <span className="text-[var(--accent)]">{filters} 个筛选</span>}
        <span className="policy-tag">{airport ? '机场' : '落地'}</span>
      </button>
      {expanded && (
        <div className="space-y-2 border-t border-[var(--border-subtle)] p-2">
          {filtering ? (
            <>
              <div className="flex items-center justify-between gap-1">
                <span className="flex items-center gap-1 font-medium">
                  <Filter size={13} />
                  按筛选
                </span>
                <button
                  className="policy-btn"
                  onClick={() => {
                    setByFilter(false);
                    setConfirm(false);
                  }}
                >
                  手动勾选节点
                </button>
              </div>
              <label className="block">
                包含关键词
                <input
                  className="policy-input mt-1"
                  placeholder="多个词用逗号分隔，留空全选"
                  value={include}
                  onChange={(e) => setInclude(e.target.value)}
                />
              </label>
              <label className="block">
                排除关键词
                <input
                  className="policy-input mt-1"
                  placeholder="逗号分隔，默认排除信息节点"
                  value={exclude}
                  onChange={(e) => setExclude(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span role="status" className="text-[var(--accent)]">
                  将匹配 {countMatchingNodes(project, filter)} 个节点
                </span>
                {!(confirm && count > 0) && (
                  <button
                    className="policy-action"
                    onClick={() => (count ? setConfirm(true) : apply('coexist'))}
                  >
                    添加筛选
                  </button>
                )}
              </div>
              {matchedChains.length > 0 && (
                <p className="text-[var(--warning)]">
                  已包含线路「{matchedChains.join('」、「')}
                  」的节点。直接选节点可能绕过中转。
                </p>
              )}
              {!sub.cache && <p className="text-[var(--text-muted)]">请先刷新订阅，再预览匹配结果。</p>}
              {confirm && count > 0 && (
                <div
                  role="group"
                  aria-label="处理已选节点"
                  className="space-y-1"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setConfirm(false);
                    }
                  }}
                >
                  <button autoFocus className="policy-action w-full" onClick={() => apply('coexist')}>
                    保留已选 {count} 个节点，额外加筛选
                  </button>
                  <button className="policy-btn w-full text-[var(--danger)]" onClick={() => apply('replace')}>
                    用筛选替换已选 {count} 个节点
                  </button>
                  <button className="policy-btn" onClick={() => setConfirm(false)}>
                    取消
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="max-h-56 overflow-y-auto">
                {visible.map(({ name, nodeRef, checked, disabled, notice }) => (
                  <label key={name} className="policy-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => onChange(toggleSingleNodeMember(members, nodeRef))}
                    />
                    <span className="min-w-0">
                      {name}
                      {notice && (
                        <span className="block text-[var(--text-muted)]">
                          {displayNotice(notice)}
                          {checked && ' · 仅可取消'}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
                {!visible.length && <p className="text-[var(--text-muted)]">暂无可选节点，请刷新订阅。</p>}
              </div>
              {!searchNodes && (
                <button
                  className="policy-btn"
                  onClick={() => {
                    setByFilter(true);
                    setConfirm(count > 0);
                  }}
                >
                  <Filter size={13} />
                  {airport ? '按筛选' : '改用关键词筛选…'}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
