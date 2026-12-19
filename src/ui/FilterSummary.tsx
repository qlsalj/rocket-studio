import { usableNodeCount } from '@shared/subscription/cache';
import { useEffect, useRef, useState } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import { LANDING_FRONT_REGIONS } from '@shared/model/landingSetup';
import type { NodeFilter, NodeRef, Project } from '@shared/model/types';
import { FilterEditor } from './FilterEditor';
import { selectedRegions } from './policy/chainFront';
import { FrontNodePicker } from './FrontNodePicker';
import { matchingNodes } from './policy/memberOps';

export function filterLabel(filter: NodeFilter) {
  if (filter.includeRegex || filter.excludeRegex) return '自定义筛选';
  const codes = selectedRegions(filter);
  if (!codes) return '关键词筛选';
  if (!codes.length) return '全部地区';
  return LANDING_FRONT_REGIONS.filter((r) => codes.includes(r.code)).map((r) => r.label).join('、');
}

export function FilterSummary({
  project,
  filter,
  onSave,
  allowSingle,
}: {
  project: Project;
  filter: NodeFilter;
  onSave: (next: NodeFilter, extras: NodeRef[]) => void;
  allowSingle?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [all, setAll] = useState(false);
  const nodes = matchingNodes(project, filter);
  const sources = project.subscriptions.filter((sub) => filter.subscriptionIds.includes(sub.id));

  return (
    <div className="text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[var(--text-muted)]" title={sources.map((s) => s.name).join('、')}>
          {sources.map((s) => s.name).join('、') || '未选择订阅'}
        </span>
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
          onClick={() => setEditing(true)}
        >
          <SlidersHorizontal size={12} />
          编辑筛选
        </button>
      </div>
      <div className="mt-1 max-h-48 overflow-y-auto">
        {nodes.slice(0, all ? undefined : 5).map((node, i) => (
          <div key={i} className="flex items-center gap-2 py-1">
            <span className="min-w-0 flex-1 truncate" title={node.name}>
              {node.name}
            </span>
            <span className="text-[var(--text-muted)] uppercase">{node.type}</span>
          </div>
        ))}
        {!nodes.length && <p className="py-1 text-[var(--text-muted)]">暂无匹配节点</p>}
      </div>
      {nodes.length > 5 && (
        <button className="mt-1 text-[var(--accent)]" onClick={() => setAll(!all)}>
          {all ? '收起' : '查看全部 ' + nodes.length + ' 个节点'}
        </button>
      )}
      {editing && (
        <FilterDialog
          project={project}
          filter={filter}
          allowSingle={allowSingle}
          onSave={onSave}
          onClose={() => setEditing(false)}
        />
      )}
    </div>
  );
}

export function FilterDialog({
  project, filter, onSave, onClose, allowSingle, title = '编辑节点筛选', description, quickRegions, saveLabel = '保存筛选',
}: {
  project: Project;
  filter: NodeFilter;
  onSave: (next: NodeFilter, extras: NodeRef[]) => void;
  onClose: () => void;
  allowSingle?: boolean;
  title?: string;
  description?: React.ReactNode;
  quickRegions?: boolean;
  saveLabel?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(filter);
  const [extras, setExtras] = useState<NodeRef[]>([]);
  const regions = quickRegions ? selectedRegions(draft) : null;
  const [details, setDetails] = useState(() => !regions);
  const sources = project.subscriptions.filter((s) => draft.subscriptionIds.includes(s.id)).map((s) => s.name);
  const matches = matchingNodes(project, draft).length;
  const noMatches = !matches && draft.subscriptionIds.every((id) =>
    project.subscriptions.some((s) => s.id === id && usableNodeCount(s.cache?.nodes) > 0),
  );
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  return (
    <dialog
      ref={ref}
      role="dialog"
      aria-label={title}
      onCancel={onClose}
      className={`m-auto ${quickRegions ? 'w-[636px]' : 'w-[560px]'} max-w-[92vw] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] shadow-2xl backdrop:bg-black/30`}
    >
      <div className="flex max-h-[86vh] flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="min-w-0">
            <strong className="text-sm">{title}</strong>
            {description}
          </div>
          <button aria-label="关闭" className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        {regions && (
          <div className="flex items-center gap-2 px-5 py-2.5">
            <span className="shrink-0 text-[var(--text-muted)]">来源</span>
            <span className="min-w-0 flex-1 truncate font-medium" title={sources.join('、')}>{sources.join('、') || '未选择订阅'}</span>
            <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)]" onClick={() => setDetails(!details)}>
              <SlidersHorizontal size={13} />{details ? '按地区筛选' : '更多筛选'}
            </button>
          </div>
        )}
        {regions && !details ? (
          <FrontNodePicker project={project} filter={draft} regions={regions} onChange={setDraft} />
        ) : (
          <div className="overflow-y-auto p-5">
            <FilterEditor
              project={project}
              filter={draft}
              onChange={setDraft}
              onAddSingleNode={
                allowSingle
                  ? (node) =>
                      setExtras((prev) =>
                        prev.some((n) => JSON.stringify(n) === JSON.stringify(node))
                          ? prev
                          : [...prev, node],
                      )
                  : undefined
              }
            />
          </div>
        )}
        <footer className="flex shrink-0 items-center gap-4 border-t border-[var(--border-subtle)] px-5 py-3">
          <span className="mr-auto text-[var(--text-muted)]" aria-live="polite">
            {quickRegions ? '已选' : '匹配'} {matches} 个节点
            {extras.length > 0 && ' · 另加 ' + extras.length + ' 个单节点'}
          </span>
          <button onClick={onClose}>取消</button>
          <button
            disabled={quickRegions && (noMatches || JSON.stringify(draft) === JSON.stringify(filter))}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-white disabled:opacity-45"
            onClick={() => {
              onSave(draft, extras);
              onClose();
            }}
          >
            {saveLabel}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
