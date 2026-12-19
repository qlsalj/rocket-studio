import { shortcut } from '@/lib/display';
import { builtinLineLabels } from './displayLabels';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowRightLeft,
  ArrowUpRight,
  Check,
  FileCode2,
  GitBranch,
  Layers,
  Route as RouteIcon,
  Shield,
  X,
} from 'lucide-react';
import { resolveExitRefName } from '@shared/compile/names';
import {
  previewApplySandbox,
  projectForBoard,
  type SandboxApplyItem,
  type SandboxApplyPreview,
} from '@shared/model/layerDraft';
import type { ExitRef, Project } from '@shared/model/types';

export interface ApplySandboxModalProps {
  open: boolean;
  boardName: string;
  preview: SandboxApplyPreview | null;
  /** Optional: when provided, toggling `overrideByName` recomputes diff preview live and resolves FINAL labels. */
  project?: Project;
  /** Optional callback when user toggles `overrideByName`. */
  onOverrideByNameChange?: (overrideByName: boolean) => void;
  onClose: () => void;
  onConfirm: (options: {
    keepBoard: boolean;
    overrideByName: boolean;
    replaceProxyInPolicies: boolean;
  }) => void;
}

function formatFinalExitLabel(
  ref: ExitRef | undefined,
  preview: SandboxApplyPreview,
  mainProject?: Project,
  boardProject?: Project,
): string {
  if (!ref) return '未知';
  if (ref.kind === 'builtin') return builtinLineLabels[ref.name];
  if (mainProject) {
    const fromMain = resolveExitRefName(mainProject, ref);
    if (fromMain) return fromMain;
  }
  if (boardProject) {
    const fromBoard = resolveExitRefName(boardProject, ref);
    if (fromBoard) return fromBoard;
  }
  if (ref.kind === 'policy') {
    const item = preview.policies.find(
      (p) => p.id === ref.policyId || p.targetMainId === ref.policyId,
    );
    return item ? item.name : '组合线路';
  }
  if (ref.kind === 'chain') {
    const item = preview.chains.find(
      (c) => c.id === ref.chainId || c.targetMainId === ref.chainId,
    );
    return item ? item.name : '中转线路';
  }
  return ref.node.kind === 'sub' ? ref.node.nodeName : '手动节点';
}

function adjustItemForOverrideToggle(
  item: SandboxApplyItem,
  overrideByName: boolean,
): SandboxApplyItem {
  if (overrideByName) return item;
  // Without `project`, items matched purely by name/ruleset have targetMainId !== id
  if (item.action === 'override' && item.targetMainId && item.targetMainId !== item.id) {
    return { id: item.id, name: item.name, action: 'add' };
  }
  return item;
}

function formatNamePreview(names: string[], limit: number): string {
  if (names.length === 0) return '';
  if (names.length <= limit) return names.join('、');
  return `${names.slice(0, limit).join('、')} 等 ${names.length} 项`;
}

interface DiffGroupProps {
  title: string;
  icon: React.ReactNode;
  items: SandboxApplyItem[];
  note?: string;
}

