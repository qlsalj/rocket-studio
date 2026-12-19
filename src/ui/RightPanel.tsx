import { displayNotice } from './displayLabels';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  FileCode2,
  Info,
  SlidersHorizontal,
  Undo2,
  Wrench,
  X,
} from 'lucide-react';
import type { AnalysisIssue, AnalysisResult } from '@shared/analysis/index';
import { convertWholeSubscription } from '@shared/model/wholeSubscription';
import { deletePolicy, setFinalExit, updateRoute } from '@shared/model/ops';
import type {
  CompileTarget,
  ExitRef,
  ModelFix,
  ModelIssue,
  ModelIssueSeverity,
  Project,
} from '@shared/model/types';
import { showToast, showUndoToast, type RuleSetCacheMap } from '@/lib/projectStore';
import { ConflictDetailPanel } from './ConflictDetailPanel';
import { InspectorPanel } from './InspectorPanel';
import { RuleSetBrowser } from './RuleSetBrowser';
import type { RightPaneTab, RuleSetBrowserTarget, SelectedObject } from './types';

export interface RightPanelProps {
  project: Project;
  secrets: Record<string, string>;
  previewTarget: CompileTarget;
  activeTab: RightPaneTab;
  onTabChange: (tab: RightPaneTab) => void;
  selected: SelectedObject;
  onSelect: (sel: SelectedObject) => void;
  conflictRouteId: string | null;
  browserTarget: RuleSetBrowserTarget;
  onOpenRuleSetBrowser: (target: RuleSetBrowserTarget) => void;
  modelIssues: ModelIssue[];
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  onRefreshRuleSet: (ruleSetId: string, force?: boolean) => Promise<void>;
  onRefreshSubscription?: (subId: string, urlOverride?: string) => Promise<void>;
  onCreateChainFromNode?: (subId: string, nodeName: string) => void;
  onOpenLandingSetup?: (initial?: import('@shared/model/types').NodeRef | null) => void;
  onAddRoute?: (exit?: ExitRef | null) => void;
  onSplitRoute?: (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => void;
  proxyTakeoverExit?: ExitRef | null;
  onSetProxyTakeover?: (exit: ExitRef | null) => void;
  onSetSecret: (key: string, value: string) => Promise<void>;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onRequestDeleteChain: () => void;
  onUndo?: () => void;
  onTesterQueryChange: (q: string) => void;
  draftMain?: Project;
  onClose?: () => void;
}

type CombinedIssue =
  | (ModelIssue & { source: 'model' })
  | (AnalysisIssue & { source: 'analysis' });

const CONFLICT_CODES = new Set([
  'RULE_SHADOWED',
  'RULE_REDUNDANT',
  'RULE_PARTIAL_OVERLAP',
  'ROUTE_UNREACHABLE',
]);

export const RightPanel: React.FC<RightPanelProps> = ({
  project,
  secrets,
  previewTarget,
  activeTab,
  onTabChange,
  selected,
  onSelect,
  conflictRouteId,
  browserTarget,
  onOpenRuleSetBrowser,
  modelIssues,
  analysis,
  ruleSetCache,
  onRefreshRuleSet,
  onRefreshSubscription,
  onCreateChainFromNode,
  onOpenLandingSetup,
  onAddRoute,
  onSplitRoute,
  proxyTakeoverExit,
  onSetProxyTakeover,
  onSetSecret,
  onChangeProject,
  onRequestDeleteChain,
  draftMain,
  onUndo,
  onTesterQueryChange,
  onClose,
}) => {
  const [effectiveConflictRouteId, setEffectiveConflictRouteId] = useState<string | null>(
    conflictRouteId,
  );

  useEffect(() => {
    setEffectiveConflictRouteId(conflictRouteId);
  }, [conflictRouteId]);

  // Combine modelIssues + analysis.issues cleanly
  const combinedIssues = useMemo<CombinedIssue[]>(() => {
    const out: CombinedIssue[] = [];
    const seen = new Set<string>();

    for (const issue of modelIssues) {
      // If analysis also reports ROUTE_UNREACHABLE for the same route, prefer analysis version
      if (
        issue.code === 'ROUTE_UNREACHABLE' &&
        analysis?.issues.some(
          (a) => a.code === 'ROUTE_UNREACHABLE' && a.ref.id === issue.ref.id,
        )
      ) {
        continue;
      }
      const key = `m:${issue.code}:${issue.ref.kind}:${issue.ref.id}:${displayNotice(issue.message)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...issue, source: 'model' });
    }

    for (const issue of analysis?.issues ?? []) {
      const key = `a:${issue.code}:${issue.ref.kind}:${issue.ref.id}:${displayNotice(issue.message)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...issue, source: 'analysis' });
    }

    return out;
  }, [modelIssues, analysis]);

