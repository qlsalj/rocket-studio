import { displayLineName, displayNotice } from '../displayLabels';
import { useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Ellipsis, GripVertical, Plus, X } from 'lucide-react';
import { updatePolicy } from '@shared/model/ops';
import type { PolicyMember, Project } from '@shared/model/types';
import { showToast, showUndoToast } from '@/lib/projectStore';
import { FilterSummary, filterLabel } from '../FilterSummary';
import { MemberPicker } from './MemberPicker';
import {
  countMatchingNodes,
  getLandingNodesUsedByChains,
  groupMembers,
  hasMember,
  landingNotice,
  moveMembers,
  removeMembers,
  updateMemberFilter,
  toggleSingleNodeMember,
  type MemberRange,
} from './memberOps';
import type { PolicyFieldsProps, PolicyInspectorProps } from './PolicyInspector';

const badges = { filter: '筛选', node: '节点', policy: '组合线路', chain: '中转线路', builtin: '内置' };

type Props = PolicyFieldsProps &
  Pick<PolicyInspectorProps, 'project' | 'onChangeProject' | 'onSelect' | 'onUndo'>;

export function PolicyMembersSection({ project, policy, update, onChangeProject, onSelect, onUndo }: Props) {
  const { members } = policy;
  const [picker, setPicker] = useState(false);
  const [more, setMore] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(
    members.length === 1 && members[0].kind === 'filter' ? 0 : null,
  );
  const [search, setSearch] = useState('');
  const [pendingBatch, setPendingBatch] = useState<MemberRange | null>(null);
  const [drag, setDrag] = useState<MemberRange | null>(null);
  const groups = groupMembers(members);
  const chainCount = members.filter((m) => m.kind === 'chain').length;

  const change = (next: PolicyMember[], keepExpanded = false) => {
    setPendingBatch(null);
    if (expanded !== null && !keepExpanded) {
      const index = next.indexOf(members[expanded]);
      setExpanded(index < 0 ? null : index);
    }
    update({ members: next });
  };
  const remove = (range: MemberRange) => {
    if (range.size > 1) setPendingBatch(range);
    else change(removeMembers(members, range));
  };
  const move = (from: MemberRange, to: MemberRange, withinBatch = false) => {
    change(moveMembers(members, from, to), withinBatch);
  };

  const handleClearAllMembers = () => {
    if (policy.members.length === 0) return;
    let beforeSnapshot: Project | null = null;
    const count = policy.members.length;
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      return updatePolicy(p, policy.id, { members: [] });
    });
    const afterSnapshot = committed ?? null;
    setMore(false);
    setPendingBatch(null);
    setExpanded(null);
    setConfirmClear(false);
    showUndoToast(`已清空「${policy.name}」的 ${count} 个成员，可重新选择线路`, () => {
      if (onUndo) {
        onUndo();
        return;
      }
      onChangeProject((cur) => {
        if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
        if (afterSnapshot && cur !== afterSnapshot) return cur;
        return beforeSnapshot;
      });
    });
  };

  function controls(range: MemberRange, prev?: MemberRange, next?: MemberRange, withinBatch = false) {
    return (
      <div className="flex shrink-0">
        <button
          className="policy-btn"
          title="上移"
          disabled={!prev}
          onClick={() => prev && move(range, prev, withinBatch)}
        >
          <ArrowUp size={13} />
        </button>
        <button
          className="policy-btn"
          title="下移"
          disabled={!next}
          onClick={() => next && move(range, next, withinBatch)}
        >
          <ArrowDown size={13} />
        </button>
        <button
          className="policy-btn hover:text-[var(--danger)]"
          title={range.size === 1 ? '移除' : `移除全部 ${range.size} 个节点`}
          onClick={() => remove(range)}
        >
          <X size={14} />
        </button>
      </div>
    );
  }

  function label(member: PolicyMember, size: number) {
    if (member.kind === 'filter') {
      return `${filterLabel(member.filter)} · ${countMatchingNodes(project, member.filter)} 个节点`;
    }
    if (size > 1 && member.kind === 'node' && member.node.kind === 'sub') {
      const id = member.node.subscriptionId;
      return `${project.subscriptions.find((s) => s.id === id)?.name ?? '未知订阅'} · ${size} 个节点`;
    }
    return displayLineName(project, member) ?? '找不到原线路';
  }

  function batchRows({ start, size }: MemberRange) {
    const q = search.trim().toLowerCase();
    return (
      <div className="max-h-60 space-y-1 overflow-y-auto border-t border-[var(--border-subtle)] p-2">
        {size > 6 && (
          <input
            className="policy-input"
            placeholder="搜索成员节点…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        )}
        {members.slice(start, start + size).map((member, i) => {
          const name = label(member, 1);
          if (size > 6 && !name.toLowerCase().includes(q)) return null;
          const index = start + i;
          return (
            <div key={index} className="flex items-center justify-between gap-1">
              <span className="truncate" title={name}>
                {name}
              </span>
              {controls(
                { start: index, size: 1 },
                i ? { start: index - 1, size: 1 } : undefined,
                i + 1 < size ? { start: index + 1, size: 1 } : undefined,
                true,
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <section className="policy-section">
      <div className="flex items-center gap-1">
        <h3 className="mr-auto font-medium">成员 · {members.length}</h3>
        <button
          className="policy-action"
          aria-expanded={picker}
          onClick={() => {
            setPicker(!picker);
            setMore(false);
            setConfirmClear(false);
            if (!picker) setExpanded(null);
          }}
        >
          {picker ? (
            '完成'
          ) : (
            <>
              <Plus size={14} />
              添加
            </>
          )}
        </button>
        {members.length > 0 && (
          <button
            title="更多"
            aria-label="更多"
            aria-expanded={more}
            className="policy-btn"
            onClick={() => {
              setMore(!more);
              setConfirmClear(false);
            }}
          >
            <Ellipsis size={16} />
          </button>
        )}
      </div>
      {more && members.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {confirmClear ? (
            <>
              <span>清空全部 {members.length} 项成员？</span>
              <button className="policy-btn" onClick={() => setMore(false)}>
                取消
              </button>
              <button className="policy-btn text-[var(--danger)]" onClick={handleClearAllMembers}>
                确认清空
              </button>
            </>
          ) : (
            <button className="policy-btn text-[var(--danger)]" onClick={() => setConfirmClear(true)}>
              清空全部成员…
            </button>
          )}
        </div>
      )}
      {picker && (
        <MemberPicker
          project={project}
          policy={policy}
          onChange={change}
          onAddedFilter={(next) => {
            change(next);
            setPicker(false);
          }}
        />
      )}
      {!members.length && !picker && (
        <p className="policy-box text-[var(--text-muted)]">点击「添加」选择线路。</p>
      )}
      {groups.map((range, i) => {
        const { start, size } = range;
        const member = members[start];
        const expandable = size > 1 || member.kind === 'filter';
        const open = expandable && expanded === start;
        const title = label(member, size);
        const first = start === 0 && (policy.type === 'select' || policy.type === 'fallback');
        return (
          <div
            key={start + ':' + member.kind}
            className={`policy-box bg-[var(--bg-card)] p-0 ${drag?.start === start ? 'opacity-50' : ''}`}
            onDragOver={(e) => {
              if (drag) e.preventDefault();
            }}
            onDrop={(e) => {
              if (drag) {
                e.preventDefault();
                move(drag, range);
                setDrag(null);
              }
            }}
          >
            <div className="flex items-center gap-1 px-1 py-1.5">
              <span
                draggable
                title="拖动排序"
                className="cursor-grab p-0.5 text-[var(--text-muted)]"
                onDragStart={(e) => {
                  e.dataTransfer.setData('text/plain', String(start));
                  setDrag(range);
                }}
                onDragEnd={() => setDrag(null)}
              >
                <GripVertical size={14} />
              </span>
              <button
                title={title}
                className="flex min-w-0 flex-1 items-center gap-1 text-left enabled:hover:text-[var(--accent)]"
                disabled={!expandable && member.kind !== 'policy' && member.kind !== 'chain'}
                aria-expanded={expandable ? open : undefined}
                onClick={() => {
                  if (expandable) {
                    setExpanded(open ? null : start);
                    setSearch('');
                  } else if (member.kind === 'policy') onSelect({ kind: 'policy', id: member.policyId });
                  else if (member.kind === 'chain') onSelect({ kind: 'chain', id: member.chainId });
                }}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="policy-member-name truncate font-medium">{title}</span>
                  {(member.kind !== 'filter' || first) && (
                    <span className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                      {member.kind !== 'filter' && <span>{size > 1 ? '节点组' : badges[member.kind]}</span>}
                      {first && <span className="text-[var(--accent)]">
                        {policy.type === 'select' ? '默认' : '主用'}
                      </span>}
                    </span>
                  )}
                </span>
                {expandable &&
                  (open ? (
                    <ChevronDown className="shrink-0" size={13} />
                  ) : (
                    <ChevronRight className="shrink-0" size={13} />
                  ))}
              </button>
              {groups.length === 1 ? (
                <button className="policy-btn" title="移除" onClick={() => remove(range)}><X size={14}/></button>
              ) : controls(range, groups[i - 1], groups[i + 1])}
            </div>
            {size > 1 && pendingBatch?.start === start && pendingBatch.size === size && (
              <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] px-2 py-1">
                移除这 {size} 个节点？
                <button className="policy-btn" onClick={() => setPendingBatch(null)}>
                  取消
                </button>
                <button
                  className="policy-btn text-[var(--danger)]"
                  onClick={() => change(removeMembers(members, range))}
                >
                  确认移除
                </button>
              </div>
            )}
            {open && size > 1 && batchRows(range)}
            {open && member.kind === 'filter' && (
              <div className="border-t border-[var(--border-subtle)] p-2">
                <FilterSummary project={project} filter={member.filter} allowSingle
                  onSave={(filter, extras) => {
                    let next = updateMemberFilter(members, start, filter);
                    for (const node of extras) {
                      const notice = landingNotice(getLandingNodesUsedByChains(project), node);
                      if (notice && (node.kind === 'manual' ||
                        project.subscriptions.find(s => s.id === node.subscriptionId)?.kind !== 'airport')) {
                        showToast({ variant: 'info', message: displayNotice(notice) });
                      } else if (!hasMember(next, { kind: 'node', node })) {
                        next = toggleSingleNodeMember(next, node);
                      }
                    }
                    change(next, true);
                  }}
                />
              </div>
            )}
          </div>
        );
      })}
      {chainCount >= 2 && policy.type !== 'fallback' && (
        <div className="policy-box space-y-1">
          <p>共 {chainCount} 条中转线路，故障时按顺序切换。</p>
          <button
            className="policy-action"
            onClick={() => {
              update({ type: 'fallback' });
              showUndoToast('已切换为故障转移', () => (onUndo ? onUndo() : update({ type: policy.type })));
            }}
          >
            设为故障转移
          </button>
        </div>
      )}
    </section>
  );
}
