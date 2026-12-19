import { exitNameWarning } from '@shared/model/exitNames';
import { builtinLineLabels } from './displayLabels';
import React, { useMemo, useState } from 'react';
import { List, Plus, Search, Split, X } from 'lucide-react';
import { sameExitRef } from '@shared/analysis';
import { resolveExitRefName } from '@shared/compile/names';
import { setFinalExit, setRouteExits } from '@shared/model/ops';
import type { ExitRef, Project, Route } from '@shared/model/types';
import { showToast } from '@/lib/projectStore';
import type { RuleSetBrowserTarget, SelectedObject } from './types';

// Stage the whole edit so typing an alias (including through an IME) cannot
// commit a partial name or silently redirect another operation.
export function ExitNameInput({ name, rename, className }: {
  name: string; rename: (next: string) => void; className: string;
}) {
  const [draft, setDraft] = useState<string>();
  const value = draft ?? name;
  const warning = exitNameWarning(value);
  return <>
    <input aria-label="线路名称" className={className} value={value}
      aria-invalid={!!warning}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') { e.stopPropagation(); setDraft(undefined); }
      }}
      onBlur={() => {
        if (draft !== undefined && value.trim() && !warning && value.trim() !== name) rename(value.trim());
        setDraft(undefined);
      }}
    />
    {warning && <p role="alert" className="mt-1 text-xs text-[var(--warning)]">{warning}</p>}
  </>;
}

function formatExitShortName(project: Project, ref: ExitRef): string {
  if (ref.kind === 'builtin') return builtinLineLabels[ref.name];
  return resolveExitRefName(project, ref) ?? '未知线路';
}