  const groupedIssues = useMemo(() => {
    const errors: CombinedIssue[] = [];
    const warnings: CombinedIssue[] = [];
    const important: CombinedIssue[] = [];
    const infos: CombinedIssue[] = [];
    const suggestions: CombinedIssue[] = [];
    for (const issue of combinedIssues) {
      if (issue.fix?.action === 'REFERENCE_SUBSCRIPTION') suggestions.push(issue);
      else if ('accepted' in issue && issue.accepted) infos.push(issue);
      else if (issue.severity === 'error') errors.push(issue);
      else if ('important' in issue && issue.important) important.push(issue);
      else if (issue.severity === 'warning') warnings.push(issue);
      else infos.push(issue);
    }
    return { errors, important, warnings, infos, suggestions };
  }, [combinedIssues]);

  const activeConflictCount = useMemo(() => {
    if (!analysis) return 0;
    return analysis.overlaps.filter(
      (o) => !o.isException && !o.sameDefault && o.fullCount > 0 && !o.accepted,
    ).length;
  }, [analysis]);

  const issueBadgeCount = groupedIssues.important.length +
    groupedIssues.errors.filter((i) => !('accepted' in i && i.accepted)).length +
    groupedIssues.warnings.filter((i) => !('accepted' in i && i.accepted)).length;

  const handleApplyFix = (fix: ModelFix) => {
    if (fix.action === 'REFERENCE_SUBSCRIPTION') {
      const { targetId, subscriptionId } = fix;
      let converted = false;
      onChangeProject(p => {
        const next = convertWholeSubscription(p, targetId, subscriptionId);
        converted = next !== p;
        return next;
      });
      if (!converted) {
        showToast({ variant: 'info', message: '线路成员已变化，未转换' });
        return;
      }
      const message = '已改为引用整个订阅';
      if (onUndo) showUndoToast(message, onUndo);
      else showToast({ variant: 'success', message });
      return;
    }
    if (fix.action === 'REMOVE_POLICY') {
      if (draftMain?.policies.some(g => g.id === fix.targetId)) {
        showToast({ variant: 'info', message: '仅可在主配置中删除' });
        return;
      }
      onChangeProject((p) => deletePolicy(p, fix.targetId).project);
      showToast({ variant: 'success', message: '已移除空线路' });
      return;
    }
    if (fix.action === 'SET_FINAL_DIRECT') {
      onChangeProject((p) => setFinalExit(p, { kind: 'builtin', name: 'DIRECT' }));
      showToast({ variant: 'success', message: '「其他」已改为直连（DIRECT）' });
    }
  };

  const handleToggleAcceptedShadow = (issue: AnalysisIssue) => {
    if (issue.ref.kind !== 'route' || !issue.byRouteId) return;
    const lowerRouteId = issue.ref.id;
    const byRouteId = issue.byRouteId;
    const isAccepted = Boolean(issue.accepted);
    if (!isAccepted && !issue.fingerprint) return;

    onChangeProject((p) => {
      const targetRoute = p.routes.find((r) => r.id === lowerRouteId);
      if (!targetRoute) return p;
      const existing = targetRoute.acceptedShadows ?? [];
      if (isAccepted) {
        const remaining = existing.filter((a) => a.byRouteId !== byRouteId);
        return updateRoute(p, lowerRouteId, {
          acceptedShadows: remaining.length > 0 ? remaining : undefined,
        });
      }
      const filtered = existing.filter((a) => a.byRouteId !== byRouteId);
      return updateRoute(p, lowerRouteId, {
        acceptedShadows: [...filtered, { byRouteId, fingerprint: issue.fingerprint! }],
      });
    });

    showToast({
      variant: 'info',
      message: isAccepted ? '已恢复此项提醒' : '已标为「有意为之」',
    });
  };

