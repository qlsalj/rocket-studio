// 图层 controls for the topology overview (DESIGN §13.13): the layer tabs, and the list cards are
// picked from to put on a layer.

import React, { useEffect, useRef, useState } from 'react';
import { Layers, MoreHorizontal, Pencil, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import type { OverviewBoard } from '../../shared/model/types';

export interface PickableCard {
  key: string;
  title: string;
  column: 'exit' | 'inner' | 'source';
}

const COLUMN_LABEL: Record<PickableCard['column'], string> = {
  exit: '线路',
  inner: '组合线路',
  source: '节点来源',
};

/** Cards to choose from, grouped by column, with a filter once the list is long. */
export const CardPickList: React.FC<{
  items: PickableCard[];
  onPick: (key: string) => void;
  onPickAll?: (keys: string[]) => void;
  empty?: string;
  maxHeight?: number;
}> = ({ items, onPick, onPickAll, empty = '所有卡片都已在这个图层里', maxHeight = 240 }) => {
  const [filter, setFilter] = useState('');
  const f = filter.trim().toLowerCase();
  const shown = f ? items.filter((it) => it.title.toLowerCase().includes(f)) : items;
  if (items.length === 0) return <div className="px-3 py-1.5 text-[var(--text-muted)]">{empty}</div>;
  return (
    <div>
      {items.length > 6 && (
        <div className="relative px-2 pb-1">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-3 w-3 -translate-y-[60%] text-[var(--text-muted)]" />
          <input
            value={filter}
            autoFocus
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && shown[0]) onPick(shown[0].key);
            }}
            placeholder="筛选卡片…"
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pl-6 pr-2 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>
      )}
      <div className="overflow-auto" style={{ maxHeight }}>
        {(['exit', 'inner', 'source'] as const).map((col) => {
          const group = shown.filter((it) => it.column === col);
          if (group.length === 0) return null;
          return (
            <div key={col}>
              <div className="px-3 pb-0.5 pt-1.5 text-[11px] text-[var(--text-muted)]">{COLUMN_LABEL[col]}</div>
              {group.map((it) => (
                <button
                  key={it.key}
                  type="button"
                  onClick={() => onPick(it.key)}
                  className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                >
                  <Plus className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                  <span className="truncate">{it.title}</span>
                </button>
              ))}
            </div>
          );
        })}
        {shown.length === 0 && <div className="px-3 py-1.5 text-[var(--text-muted)]">没有匹配的卡片</div>}
      </div>
      {onPickAll && shown.length > 1 && (
        <button
          type="button"
          onClick={() => onPickAll(shown.map((it) => it.key))}
          className="mt-1 w-full border-t border-[var(--border-subtle)] px-3 pb-0.5 pt-1.5 text-left text-[var(--accent)] hover:bg-[var(--bg-subtle)]"
        >
          {f ? `加入这 ${shown.length} 张` : `全部加入（${shown.length} 张）`}
        </button>
      )}
    </div>
  );
};

/** Closes a popover on outside pointer-down or Escape. */
function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key === 'Escape') close();
        return;
      }
      if (!ref.current?.contains(e.target as globalThis.Node)) close();
    };
    window.addEventListener('pointerdown', onDown, { capture: true });
    window.addEventListener('keydown', onDown);
    return () => {
      window.removeEventListener('pointerdown', onDown, { capture: true });
      window.removeEventListener('keydown', onDown);
    };
  }, [open, ref, close]);
}