const DiffGroup: React.FC<DiffGroupProps> = ({ title, icon, items, note }) => {
  if (items.length === 0) return null;
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          <span className="text-[var(--accent)]">{icon}</span>
          <span>{title}</span>
          <span className="rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
            {items.length}
          </span>
        </div>
        {note && <span className="text-[10px] text-[var(--text-muted)]">{note}</span>}
      </div>

      <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
        {items.map((item) => {
          const isOverride = item.action === 'override';
          return (
            <div
              key={`${item.id}-${item.action}`}
              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate font-medium text-[var(--text-primary)]">
                    {item.name}
                  </span>
                  {isOverride && item.targetMainName && item.targetMainName !== item.name && (
                    <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
                      <ArrowRight className="h-3 w-3 shrink-0" />
                      <span>覆盖「{item.targetMainName}」</span>
                    </span>
                  )}
                </div>
                {item.changes?.map((line, i) => (
                  <div key={i} className={`mt-1 break-words text-xs ${line.startsWith('−') ? 'text-[var(--danger)]' : line.startsWith('+') ? 'text-[var(--success)]' : 'text-[var(--text-muted)]'}`}>
                    {line.startsWith('出口 ') ? line.replace(/^出口 /, '线路 ')
                      .replace(/(?<=^线路 | → )(DIRECT|REJECT)(?= → |$)/g, key =>
                        builtinLineLabels[key as 'DIRECT' | 'REJECT']) : line}
                  </div>
                ))}
                {item.changes?.length === 0 && <div className="text-xs text-[var(--text-muted)]">配置相同</div>}
              </div>
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                  isOverride
                    ? 'border-[var(--warning)]/35 bg-[var(--warning)]/12 text-[var(--warning)]'
                    : 'border-[var(--success)]/35 bg-[var(--success)]/12 text-[var(--success)]'
                }`}
              >
                {isOverride ? '覆盖主图层' : '新增'}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
};

export const ApplySandboxModal: React.FC<ApplySandboxModalProps> = ({
  open,
  boardName,
  preview,
  project,
  onOverrideByNameChange,
  onClose,
  onConfirm,
}) => {
  const [overrideByName, setOverrideByName] = useState(true);
  const [keepBoard, setKeepBoard] = useState(true);
  const [replaceProxyInPolicies, setReplaceProxyInPolicies] = useState(false);

  // Reset checkboxes to defaults whenever modal opens
  useEffect(() => {
    if (!open) return;
    setOverrideByName(true);
    setKeepBoard(true);
    setReplaceProxyInPolicies(false);
  }, [open]);

  const dialog = React.useRef<HTMLDialogElement>(null);
  React.useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    element.showModal();
    return () => element.close();
  }, [open, !!preview]);

  const effectivePreview = useMemo<SandboxApplyPreview | null>(() => {
    if (!preview) return null;
    if (project && preview.boardId) {
      return previewApplySandbox(project, preview.boardId, { overrideByName });
    }
    if (overrideByName) return preview;
    return {
      ...preview,
      policies: preview.policies.map((it) => adjustItemForOverrideToggle(it, false)),
      chains: preview.chains.map((it) => adjustItemForOverrideToggle(it, false)),
      routes: preview.routes.map((it) => adjustItemForOverrideToggle(it, false)),
    };
  }, [preview, project, overrideByName]);

  const boardProject = useMemo(
    () =>
      project && effectivePreview?.boardId
        ? projectForBoard(project, effectivePreview.boardId)
        : undefined,
    [project, effectivePreview?.boardId],
  );

  const counts = useMemo(() => {
    if (!effectivePreview) {
      return { total: 0, overrideCount: 0, addCount: 0, takeoverActive: false };
    }
    const all = [
      ...effectivePreview.policies,
      ...effectivePreview.chains,
      ...effectivePreview.routes,
    ];
    const overrideCount =
      all.filter((i) => i.action === 'override').length + (effectivePreview.finalChanged ? 1 : 0);
    const addCount = all.filter((i) => i.action === 'add').length;
    const tk = effectivePreview.proxyTakeover;
    const takeoverActive = Boolean(
      tk &&
        (tk.affectedRouteCount > 0 ||
          tk.affectsFinal ||
          (replaceProxyInPolicies && tk.affectedPolicyMemberCount > 0)),
    );
    const total = all.length + (effectivePreview.finalChanged ? 1 : 0) + (takeoverActive ? 1 : 0);
    return {
      total,
      overrideCount,
      addCount,
      takeoverActive,
    };
  }, [effectivePreview, replaceProxyInPolicies]);

  if (!open || !effectivePreview) return null;

  const takeover = effectivePreview.proxyTakeover;
  const hasApplicableChanges =
    effectivePreview.policies.length > 0 ||
    effectivePreview.chains.length > 0 ||
    effectivePreview.routes.length > 0 ||
    effectivePreview.ruleSetsAdded > 0 ||
    effectivePreview.finalChanged ||
    counts.takeoverActive;

  const displayBoardName = boardName || effectivePreview.boardName || '草稿图层';

  return (
    <dialog
      ref={dialog}
      data-draft-preview
      aria-label="查看更改"
      className="m-auto max-h-none max-w-none overflow-visible rounded-xl bg-transparent text-[var(--text-primary)] backdrop:bg-black/40 backdrop:backdrop-blur-[1px]"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onKeyDown={e => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="flex max-h-[88vh] w-[min(36rem,92vw)] flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
              <ArrowUpRight className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                查看更改 · {displayBoardName}
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                应用后请重新导出配置。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {!hasApplicableChanges && !takeover ? (
            <div className="flex flex-col items-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-8 text-center">
              <Layers className="mb-2 h-6 w-6 text-[var(--text-muted)]" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                暂无更改
              </div>
              <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">
                编辑草稿后可在这里查看更改。
              </p>
            </div>
          ) : (
            <>
              {/* Summary Badges Bar */}
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  共 {counts.total} 项配置变更
                </span>
                {counts.overrideCount > 0 && (
                  <span className="rounded-full border border-[var(--warning)]/35 bg-[var(--warning)]/12 px-2 py-0.5 font-medium text-[var(--warning)]">
                    覆盖主图层 {counts.overrideCount}
                  </span>
                )}
                {counts.addCount > 0 && (
                  <span className="rounded-full border border-[var(--success)]/35 bg-[var(--success)]/12 px-2 py-0.5 font-medium text-[var(--success)]">
                    新增 {counts.addCount}
                  </span>
                )}
                {takeover && (
                  <span className="rounded-full border border-[var(--accent)]/35 bg-[var(--accent-soft)] px-2 py-0.5 font-medium text-[var(--accent)]">
                    默认线路 · {takeover.targetName}
                  </span>
                )}
                {effectivePreview.ruleSetsAdded > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-muted)]">
                    <FileCode2 className="h-3 w-3" />
                    同步新增 {effectivePreview.ruleSetsAdded} 个规则集
                  </span>
                )}
              </div>

              {/* PROXY Takeover Preview Section */}
              {takeover && (
                <section className="space-y-2.5 rounded-xl border border-[var(--accent)]/35 bg-[var(--accent-soft)] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      <span className="truncate">
                        原走 PROXY 的流量改走「{takeover.targetName}」
                      </span>
                    </div>
                    <span className="shrink-0 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-ink)]">
                      默认线路
                    </span>
                  </div>

                  {/* Affected direct routes & FINAL */}
                  <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs">
                    <div className="flex items-center justify-between gap-2 px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-[var(--text-primary)]">
                          {takeover.affectedRouteCount > 0
                            ? `主图层中使用 PROXY 的分流（${takeover.affectedRouteCount} 条）`
                            : '主图层中使用 PROXY 的分流（0 条）'}
                        </div>
                        {takeover.affectedRouteLabels.length > 0 && (
                          <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                            {formatNamePreview(takeover.affectedRouteLabels, 4)}
                          </div>
                        )}
                      </div>
                      {takeover.affectedRouteCount > 0 && (
                        <span className="shrink-0 rounded-full border border-[var(--warning)]/35 bg-[var(--warning)]/12 px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                          改走「{takeover.targetName}」
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-[var(--text-primary)]">
                          其他（FINAL）
                        </div>
                        <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                          {takeover.affectsFinal
                            ? `原来使用 PROXY，将改走「${takeover.targetName}」`
                            : project?.layout?.overview?.boards?.find((b) => b.id === effectivePreview.boardId)?.draft?.final
                              ? '草稿已为「其他」指定线路。'
                              : '主图层的「其他」未使用 PROXY。'}
                        </div>
                      </div>
                      {takeover.affectsFinal && (
                        <span className="shrink-0 rounded-full border border-[var(--warning)]/35 bg-[var(--warning)]/12 px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                          覆盖主图层
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Opt-in: replace PROXY inside other main policies */}
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
                    <input
                      type="checkbox"
                      checked={replaceProxyInPolicies}
                      onChange={(e) => setReplaceProxyInPolicies(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-[var(--text-primary)]">
                        也替换其他线路中的 PROXY（
                        {takeover.affectedPolicyMemberCount} 个组，成员顺序不变）
                      </div>
                      {takeover.affectedPolicyNames.length > 0 ? (
                        <p
                          className={`mt-0.5 text-xs ${
                            replaceProxyInPolicies
                              ? 'text-[var(--text-muted)]'
                              : 'text-[var(--text-muted)] line-through opacity-75'
                          }`}
                        >
                          受影响线路：{formatNamePreview(takeover.affectedPolicyNames, 6)}
                        </p>
                      ) : (
                        <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                          其他线路未使用 PROXY。
                        </p>
                      )}
                    </div>
                  </label>

                  <p className="text-xs text-[var(--text-muted)]">
                    草稿指定规则、直连（DIRECT）和拦截（REJECT）不变。
                  </p>
                </section>
              )}

              {/* Diff Groups */}
              <div className="space-y-3.5">
                <DiffGroup
                  title="组合线路"
                  icon={<Layers className="h-3.5 w-3.5" />}
                  items={effectivePreview.policies}
                />
                <DiffGroup
                  title="中转线路"
                  icon={<GitBranch className="h-3.5 w-3.5" />}
                  items={effectivePreview.chains}
                />
                <DiffGroup
                  title="分流规则"
                  icon={<RouteIcon className="h-3.5 w-3.5" />}
                  items={effectivePreview.routes}
                  note="拆分规则优先"
                />

                {effectivePreview.finalChanged && (
                  <section className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Shield className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>其他（FINAL）</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-xs">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="text-[var(--text-muted)]">
                          {formatFinalExitLabel(
                            effectivePreview.previousFinal,
                            effectivePreview,
                            project,
                            boardProject,
                          )}
                        </span>
                        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="font-medium text-[var(--text-primary)]">
                          {formatFinalExitLabel(
                            effectivePreview.nextFinal,
                            effectivePreview,
                            project,
                            boardProject,
                          )}
                        </span>
                      </div>
                      <span className="shrink-0 rounded-full border border-[var(--warning)]/35 bg-[var(--warning)]/12 px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                        覆盖主图层
                      </span>
                    </div>
                  </section>
                )}
              </div>
            </>
          )}

          {/* Options */}
          <section className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
            <label className="flex cursor-pointer items-start gap-2.5 text-xs">
              <input
                type="checkbox"
                checked={overrideByName}
                onChange={(e) => {
                  const next = e.target.checked;
                  setOverrideByName(next);
                  onOverrideByNameChange?.(next);
                }}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
              />
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  用草稿替换主图层中的同名项
                </div>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  匹配名称或规则集 · 同步更新引用
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 border-t border-[var(--border-subtle)] pt-2 text-xs">
              <input
                type="checkbox"
                checked={keepBoard}
                onChange={(e) => setKeepBoard(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
              />
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  应用后保留草稿
                </div>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  仅保留布局
                </p>
              </div>
            </label>
          </section>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] px-5 py-3">
          <span className="text-xs text-[var(--text-muted)]">
            {shortcut('Z')} 可撤销本次应用
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!hasApplicableChanges && keepBoard}
              onClick={() => {
                onConfirm({ keepBoard, overrideByName, replaceProxyInPolicies });
                onClose();
              }}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-[var(--accent-ink)] hover:opacity-90 disabled:opacity-45"
            >
              <Check className="h-3.5 w-3.5" />
              应用到主图层
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
};