  const handleJumpToIssue = (issue: CombinedIssue) => {
    if (issue.source === 'analysis' && CONFLICT_CODES.has(issue.code) && issue.ref.kind === 'route') {
      setEffectiveConflictRouteId(issue.ref.id);
      onSelect({ kind: 'route', id: issue.ref.id });
      onTabChange('conflicts');
      return;
    }

    if (issue.ref.kind === 'ruleset') {
      onOpenRuleSetBrowser({ ruleSetId: issue.ref.id });
      onTabChange('browser');
      return;
    }

    if (
      issue.source === 'analysis' &&
      issue.code === 'RULESET_UNSUPPORTED_LINES' &&
      issue.unsupportedRuleSets &&
      issue.unsupportedRuleSets.length > 0
    ) {
      onOpenRuleSetBrowser({ ruleSetId: issue.unsupportedRuleSets[0].ruleSetId });
      onTabChange('browser');
      return;
    }

    if (
      issue.ref.kind === 'subscription' ||
      issue.ref.kind === 'policy' ||
      issue.ref.kind === 'chain' ||
      issue.ref.kind === 'route'
    ) {
      onSelect({ kind: issue.ref.kind, id: issue.ref.id });
      onTabChange('inspector');
    }
  };

  const diagBadgeCount = issueBadgeCount;
  const isDiagnosticsTab = activeTab === 'issues' || activeTab === 'conflicts';

  const tabs: {
    id: RightPaneTab;
    label: string;
    icon: React.ReactNode;
    active: boolean;
    badge?: number;
    badgeTone?: 'danger' | 'warning';
  }[] = [
    {
      id: 'inspector',
      label: '属性',
      icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
      active: activeTab === 'inspector',
    },
    {
      id: 'issues',
      label: '诊断',
      icon: <AlertCircle className="h-3.5 w-3.5" />,
      active: isDiagnosticsTab,
      badge: diagBadgeCount > 0 ? diagBadgeCount : undefined,
      badgeTone: groupedIssues.errors.length > 0 ? 'danger' : 'warning',
    },
    ...(activeTab === 'browser'
      ? [
          {
            id: 'browser' as const,
            label: '规则集',
            icon: <FileCode2 className="h-3.5 w-3.5" />,
            active: true,
          },
        ]
      : []),
  ];

