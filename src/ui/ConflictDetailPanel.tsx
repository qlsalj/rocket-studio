import { displayLineName } from './displayLabels';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpToLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Info,
  Lock,
  Split,
} from 'lucide-react';
import {
  analyzeRoutes,
  type AnalysisEntrySource,
  type AnalysisResult,
  type OverlapSample,
  type RoutePairOverlap,
  type RuleSetContentMap,
} from '@shared/analysis/index';
import { addRouteException, reorderRoutes, updateRoute } from '@shared/model/ops';
import type { CompileTarget, Project, Route, RouteMatch, RuleType } from '@shared/model/types';
import { showToast, type RuleSetCacheMap } from '@/lib/projectStore';
import type { RuleSetBrowserTarget, SelectedObject } from './types';

export interface ConflictDetailPanelProps {
  project: Project;
  previewTarget: CompileTarget;
  conflictRouteId: string | null;
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  onSelect: (sel: SelectedObject) => void;
  onOpenRuleSetBrowser: (target: RuleSetBrowserTarget) => void;
  onChangeProject: (updater: (p: Project) => Project) => void;
}

const VALID_RULE_TYPES = new Set<string>([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'DOMAIN-REGEX',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
  'GEOSITE',
  'DST-PORT',
  'PROCESS-NAME',
  'USER-AGENT',
  'URL-REGEX',
]);

function toRuleSetContentMap(cache: RuleSetCacheMap): RuleSetContentMap {
  const out: RuleSetContentMap = {};
  for (const [k, v] of Object.entries(cache)) {
    out[k] = { text: v.text, sha256: v.sha256, error: v.error };
  }
  return out;
}

function formatSourceLabel(src: AnalysisEntrySource): string {
  if (src.kind === 'ruleset') {
    const base = src.ruleSetName || src.ruleSetId || '规则集';
    return src.lineNumber ? `${base}:${src.lineNumber}` : base;
  }
  if (src.kind === 'preset') {
    return src.preset === 'lan' ? '预设 LAN' : '预设 CN';
  }
  if (src.kind === 'raw') {
    return '原始规则';
  }
  return '单条规则';
}

function sampleToRouteMatch(sample: OverlapSample): RouteMatch | null {
  const typeUpper = sample.lowerType.toUpperCase();
  if (VALID_RULE_TYPES.has(typeUpper)) {
    return {
      kind: 'rule',
      type: typeUpper as RuleType,
      value: sample.lowerValue,
    };
  }
  return null;
}

interface OverlapGroupCardProps {
  project: Project;
  previewTarget: CompileTarget;
  overlap: RoutePairOverlap;
  lowerRoute: Route;
  earlierRoute: Route;
  ruleSetCache: RuleSetCacheMap;
  onSelect: (sel: SelectedObject) => void;
  onOpenRuleSetBrowser: (target: RuleSetBrowserTarget) => void;
  onChangeProject: (updater: (p: Project) => Project) => void;
}