export const LayerBar: React.FC<{
  boards: OverviewBoard[];
  activeId: string | null;
  onSwitch: (id: string | null) => void;
  onCreateSandbox: () => void;
  onCreateView: () => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  /** Cards not on the active layer yet */
  addable: PickableCard[];
  onAddCards: (keys: string[]) => void;
}> = ({
  boards,
  activeId,
  onSwitch,
  onCreateSandbox,
  onCreateView,
  onRename,
  onDelete,
  addable,
  onAddCards,
}) => {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const createRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  useDismiss(createOpen, createRef, () => setCreateOpen(false));
  useDismiss(menuOpen, menuRef, () => setMenuOpen(false));
  useDismiss(pickerOpen, pickerRef, () => setPickerOpen(false));
  useEffect(() => {
    setCreateOpen(false);
    setMenuOpen(false);
    setPickerOpen(false);
  }, [activeId]);
  const startRename = (b: OverviewBoard) => {
    setRenaming(b.id);
    setDraft(b.name);
  };
  const finishRename = () => {
    if (renaming && draft.trim()) onRename(renaming, draft);
    setRenaming(null);
  };
  const active = boards.find((b) => b.id === activeId) ?? null;
  const isSandboxActive = active?.mode === 'sandbox';
  const tab = (on: boolean) =>
    `whitespace-nowrap rounded-md px-2.5 py-1 text-[12px] transition-colors ${
      on
        ? 'bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]'
        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
    }`;

  return (
    <div className="relative flex min-w-0 items-center gap-2">
      <div className="flex min-w-0 items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-0.5">
        <div
          className="flex max-w-[460px] items-center gap-0.5 overflow-x-auto"
          role="tablist"
          aria-label="图层"
        >
          <button
            type="button"
            role="tab"
            aria-selected={!active}
            title="查看主图层的全部卡片"
            onClick={() => onSwitch(null)}
            className={tab(!active)}
          >
            主图层
          </button>
          {boards.map((b) =>
            renaming === b.id ? (
              <input
                key={b.id}
                value={draft}
                autoFocus
                onChange={(e) => setDraft(e.target.value)}
                onBlur={finishRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') finishRename();
                  if (e.key === 'Escape') setRenaming(null);
                }}
                className="w-28 rounded-md border border-[var(--accent)] bg-[var(--bg-app)] px-2 py-0.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
              />
            ) : (
              <button
                key={b.id}
                type="button"
                role="tab"
                aria-selected={b.id === activeId}
                title={b.mode === 'sandbox' ? '草稿图层（双击改名）' : '视图图层（双击改名）'}
                onClick={() => onSwitch(b.id)}
                onDoubleClick={() => startRename(b)}
                className={tab(b.id === activeId)}
              >
                <span className="inline-flex items-center gap-1">
                  <span>{b.name}</span>
                  {b.mode === 'sandbox' && !b.name.startsWith('草稿') && (
                    <span className="rounded bg-[var(--accent-soft)] px-1 py-0 text-[10px] font-medium text-[var(--accent)]">
                      草稿
                    </span>
                  )}
                </span>
              </button>
            ),
          )}
        </div>
        <div ref={createRef} className="relative shrink-0">
          <button
            type="button"
            title="新建草稿图层或视图图层"
            onClick={() => setCreateOpen((v) => !v)}
            className={`inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-[12px] transition-colors ${
              createOpen
                ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Plus className="h-3 w-3" />
            图层
          </button>
          {createOpen && (
            <div className="absolute left-0 top-full z-30 mt-1.5 w-64 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[12px]">
              <button
                type="button"
                onClick={() => {
                  setCreateOpen(false);
                  onCreateSandbox();
                }}
                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--accent-soft)]/70"
              >
                <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-[var(--text-primary)]">新建草稿图层</span>
                    <span className="rounded bg-[var(--accent-soft)] px-1 py-0 text-[10px] font-medium text-[var(--accent)]">
                      推荐
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                    应用前不影响主图层。
                  </p>
                </div>
              </button>
              <button
                type="button"
                onClick={() => {
                  setCreateOpen(false);
                  onCreateView();
                }}
                className="mt-0.5 flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--text-primary)]">新建视图图层</div>
                  <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                    布局独立，配置同步主图层。
                  </p>
                </div>
              </button>
            </div>
          )}
        </div>
      </div>
      {active && (
        <>
          <div ref={pickerRef} className="relative">
            <button
              type="button"
              onClick={() => setPickerOpen((v) => !v)}
              aria-expanded={pickerOpen}
              className={`inline-flex items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium ${isSandboxActive
                ? 'border-transparent bg-[var(--accent)] text-white hover:opacity-90'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'}`}
            >
              <Plus className="h-3.5 w-3.5" />
              添加卡片
            </button>
            {pickerOpen && (
              <div className="absolute left-0 top-full z-30 mt-1 w-64 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[12px]">
                <div className="px-3 pb-1 pt-0.5 text-[11px] text-[var(--text-muted)]">
                  {isSandboxActive
                    ? `添加到「${active.name}」，保留所选卡片之间的连线。`
                    : `显示在「${active.name}」，保留原配置`}
                </div>
                <CardPickList
                  items={addable}
                  onPick={(key) => onAddCards([key])}
                  onPickAll={(keys) => {
                    onAddCards(keys);
                    setPickerOpen(false);
                  }}
                />
              </div>
            )}
          </div>
          <div ref={menuRef} className="relative">
            <button
              type="button"
              title="图层操作"
              onClick={() => setMenuOpen((v) => !v)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
            {menuOpen && (
              <div className="absolute left-0 top-full z-30 mt-1 w-44 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[12px]">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    startRename(active);
                  }}
                  className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                >
                  <Pencil className="h-3 w-3 text-[var(--text-muted)]" />
                  重命名
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete(active.id);
                  }}
                  title={
                    isSandboxActive
                      ? '只删除此草稿图层，主图层配置不变'
                      : '仅删除此视图，保留原卡片和配置'
                  }
                  className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[var(--danger,#e5484d)] hover:bg-[var(--bg-subtle)]"
                >
                  <Trash2 className="h-3 w-3" />
                  删除图层
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