  const renderIssueSection = (
    severity: ModelIssueSeverity,
    title: string,
    items: CombinedIssue[],
  ) => {
    if (items.length === 0) return null;

    const icon =
      severity === 'error' ? (
        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
      ) : severity === 'warning' ? (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
      ) : (
        <Info className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
      );

    const headerColor =
      severity === 'error'
        ? 'text-[var(--danger)]'
        : severity === 'warning'
          ? 'text-[var(--warning)]'
          : 'text-[var(--text-muted)]';

    return (
      <div className="space-y-1.5">
        <div className={`flex items-center justify-between text-[11px] font-semibold ${headerColor}`}>
          <span>
            {title}（{items.length}）
          </span>
        </div>
        <div className="space-y-1.5">
          {items.map((issue, idx) => (
            <div
              key={`${issue.code}:${issue.ref.kind}:${issue.ref.id}:${idx}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 transition-colors hover:border-[var(--accent)]/50"
            >
              <div className="flex items-start gap-2">
                <div className="mt-0.5">{icon}</div>
                <button
                  type="button"
                  onClick={() => handleJumpToIssue(issue)}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="text-xs leading-snug text-[var(--text-primary)]">
                    {displayNotice(issue.message)}
                  </div>
                  {issue.source === 'analysis' &&
                    issue.code === 'RULESET_UNSUPPORTED_LINES' &&
                    issue.unsupportedRuleSets &&
                    issue.unsupportedRuleSets.length > 1 && (
                      <div className="mt-1 text-[11px] leading-snug text-[var(--text-muted)]">
                        涉及：
                        {issue.unsupportedRuleSets
                          .slice(0, 4)
                          .map((r) => `${r.ruleSetName} (${r.count})`)
                          .join('、')}
                        {issue.unsupportedRuleSets.length > 4
                          ? ` 等 ${issue.unsupportedRuleSets.length} 个`
                          : ''}
                      </div>
                    )}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                    {issue.target && (
                      <span className="rounded bg-[var(--bg-subtle)] px-1 py-0.5">
                        仅 {issue.target === 'shadowrocket' ? 'Shadowrocket' : 'Mihomo'}
                      </span>
                    )}
                    <span className="text-[var(--accent)]">点击定位 →</span>
                  </div>
                </button>
                {issue.source === 'analysis' &&
                  issue.code === 'RULE_SHADOWED' &&
                  issue.ref.kind === 'route' &&
                  issue.byRouteId &&
                  (issue.accepted || issue.fingerprint) && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleAcceptedShadow(issue);
                      }}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                        issue.accepted
                          ? 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]'
                      }`}
                      title={issue.accepted ? '恢复这条规则的提醒' : '忽略这条提醒，规则和顺序不变'}
                    >
                      {issue.accepted ? (
                        <>
                          <Undo2 className="h-3 w-3" />
                          恢复提醒
                        </>
                      ) : (
                        <>
                          <Check className="h-3 w-3" />
                          忽略提醒
                        </>
                      )}
                    </button>
                  )}
                {issue.fix && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleApplyFix(issue.fix!);
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                    title={displayNotice(issue.fix.label)}
                  >
                    <Wrench className="h-3 w-3" />
                    {issue.fix.action === 'REFERENCE_SUBSCRIPTION' ? issue.fix.label : '修复'}
                  </button>
                )}
              </div>
              {issue.code === 'ROUTE_NAME_MISMATCH' && issue.suggestedName && (
                <div className="mt-2 space-y-1.5 pl-5 text-[11px]">
                  <div className="break-words text-[var(--text-secondary)]">{issue.members?.join('、')}</div>
                  <div className="text-[var(--text-muted)]">建议名称 · {issue.suggestedName}</div>
                  <div className="flex gap-3 font-medium text-[var(--accent)]">
                    <button type="button" onClick={() => {
                      const name = issue.suggestedName!;
                      onChangeProject(p => updateRoute(p, issue.ref.id, { name }));
                      if (onUndo) showUndoToast(`已改名为「${name}」`, onUndo);
                    }}>改名</button>
                    {onSplitRoute && <button type="button" onClick={() => {
                      onSplitRoute({ parentRouteId: issue.ref.id });
                    }}>拆分</button>}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <aside id="editor-right-pane" className="isolate flex h-full w-[300px] shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      {/* Compact tab bar (3 core tabs + dynamic ruleset view + close button) */}
      <div
        role="tablist"
        aria-label="右栏功能切换"
        className="flex shrink-0 items-center border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 pt-1"
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.active}
            onClick={() => onTabChange(tab.id)}
            className={`relative flex flex-1 items-center justify-center gap-1 rounded-t-md px-1.5 py-2 text-[11px] font-medium transition-colors ${
              tab.active
                ? 'text-[var(--accent)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            {tab.icon}
            <span className="truncate">{tab.label}</span>
            {tab.badge !== undefined && (
              <span
                className={`rounded-full px-1.5 py-0 text-[9px] font-semibold leading-4 text-white ${
                  tab.badgeTone === 'danger' ? 'bg-[var(--danger)]' : 'bg-[var(--warning)]'
                }`}
              >
                {tab.badge > 99 ? '99+' : tab.badge}
              </span>
            )}
            {tab.active && (
              <span className="absolute bottom-0 left-2 right-2 h-0.5 rounded-full bg-[var(--accent)]" />
            )}
          </button>
        ))}
        {onClose && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            title="关闭右栏"
            aria-label="关闭右栏"
            className="mb-0.5 ml-0.5 shrink-0 rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-hidden">
        {activeTab === 'inspector' && (
          <div className="h-full overflow-y-auto">
            <InspectorPanel
              draftMain={draftMain}
              project={project}
              secrets={secrets}
              selected={selected}
              onSelect={onSelect}
              onSetSecret={onSetSecret}
              onRefreshSubscription={onRefreshSubscription}
              onRefreshRuleSet={onRefreshRuleSet}
              onCreateChainFromNode={onCreateChainFromNode}
              onOpenLandingSetup={onOpenLandingSetup}
              onAddRoute={onAddRoute}
              onSplitRoute={onSplitRoute}
              proxyTakeoverExit={proxyTakeoverExit}
              onSetProxyTakeover={onSetProxyTakeover}
              onChangeProject={onChangeProject}
              onRequestDeleteChain={onRequestDeleteChain}
              onUndo={onUndo}
              onOpenRuleSetBrowser={(target) => {
                onOpenRuleSetBrowser(target);
                if (target) onTabChange('browser');
              }}
            />
          </div>
        )}

        {isDiagnosticsTab && (
          <div className="flex h-full flex-col overflow-hidden">
            {(activeConflictCount > 0 || activeTab === 'conflicts') && (
              <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => onTabChange('issues')}
                  className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                    activeTab === 'issues'
                      ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  配置检查{issueBadgeCount > 0 ? ` (${issueBadgeCount})` : ''}
                </button>
                <button
                  type="button"
                  onClick={() => onTabChange('conflicts')}
                  className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                    activeTab === 'conflicts'
                      ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  规则重叠{activeConflictCount > 0 ? ` (${activeConflictCount})` : ''}
                </button>
              </div>
            )}

            {activeTab === 'conflicts' ? (
              <div className="flex-1 overflow-y-auto">
                <ConflictDetailPanel
                  project={project}
                  previewTarget={previewTarget}
                  conflictRouteId={effectiveConflictRouteId}
                  analysis={analysis}
                  ruleSetCache={ruleSetCache}
                  onSelect={(sel) => {
                    onSelect(sel);
                    if (sel) onTabChange('inspector');
                  }}
                  onOpenRuleSetBrowser={(target) => {
                    onOpenRuleSetBrowser(target);
                    if (target) onTabChange('browser');
                  }}
                  onChangeProject={onChangeProject}
                />
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-3.5">
                {combinedIssues.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                    <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--success)]/10 text-[var(--success)]">
                      <CheckCircle2 className="h-5 w-5" />
                    </div>
                    <p className="text-xs font-medium text-[var(--text-primary)]">
                      当前配置没有发现问题
                    </p>
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                      配置和规则检查通过。
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {renderIssueSection('error', '错误', groupedIssues.errors)}
                    {renderIssueSection('error', '重要', groupedIssues.important)}
                    {renderIssueSection('warning', '警告', groupedIssues.warnings)}
                    {renderIssueSection('info', '建议', groupedIssues.suggestions)}
                    {groupedIssues.infos.length > 0 && <details>
                      <summary className="cursor-pointer text-xs text-[var(--text-muted)]">提示（{groupedIssues.infos.length}）</summary>
                      {renderIssueSection('info', '提示', groupedIssues.infos)}
                    </details>}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'browser' && (
          <RuleSetBrowser
            project={project}
            previewTarget={previewTarget}
            browserTarget={browserTarget}
            onOpenRuleSetBrowser={onOpenRuleSetBrowser}
            analysis={analysis}
            ruleSetCache={ruleSetCache}
            onRefreshRuleSet={onRefreshRuleSet}
            onChangeProject={onChangeProject}
            onSelect={(sel) => {
              onSelect(sel);
              if (sel) onTabChange('inspector');
            }}
            onTesterQueryChange={onTesterQueryChange}
            onTabChange={onTabChange}
          />
        )}
      </div>
    </aside>
  );
};