const OverlapGroupCard: React.FC<OverlapGroupCardProps> = ({
  project,
  previewTarget,
  overlap,
  lowerRoute,
  earlierRoute,
  ruleSetCache,
  onSelect,
  onOpenRuleSetBrowser,
  onChangeProject,
}) => {
  // Default all fullSamples checked for "添加例外"
  const [checkedKeys, setCheckedKeys] = useState<Set<number>>(
    () => new Set(overlap.fullSamples.map((_, idx) => idx)),
  );
  const [showPartial, setShowPartial] = useState(false);
  const [movePreview, setMovePreview] = useState<{
    reverseFullCount: number;
    reversePartialCount: number;
  } | null>(null);
  const [showPinHint, setShowPinHint] = useState(false);

  useEffect(() => {
    setCheckedKeys(new Set(overlap.fullSamples.map((_, idx) => idx)));
  }, [overlap.fingerprint, overlap.fullSamples.length]);

  useEffect(() => {
    setMovePreview(null);
  }, [project.routes]);

  const lowerExitName = displayLineName(project, lowerRoute.target) ?? '未知线路';
  const earlierExitName = displayLineName(project, earlierRoute.target) ?? '未知线路';

  const isShadowed = !overlap.sameExit && overlap.fullCount > 0;
  const isRedundant = overlap.sameExit && overlap.fullCount > 0;

  // Collect rulesets involved in this overlap for the pin suggestion banner
  const involvedRuleSets = useMemo(() => {
    const ids = new Set<string>();
    for (const s of [...overlap.fullSamples, ...overlap.partialSamples]) {
      if (s.earlierSource.ruleSetId) ids.add(s.earlierSource.ruleSetId);
      if (s.lowerSource.ruleSetId) ids.add(s.lowerSource.ruleSetId);
    }
    return project.settings.ruleSets.filter((rs) => ids.has(rs.id) && !rs.pin);
  }, [overlap, project.settings.ruleSets]);

  const toggleRow = (idx: number) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const allChecked =
    overlap.fullSamples.length > 0 && checkedKeys.size === overlap.fullSamples.length;

  const toggleAll = () => {
    if (allChecked) {
      setCheckedKeys(new Set());
    } else {
      setCheckedKeys(new Set(overlap.fullSamples.map((_, idx) => idx)));
    }
  };

  // Action 1: 移到它上面 (compute reverse-impact preview first)
  const handlePrepareMoveAbove = () => {
    const lowerIdx = project.routes.findIndex((r) => r.id === lowerRoute.id);
    const earlierIdx = project.routes.findIndex((r) => r.id === earlierRoute.id);
    if (lowerIdx < 0 || earlierIdx < 0 || lowerIdx <= earlierIdx) return;

    const reordered = reorderRoutes(project, lowerIdx, earlierIdx);
    const previewRes = analyzeRoutes(
      reordered,
      previewTarget,
      toRuleSetContentMap(ruleSetCache),
      { recordEntryStatuses: false },
    );
    const reversePair = previewRes.overlaps.find(
      (o) => o.lowerRouteId === earlierRoute.id && o.earlierRouteId === lowerRoute.id,
    );
    setMovePreview({
      reverseFullCount: reversePair?.fullCount ?? 0,
      reversePartialCount: reversePair?.partialCount ?? 0,
    });
  };

  const handleConfirmMoveAbove = () => {
    if (!movePreview) return;
    let moved = false;
    onChangeProject((p) => {
      const lowerIdx = p.routes.findIndex((r) => r.id === lowerRoute.id);
      const earlierIdx = p.routes.findIndex((r) => r.id === earlierRoute.id);
      if (lowerIdx < 0 || earlierIdx < 0 || lowerIdx <= earlierIdx) return p;
      moved = true;
      return reorderRoutes(p, lowerIdx, earlierIdx);
    });
    setMovePreview(null);
    if (moved) {
      showToast({
        variant: 'success',
        message: `已将「${lowerRoute.name}」移到「${earlierRoute.name}」上方`,
      });
    }
  };

  // Action 2: 添加例外 (above E, target = L.target)
  const handleAddException = () => {
    const selectedSamples = overlap.fullSamples.filter((_, idx) => checkedKeys.has(idx));
    const matches: RouteMatch[] = [];
    for (const sample of selectedSamples) {
      const m = sampleToRouteMatch(sample);
      if (m) matches.push(m);
    }
    if (matches.length === 0) {
      showToast({ variant: 'warning', message: '请先勾选要单独设置线路的规则' });
      return;
    }

    onChangeProject((p) => {
      const liveLower = p.routes.find((r) => r.id === lowerRoute.id);
      return addRouteException(p, {
        parentRouteId: earlierRoute.id,
        matches,
        target: liveLower?.target ?? lowerRoute.target,
        name: `${liveLower?.name ?? lowerRoute.name} 例外`,
      });
    });
    showToast({
      variant: 'success',
      message: `已在「${earlierRoute.name}」上方添加 ${matches.length} 条例外，走 ${lowerExitName}`,
    });
  };

  // Action 3: 这是预期的
  const handleAcceptShadow = () => {
    onChangeProject((p) => {
      const targetRoute = p.routes.find((r) => r.id === lowerRoute.id);
      if (!targetRoute) return p;
      const existing = targetRoute.acceptedShadows ?? [];
      if (overlap.accepted) {
        return updateRoute(p, lowerRoute.id, {
          acceptedShadows: existing.filter((a) => a.byRouteId !== earlierRoute.id),
        });
      }
      const filtered = existing.filter((a) => a.byRouteId !== earlierRoute.id);
      return updateRoute(p, lowerRoute.id, {
        acceptedShadows: [
          ...filtered,
          { byRouteId: earlierRoute.id, fingerprint: overlap.fingerprint },
        ],
      });
    });

    if (!overlap.accepted) {
      setShowPinHint(true);
      showToast({
        variant: 'info',
        message: '已标为「有意为之」',
      });
    }
  };

  const renderSourceLink = (src: AnalysisEntrySource, routeId: string) => {
    const label = formatSourceLabel(src);
    if (src.kind === 'ruleset' && src.ruleSetId) {
      return (
        <button
          type="button"
          onClick={() =>
            onOpenRuleSetBrowser({
              ruleSetId: src.ruleSetId!,
              routeId,
              highlightLine: src.lineNumber,
            })
          }
          className="inline-flex items-center gap-0.5 text-left text-[var(--accent)] hover:underline"
          title="在规则集浏览器中定位"
        >
          <span className="truncate max-w-[110px]">{label}</span>
          <ExternalLink className="h-2.5 w-2.5 shrink-0" />
        </button>
      );
    }
    return <span className="text-[var(--text-muted)]">{label}</span>;
  };

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      {/* Group header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-3 py-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {isShadowed ? (
              overlap.accepted ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                  <CheckCircle2 className="h-3 w-3" />
                  有意为之
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warning)]/15 px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                  <AlertTriangle className="h-3 w-3" />
                  {overlap.important ? '重要 · 应拦截却被放行' : '上方规则先匹配'}
                </span>
              )
            ) : isRedundant ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                <Info className="h-3 w-3" />
                无害冗余
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                <Info className="h-3 w-3" />
                部分重叠
              </span>
            )}

            <span className="text-[var(--text-muted)]">上方分流：</span>
            <button
              type="button"
              onClick={() => onSelect({ kind: 'route', id: earlierRoute.id })}
              className="font-semibold text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
            >
              {earlierRoute.name}
            </button>
            <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              → {earlierExitName}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            「{lowerRoute.name}」（→ {lowerExitName}）中有{' '}
            {overlap.fullCount > 0 && (
              <strong className="text-[var(--text-primary)]">{overlap.fullCount} 条规则不会生效</strong>
            )}
            {overlap.fullCount > 0 && overlap.partialCount > 0 && '、'}
            {overlap.partialCount > 0 && (
              <strong className="text-[var(--text-primary)]">
                {overlap.partialCount} 条部分重叠
              </strong>
            )}
            。
          </p>
        </div>
      </div>

      {/* Entry table (fullSamples) */}
      {overlap.fullSamples.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/60 text-[10px] text-[var(--text-muted)]">
                <th className="w-7 px-2 py-1.5">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={toggleAll}
                    className="accent-[var(--accent)]"
                    aria-label="全选样本条目"
                  />
                </th>
                <th className="px-2 py-1.5 font-medium">条目</th>
                <th className="px-2 py-1.5 font-medium">本分流 ({lowerExitName})</th>
                <th className="px-2 py-1.5 font-medium">先匹配的规则 ({earlierExitName})</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {overlap.fullSamples.map((sample, idx) => {
                const checked = checkedKeys.has(idx);
                return (
                  <tr
                    key={`${sample.lowerRaw}:${idx}`}
                    className="hover:bg-[var(--bg-subtle)]/35"
                  >
                    <td className="px-2 py-1.5 align-top">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleRow(idx)}
                        className="accent-[var(--accent)]"
                      />
                    </td>
                    <td className="max-w-[140px] px-2 py-1.5 align-top font-mono text-[10px] text-[var(--text-primary)] break-all">
                      {sample.lowerRaw}
                    </td>
                    <td className="px-2 py-1.5 align-top">
                      <div>{renderSourceLink(sample.lowerSource, lowerRoute.id)}</div>
                    </td>
                    <td className="px-2 py-1.5 align-top">
                      <div>{renderSourceLink(sample.earlierSource, earlierRoute.id)}</div>
                      {sample.earlierRaw !== sample.lowerRaw && (
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)] break-all">
                          {sample.earlierRaw}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {overlap.fullCount > overlap.fullSamples.length && (
            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-app)]/40 px-3 py-1 text-[10px] text-[var(--text-muted)]">
              显示前 {overlap.fullSamples.length} 条，共 {overlap.fullCount} 条被遮挡。
            </div>
          )}
        </div>
      )}

      {/* Expandable partial samples */}
      {overlap.partialSamples.length > 0 && (
        <div className="border-t border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={() => setShowPartial((v) => !v)}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]/40 hover:text-[var(--text-primary)]"
          >
            {showPartial ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            查看部分重叠条目（{overlap.partialCount} 条）
          </button>
          {showPartial && (
            <div className="max-h-40 overflow-y-auto border-t border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)]">
              {overlap.partialSamples.map((s, idx) => (
                <div
                  key={`${s.lowerRaw}:p:${idx}`}
                  className="grid grid-cols-2 gap-2 px-3 py-1.5 text-[10px]"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[var(--text-primary)] break-all">
                      {s.lowerRaw}
                    </div>
                    {renderSourceLink(s.lowerSource, lowerRoute.id)}
                  </div>
                  <div className="min-w-0">
                    <div className="font-mono text-[var(--text-muted)] break-all">
                      {s.earlierRaw}
                    </div>
                    {renderSourceLink(s.earlierSource, earlierRoute.id)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Reverse-impact confirmation box for Action 1 */}
      {movePreview && (
        <div className="border-t border-[var(--warning)]/40 bg-[var(--warning)]/10 p-2.5 text-xs">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
            <div className="flex-1 space-y-2">
              <p className="text-[11px] leading-relaxed text-[var(--text-primary)]">
                {movePreview.reverseFullCount > 0 ? (
                  <>
                    移动后，「<strong>{earlierRoute.name}</strong>」有{' '}
                    <strong>{movePreview.reverseFullCount}</strong> 条会被「{lowerRoute.name}
                    」先匹配
                    {movePreview.reversePartialCount > 0
                      ? `（另有 ${movePreview.reversePartialCount} 条部分重叠）`
                      : ''}
                    。确认移动吗？
                  </>
                ) : (
                  <>
                    移动后，「<strong>{earlierRoute.name}</strong>」的每条规则仍有机会匹配
                    {movePreview.reversePartialCount > 0
                      ? `（有 ${movePreview.reversePartialCount} 条部分重叠）`
                      : ''}
                    。确认将「{lowerRoute.name}」移到上方吗？
                  </>
                )}
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleConfirmMoveAbove}
                  className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
                >
                  确认移到上方
                </button>
                <button
                  type="button"
                  onClick={() => setMovePreview(null)}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pin suggestion after clicking "这是预期的" */}
      {showPinHint && involvedRuleSets.length > 0 && (
        <div className="border-t border-[var(--accent)]/30 bg-[var(--accent-soft)]/50 px-3 py-2 text-[11px]">
          <div className="flex items-start gap-1.5">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <div className="flex-1">
              <p className="text-[var(--text-primary)]">
                锁定版本后不再自动更新。
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {involvedRuleSets.map((rs) => (
                  <button
                    key={rs.id}
                    type="button"
                    onClick={() =>
                      onOpenRuleSetBrowser({ ruleSetId: rs.id, routeId: lowerRoute.id })
                    }
                    className="inline-flex items-center gap-1 rounded border border-[var(--accent)]/40 bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                  >
                    <Lock className="h-2.5 w-2.5" />
                    去锁定 {rs.name}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3 Actions Footer */}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-app)]/40 px-3 py-2">
        <button
          type="button"
          onClick={handlePrepareMoveAbove}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          <ArrowUpToLine className="h-3 w-3" />
          移到它上面
        </button>

        {overlap.fullSamples.length > 0 && !overlap.sameExit && (
          <button
            type="button"
            disabled={checkedKeys.size === 0}
            onClick={handleAddException}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90 disabled:opacity-45"
          >
            <Split className="h-3 w-3" />
            添加例外（{checkedKeys.size}）
          </button>
        )}

        {isShadowed && (
          <button
            type="button"
            onClick={handleAcceptShadow}
            className={`ml-auto inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors ${
              overlap.accepted
                ? 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--text-primary)]/40 hover:text-[var(--text-primary)]'
            }`}
          >
            <Check className="h-3 w-3" />
            {overlap.accepted ? '恢复提醒' : '忽略提醒'}
          </button>
        )}
      </div>
    </div>
  );
};

// ---------- Main ConflictDetailPanel ----------

export const ConflictDetailPanel: React.FC<ConflictDetailPanelProps> = ({
  project,
  previewTarget,
  conflictRouteId,
  analysis,
  ruleSetCache,
  onSelect,
  onOpenRuleSetBrowser,
  onChangeProject,
}) => {
  const [filterRouteId, setFilterRouteId] = useState<string | null>(conflictRouteId);

  // Sync when conflictRouteId prop changes from parent
  React.useEffect(() => {
    setFilterRouteId(conflictRouteId);
  }, [conflictRouteId]);

  const routeById = useMemo(
    () => new Map(project.routes.map((r) => [r.id, r])),
    [project.routes],
  );

  const nonExceptionOverlaps = useMemo(() => {
    if (!analysis) return [];
    return analysis.overlaps.filter(
      (o) => !o.isException && !o.sameDefault && (o.fullCount > 0 || o.partialCount > 0),
    );
  }, [analysis]);

  const conflictedRouteIds = useMemo(() => {
    const seen = new Set<string>();
    for (const o of nonExceptionOverlaps) seen.add(o.lowerRouteId);
    return [...seen];
  }, [nonExceptionOverlaps]);

  const activeOverlaps = useMemo(() => {
    if (!filterRouteId) return nonExceptionOverlaps;
    return nonExceptionOverlaps.filter((o) => o.lowerRouteId === filterRouteId);
  }, [nonExceptionOverlaps, filterRouteId]);

  // Group by lowerRouteId -> ordered pairs by earlierRoute order
  const groupedByLower = useMemo(() => {
    const map = new Map<string, RoutePairOverlap[]>();
    for (const o of activeOverlaps) {
      const list = map.get(o.lowerRouteId) ?? [];
      list.push(o);
      map.set(o.lowerRouteId, list);
    }
    return [...map.entries()];
  }, [activeOverlaps]);

  if (!analysis) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-xs text-[var(--text-muted)]">
        正在检查规则重叠…
      </div>
    );
  }

  if (nonExceptionOverlaps.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--success)]/10 text-[var(--success)]">
          <CheckCircle2 className="h-5 w-5" />
        </div>
        <p className="text-xs font-medium text-[var(--text-primary)]">未发现规则重叠</p>
        <p className="mt-1 max-w-[240px] text-[11px] leading-relaxed text-[var(--text-muted)]">
          {previewTarget === 'shadowrocket' ? 'Shadowrocket' : 'Mihomo'} 已缓存规则无冲突。
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3 p-3.5">
      {/* Route filter header */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">
            {filterRouteId
              ? `冲突详情 · ${routeById.get(filterRouteId)?.name ?? '分流'}`
              : `全部冲突分流（${conflictedRouteIds.length}）`}
          </h3>
          <p className="text-[11px] text-[var(--text-muted)]">
            优先匹配靠前的规则，可调整顺序或添加例外。
          </p>
        </div>
        {conflictedRouteIds.length > 1 && (
          <select
            value={filterRouteId ?? '__ALL__'}
            onChange={(e) =>
              setFilterRouteId(e.target.value === '__ALL__' ? null : e.target.value)
            }
            className="max-w-[140px] shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            <option value="__ALL__">全部冲突 ({conflictedRouteIds.length})</option>
            {conflictedRouteIds.map((rid) => (
              <option key={rid} value={rid}>
                {routeById.get(rid)?.name ?? rid}
              </option>
            ))}
          </select>
        )}
      </div>

      {activeOverlaps.length === 0 ? (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-center text-xs text-[var(--text-muted)]">
          该分流当前没有重叠冲突。
          {filterRouteId && (
            <button
              type="button"
              onClick={() => setFilterRouteId(null)}
              className="ml-2 text-[var(--accent)] hover:underline"
            >
              查看全部冲突
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {groupedByLower.map(([lowerId, pairs]) => {
            const lowerRoute = routeById.get(lowerId);
            if (!lowerRoute) return null;
            return (
              <div key={lowerId} className="space-y-2.5">
                {!filterRouteId && (
                  <div className="flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => onSelect({ kind: 'route', id: lowerRoute.id })}
                      className="text-xs font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                    >
                      下方分流：{lowerRoute.name}
                    </button>
                    <span className="text-[11px] text-[var(--text-muted)]">
                      与上方 {pairs.length} 条分流重叠
                    </span>
                  </div>
                )}

                {pairs.map((overlap) => {
                  const earlierRoute = routeById.get(overlap.earlierRouteId);
                  if (!earlierRoute) return null;
                  return (
                    <OverlapGroupCard
                      key={`${overlap.lowerRouteId}:${overlap.earlierRouteId}`}
                      project={project}
                      previewTarget={previewTarget}
                      overlap={overlap}
                      lowerRoute={lowerRoute}
                      earlierRoute={earlierRoute}
                      ruleSetCache={ruleSetCache}
                      onSelect={onSelect}
                      onOpenRuleSetBrowser={onOpenRuleSetBrowser}
                      onChangeProject={onChangeProject}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
