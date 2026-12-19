import { useState } from 'react';
import { Check, Search } from 'lucide-react';
import { buildFrontFilterForRegions, LANDING_FRONT_REGIONS } from '@shared/model/landingSetup';
import type { NodeFilter, Project } from '@shared/model/types';
import { hasProtocol } from '@shared/subscription/cache';
import { toggleFrontNode } from './policy/chainFront';
import { matchingNodes } from './policy/memberOps';

export function FrontNodePicker({ project, filter, regions, onChange }: {
  project: Project;
  filter: NodeFilter;
  regions: string[];
  onChange: (next: NodeFilter) => void;
}) {
  const [warning, setWarning] = useState('');
  const [query, setQuery] = useState('');
  const forRegions = (codes: string[]) => ({
    ...filter,
    keywordGroups: buildFrontFilterForRegions(filter.subscriptionIds, codes).keywordGroups,
  });
  const names = new Set(matchingNodes(project, { ...filter, keywordGroups: [], excludeKeywords: [] }).map(n => n.name));
  // Keep manually unchecked nodes in place so that a second click restores them.
  const rows = matchingNodes(project, {
    ...filter, excludeKeywords: filter.excludeKeywords.filter((word) => !names.has(word)),
  });
  const selected = new Set(matchingNodes(project, filter));
  const visible = rows.filter((n) => n.name.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="grid h-[min(372px,49vh)] grid-cols-[minmax(128px,30%)_1fr] border-t border-[var(--border-subtle)]">
      <div className="overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--bg-app)] p-2">
        <h4 className="px-2 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">地区 · 可多选</h4>
        {[{ code: '', label: '全部地区' }, ...LANDING_FRONT_REGIONS].map(({ code, label }) => {
          const active = code ? regions.includes(code) : regions.length === 0;
          const count = matchingNodes(project, forRegions(code ? [code] : [])).length;
          if (!count && !active && code) return null;
          const next = !code ? [] : active ? regions.filter((c) => c !== code) : [...regions, code];
          return (
            <button
              key={code}
              type="button"
              aria-pressed={active}
              onClick={() => { setQuery(''); setWarning(''); onChange(forRegions(next)); }}
              className={`flex w-full items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px] ${
                active ? 'bg-[var(--accent)] font-medium text-white' : 'hover:bg-[var(--bg-subtle)]'
              }`}
            >
              {label}
              {active && <Check size={13} />}
              <span className="ml-auto text-xs tabular-nums opacity-75">{count}</span>
            </button>
          );
        })}
      </div>
      <div className="flex min-w-0 flex-col">
        <label className="mx-4 flex items-center gap-2 border-b border-[var(--border-subtle)] py-3 text-[var(--text-muted)]">
          <Search size={15} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
            aria-label="查找前置节点" placeholder="在当前地区查找节点" className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-primary)] outline-none" />
          <span className="tabular-nums">{visible.length} 个</span>
        </label>
        {warning && <p role="alert" className="px-4 pt-2 text-[var(--warning)]">{warning}</p>}
        <div className="overflow-y-auto px-2 py-1.5">
          {visible.map((node, i) => {
            const checked = selected.has(node);
            return (
              <label key={i} title={node.name}
                className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 hover:bg-[var(--bg-subtle)]">
                <input type="checkbox" checked={checked} className="size-3.5 shrink-0 accent-[var(--accent)]"
                  onChange={() => {
                    const next = toggleFrontNode(project, filter, node.name, !checked);
                    setWarning(next ? '' : '该名称会匹配多个节点。请在「更多筛选」中调整条件。');
                    if (next) onChange(next);
                  }} />
                <span className={`min-w-0 flex-1 truncate text-[13px] ${checked ? '' : 'text-[var(--text-muted)] line-through'}`}>{node.name}</span>
                <span className="text-[11px] uppercase tracking-wide text-[var(--text-muted)]">{hasProtocol(node) ? node.type : '协议待获取'}</span>
              </label>
            );
          })}
          {!visible.length && <p className="p-6 text-center text-[var(--text-muted)]">
            {query ? '没有找到该节点' : '暂无可选节点，请检查订阅和筛选条件。'}
          </p>}
        </div>
      </div>
    </div>
  );
}