/** Sandbox-only toggle on Policy/Chain inspector: take over main's PROXY traffic on Apply-to-Main. */
export const ProxyTakeoverToggle: React.FC<{
  exitRef: ExitRef;
  exitLabel: string;
  proxyTakeoverExit?: ExitRef | null;
  onSetProxyTakeover?: (exit: ExitRef | null) => void;
}> = ({ exitRef, exitLabel, proxyTakeoverExit, onSetProxyTakeover }) => {
  if (!onSetProxyTakeover) return null;
  const active = Boolean(proxyTakeoverExit && sameExitRef(proxyTakeoverExit, exitRef));
  return (
    <label
      className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
        active
          ? 'border-[var(--accent)] bg-[var(--accent-soft)]/70'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)]/40'
      }`}
    >
      <input
        type="checkbox"
        checked={active}
        onChange={(e) => onSetProxyTakeover(e.target.checked ? exitRef : null)}
        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <span>设为 PROXY 默认线路</span>
          {active && (
            <span className="rounded bg-[var(--accent-soft)] px-1 py-0 text-xs font-semibold text-[var(--accent)]">
              已启用
            </span>
          )}
        </div>
        <p className="mt-0.5 leading-snug text-xs text-[var(--text-muted)]">
          草稿限选一条 · 应用后生效
        </p>
      </div>
    </label>
  );
};

/** Shared exit-side route binder: lets the user pick/unbind routes (and FINAL) directly on a Chain, Policy, or Builtin exit. */
export const ExitRoutesBinder: React.FC<{
  project: Project;
  exitRef: ExitRef;
  exitLabel: string;
  extraMeta?: string;
  defaultOpenPicker?: boolean;
  hideEmptyNotice?: boolean;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onOpenRuleSetBrowser?: (target: RuleSetBrowserTarget) => void;
  onAddRoute?: (exit?: ExitRef | null) => void;
  onSplitRoute?: (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => void;
}> = ({
  project,
  exitRef,
  exitLabel,
  extraMeta,
  defaultOpenPicker = false,
  hideEmptyNotice = false,
  onSelect,
  onChangeProject,
  onOpenRuleSetBrowser,
  onAddRoute,
  onSplitRoute,
}) => {
  const boundRoutes = useMemo(
    () => project.routes.filter((r) => sameExitRef(r.target, exitRef)),
    [project.routes, exitRef],
  );
  const inFinal = sameExitRef(project.final, exitRef);
  const [pickerOpen, setPickerOpen] = useState(
    () => defaultOpenPicker && boundRoutes.length === 0 && !inFinal,
  );
  const [filterText, setFilterText] = useState('');

  const fallbackExit: ExitRef =
    exitRef.kind === 'builtin' && exitRef.name === 'PROXY'
      ? { kind: 'builtin', name: 'DIRECT' }
      : { kind: 'builtin', name: 'PROXY' };
  const fallbackLabel =
    fallbackExit.kind === 'builtin' && fallbackExit.name === 'DIRECT'
      ? builtinLineLabels.DIRECT
      : builtinLineLabels.PROXY;

  const handleToggleRoute = (route: Route, bind: boolean) => {
    const nextExit = bind ? exitRef : fallbackExit;
    onChangeProject((p) => setRouteExits(p, route.id, [nextExit]));
    showToast({
      variant: 'info',
      message: bind
        ? `分流「${route.name}」已改走「${exitLabel}」`
        : `分流「${route.name}」已移回 ${fallbackLabel}`,
    });
  };

  const handleToggleFinal = (bind: boolean) => {
    const nextExit = bind ? exitRef : fallbackExit;
    onChangeProject((p) => setFinalExit(p, nextExit));
    showToast({
      variant: 'info',
      message: bind ? `「其他」已改走「${exitLabel}」` : `「其他」已移回 ${fallbackLabel}`,
    });
  };

  const selectableRoutes = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = project.routes.filter((r) => !r.exceptionOf);
    if (!q) return list;
    return list.filter((r) => {
      if (r.name.toLowerCase().includes(q)) return true;
      if (formatExitShortName(project, r.target).toLowerCase().includes(q)) return true;
      return r.matches.some((m) => {
        if (m.kind === 'ruleset') {
          const rs = project.settings.ruleSets.find((x) => x.id === m.ruleSetId);
          return Boolean(rs?.name.toLowerCase().includes(q));
        }
        if (m.kind === 'rule') return m.value.toLowerCase().includes(q);
        return false;
      });
    });
  }, [project, filterText]);

  const showFinalInPicker =
    !filterText.trim() ||
    'final'.includes(filterText.trim().toLowerCase()) ||
    '其他 默认线路 默认出口 兜底'.includes(filterText.trim());

  const totalBound = boundRoutes.length + (inFinal ? 1 : 0);

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs">
      <div className="flex items-center justify-between gap-2 bg-[var(--bg-subtle)]/50 px-2.5 py-1.5">
        <div className="min-w-0 truncate text-[var(--text-muted)]">
          <span className="font-medium text-[var(--text-primary)]">使用此线路的分流</span>
          <span className="ml-1">
            （{totalBound} 条{extraMeta ? ` · ${extraMeta}` : ''}）
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            className={`rounded px-1.5 py-0.5 text-xs font-medium transition-colors ${
              pickerOpen
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--accent)] hover:bg-[var(--accent-soft)]'
            }`}
          >
            {pickerOpen ? '完成' : '选择分流'}
          </button>
          {onAddRoute && (
            <button
              type="button"
              onClick={() => onAddRoute(exitRef)}
              title={`新建一条走「${exitLabel}」的分流`}
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3 w-3" />
              新建
            </button>
          )}
        </div>
      </div>

      {/* Currently bound routes */}
      {totalBound > 0 && (
        <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
          {boundRoutes.map((r) => {
            const ruleSets = r.matches
              .filter((m): m is Extract<typeof m, { kind: 'ruleset' }> => m.kind === 'ruleset')
              .map((m) => project.settings.ruleSets.find((x) => x.id === m.ruleSetId))
              .filter((x): x is NonNullable<typeof x> => Boolean(x));
            const others = r.matches.length - ruleSets.length;
            const ruleList = r.matches.length > 0 && (
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {ruleSets.map((rs) => (
                  <button
                    key={rs.id}
                    type="button"
                    disabled={!onOpenRuleSetBrowser}
                    onClick={() => onOpenRuleSetBrowser?.({ ruleSetId: rs.id, routeId: r.id })}
                    title={`查看「${rs.name}」里的每条规则`}
                    className="inline-flex max-w-full items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-xs text-[var(--accent)] hover:underline disabled:no-underline"
                  >
                    <List className="h-3 w-3 shrink-0" />
                    <span className="truncate">{rs.name}</span>
                  </button>
                ))}
                {others > 0 && (
                  <span className="text-xs text-[var(--text-muted)]">
                    {ruleSets.length > 0 ? '另有 ' : ''}
                    {others} 条规则
                  </span>
                )}
              </div>
            );
            return (
              <div key={r.id} className="px-2.5 py-1.5">
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => onSelect({ kind: 'route', id: r.id })}
                    title={`编辑分流「${r.name}」`}
                    className={`flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs hover:text-[var(--accent)] ${
                      r.enabled === false ? 'line-through opacity-60' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    {r.exceptionOf && <span className="shrink-0 text-xs text-[var(--text-muted)]">例外</span>}
                    <span className="truncate">{r.name}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {onSplitRoute && (
                      <button
                        type="button"
                        onClick={() => onSplitRoute({ parentRouteId: r.id, exitRef })}
                        title={`为「${r.name}」中的部分规则另选线路…`}
                        className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-xs text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                      >
                        <Split className="h-2.5 w-2.5" />
                        拆分
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleToggleRoute(r, false)}
                      title={`从「${exitLabel}」移出（改回 ${fallbackLabel}）`}
                      className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--danger)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                {exitRef.kind === 'policy' && ruleSets.length > 0 ? (
                  <details>
                    <summary className="mt-1 cursor-pointer text-[var(--text-muted)]">
                      {ruleSets.length} 个规则集{others > 0 && ` · ${others} 条规则`}
                    </summary>
                    {ruleList}
                  </details>
                ) : (
                  ruleList
                )}
              </div>
            );
          })}
          {inFinal && (
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
              <span className="text-xs font-medium text-[var(--text-primary)]">其他（FINAL）</span>
              <button
                type="button"
                onClick={() => handleToggleFinal(false)}
                title={`将「其他」改回 ${fallbackLabel}`}
                className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--danger)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )}

      {totalBound === 0 && !pickerOpen && !hideEmptyNotice && (
        <div className="border-t border-[var(--border-subtle)] px-2.5 py-2 text-[var(--text-muted)]">
          暂无分流使用此线路。
        </div>
      )}

      {/* Searchable multi-select route picker */}
      {pickerOpen && (
        <div className="space-y-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] p-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="搜索分流、域名或线路…"
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-6 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
          <div className="max-h-48 space-y-0.5 overflow-y-auto">
            {selectableRoutes.map((r) => {
              const checked = sameExitRef(r.target, exitRef);
              const curExit = formatExitShortName(project, r.target);
              return (
                <label
                  key={r.id}
                  className={`flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 transition-colors ${
                    checked ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-surface)]'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => handleToggleRoute(r, e.target.checked)}
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                    />
                    <span className="truncate text-xs text-[var(--text-primary)]">{r.name}</span>
                  </span>
                  <span
                    className="shrink-0 truncate max-w-[110px] text-xs text-[var(--text-muted)]"
                    title={curExit}
                  >
                    {checked ? '已选' : curExit}
                  </span>
                </label>
              );
            })}
            {showFinalInPicker && (
              <label
                className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border-t border-[var(--border-subtle)]/60 px-2 py-1 pt-1.5 transition-colors ${
                  inFinal ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-surface)]'
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={inFinal}
                    onChange={(e) => handleToggleFinal(e.target.checked)}
                    className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                  />
                  <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                    其他（FINAL）
                  </span>
                </span>
                <span className="shrink-0 truncate max-w-[110px] text-xs text-[var(--text-muted)]">
                  {inFinal ? '已选' : formatExitShortName(project, project.final)}
                </span>
              </label>
            )}
            {selectableRoutes.length === 0 && !showFinalInPicker && (
              <div className="px-2 py-2 text-center text-xs text-[var(--text-muted)]">没有匹配的分流</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
