import { formatAppDate } from '@/lib/display';
import { builtinLineLabels, displayLineName } from './displayLabels';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckSquare,
  Copy,
  FileCode2,
  FlaskConical,
  GitCommitHorizontal,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Split,
  Unlock,
  X,
} from 'lucide-react';
import {
  getRuleSetBrowserEntries,
  type AnalysisResult,
  type RuleSetBrowserEntry,
  type RuleSetEntryStatusKind,
} from '@shared/analysis/index';
import { resolveExitRefName } from '@shared/compile/names';
import { findCatalogById, findCatalogByUrl } from '@shared/compile/rulesets';
import { addRouteException, upsertRuleSetEntry } from '@shared/model/ops';
import type {
  CompileTarget,
  ExitRef,
  Project,
  RouteMatch,
  RuleSetEntry,
  RuleType,
} from '@shared/model/types';
import { showToast, type RuleSetCacheMap } from '@/lib/projectStore';
import { githubResolveCommit, redactUrl, toTauriCommandError } from '@/lib/tauri';
import type { RightPaneTab, RuleSetBrowserTarget, SelectedObject } from './types';

export interface RuleSetBrowserProps {
  project: Project;
  previewTarget: CompileTarget;
  browserTarget: RuleSetBrowserTarget;
  onOpenRuleSetBrowser: (target: RuleSetBrowserTarget) => void;
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  onRefreshRuleSet: (ruleSetId: string, force?: boolean) => Promise<void>;
  onChangeProject: (updater: (p: Project) => Project) => void;
  onSelect: (sel: SelectedObject) => void;
  onTesterQueryChange: (q: string) => void;
  onTabChange: (tab: RightPaneTab) => void;
}

const ROW_HEIGHT = 32;
const OVERSCAN = 10;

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

interface ParsedGitHubCoords {
  owner: string;
  repo: string;
  ref: string;
  path: string;
}

function parsePinTargetUrl(url?: string): ParsedGitHubCoords | null {
  if (!url) return null;
  const trimmed = url.trim();
  const rawMatch = trimmed.match(
    /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+)$/,
  );
  if (rawMatch) {
    return {
      owner: rawMatch[1],
      repo: rawMatch[2],
      ref: rawMatch[3],
      path: rawMatch[4],
    };
  }
  const jsdMatch = trimmed.match(
    /^https:\/\/(?:cdn|fastly)\.jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)$/,
  );
  if (jsdMatch) {
    return {
      owner: jsdMatch[1],
      repo: jsdMatch[2],
      ref: jsdMatch[3],
      path: jsdMatch[4],
    };
  }
  return null;
}

function replaceUrlRefWithSha(url: string, sha: string): string {
  const trimmed = url.trim();
  const rawMatch = trimmed.match(
    /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)(?:refs\/heads\/)?[^/]+(\/.+)$/,
  );
  if (rawMatch) return `${rawMatch[1]}${sha}${rawMatch[2]}`;
  const jsdMatch = trimmed.match(
    /^(https:\/\/(?:cdn|fastly)\.jsdelivr\.net\/gh\/[^/]+\/[^/@]+)@[^/]+(\/.+)$/,
  );
  if (jsdMatch) return `${jsdMatch[1]}@${sha}${jsdMatch[2]}`;
  return trimmed;
}

function resolveDisplayUrl(rs: RuleSetEntry, target: CompileTarget): string {
  if (target === 'mihomo') {
    return rs.mihomo?.url ?? rs.shadowrocketUrl ?? '';
  }
  return rs.shadowrocketUrl ?? rs.mihomo?.url ?? '';
}

function lookupCacheEntry(rs: RuleSetEntry, target: CompileTarget, cache: RuleSetCacheMap) {
  const keys = [
    rs.id,
    resolveDisplayUrl(rs, target),
    rs.shadowrocketUrl,
    rs.mihomo?.url,
    rs.pin?.originalShadowrocketUrl,
    rs.pin?.originalMihomoUrl,
  ];
  for (const k of keys) {
    if (!k) continue;
    if (cache[k]) return cache[k];
  }
  return undefined;
}

function deriveSampleQueryFromEntry(entry: RuleSetBrowserEntry): string {
  const typeUpper = entry.type.toUpperCase();
  const val = entry.value.trim();
  if (typeUpper === 'DOMAIN' || typeUpper === 'DOMAIN-SUFFIX') {
    return val.replace(/^\+?\./, '');
  }
  if (typeUpper === 'DOMAIN-WILDCARD') {
    return val.replace(/^\*+\.?/, 'www.').replace(/\*/g, 'test');
  }
  if (typeUpper === 'DOMAIN-KEYWORD') {
    return val.includes('.') ? val : `${val}.com`;
  }
  if (typeUpper === 'IP-CIDR' || typeUpper === 'IP-CIDR6') {
    return val.split('/')[0] ?? val;
  }
  return val;
}

function entryToRouteMatch(entry: RuleSetBrowserEntry): RouteMatch | null {
  const typeUpper = entry.type.toUpperCase();
  if (!VALID_RULE_TYPES.has(typeUpper)) return null;
  return {
    kind: 'rule',
    type: typeUpper as RuleType,
    value: entry.value,
  };
}

interface ExitOption {
  key: string;
  label: string;
  group: string;
  ref: ExitRef;
}

export const RuleSetBrowser: React.FC<RuleSetBrowserProps> = ({
  project,
  previewTarget,
  browserTarget,
  onOpenRuleSetBrowser,
  analysis,
  ruleSetCache,
  onRefreshRuleSet,
  onChangeProject,
  onSelect,
  onTesterQueryChange,
  onTabChange,
}) => {
  const ruleSets = project.settings.ruleSets;
  const activeRuleSetId = browserTarget?.ruleSetId ?? ruleSets[0]?.id ?? null;
  const activeRuleSet = useMemo(
    () => ruleSets.find((r) => r.id === activeRuleSetId) ?? null,
    [ruleSets, activeRuleSetId],
  );

  // Routes referencing this ruleset (used for status attribution & addRouteException parent)
  const referencingRoutes = useMemo(() => {
    if (!activeRuleSet) return [];
    return project.routes.filter((r) =>
      r.matches.some((m) => m.kind === 'ruleset' && m.ruleSetId === activeRuleSet.id),
    );
  }, [project.routes, activeRuleSet]);

  const [selectedRouteId, setSelectedRouteId] = useState<string>(
    browserTarget?.routeId ?? referencingRoutes[0]?.id ?? '',
  );

  useEffect(() => {
    if (browserTarget?.routeId) {
      setSelectedRouteId(browserTarget.routeId);
    } else if (!referencingRoutes.some((r) => r.id === selectedRouteId)) {
      setSelectedRouteId(referencingRoutes[0]?.id ?? '');
    }
  }, [browserTarget?.routeId, referencingRoutes, selectedRouteId]);

  const activeRouteId =
    selectedRouteId && project.routes.some((r) => r.id === selectedRouteId)
      ? selectedRouteId
      : referencingRoutes[0]?.id ?? '';

  // Filters & search
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'all' | RuleSetEntryStatusKind>('all');

  // Async action states
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  // Selection state (keyed by lineNumber)
  const [selectedLines, setSelectedLines] = useState<Set<number>>(new Set());
  const [lastClickedIdx, setLastClickedIdx] = useState<number | null>(null);

  // Exit picker state (for bulk "改走…" or single-row "改走…")
  const [redirectEntries, setRedirectEntries] = useState<RuleSetBrowserEntry[] | null>(null);

  // Right-click context menu
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: RuleSetBrowserEntry;
  } | null>(null);

  // Virtualization state
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);
  const mountedRef = useRef(true);
  const projectRef = useRef(project);
  projectRef.current = project;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Clear selection when switching ruleset
  useEffect(() => {
    setSelectedLines(new Set());
    setLastClickedIdx(null);
    setRedirectEntries(null);
    setContextMenu(null);
    setRefreshError(null);
  }, [activeRuleSetId]);

  // Reset Shift-click anchor whenever the filtered list changes to avoid out-of-bounds indices
  useEffect(() => {
    setLastClickedIdx(null);
  }, [searchQuery, typeFilter, statusFilter]);

  // Close context menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('click', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  // Measure virtualized scroll viewport via ResizeObserver
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const update = () => setViewportHeight(Math.max(160, el.clientHeight));
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeRuleSetId]);

  const cacheEntry = useMemo(
    () => (activeRuleSet ? lookupCacheEntry(activeRuleSet, previewTarget, ruleSetCache) : undefined),
    [activeRuleSet, previewTarget, ruleSetCache],
  );

  const fallbackAnalysis = useMemo<AnalysisResult>(
    () => ({
      target: previewTarget,
      issues: [],
      overlaps: [],
      ruleSets: {},
      entryStatuses: {},
      totalAnalyzedEntries: 0,
    }),
    [previewTarget],
  );

  const browserData = useMemo(() => {
    if (!activeRuleSet || !cacheEntry || cacheEntry.error || cacheEntry.text === undefined) {
      return null;
    }
    return getRuleSetBrowserEntries(
      analysis ?? fallbackAnalysis,
      project,
      activeRouteId,
      activeRuleSet.id,
      cacheEntry.text,
      previewTarget,
    );
  }, [activeRuleSet, cacheEntry, analysis, fallbackAnalysis, project, activeRouteId, previewTarget]);

  const availableTypes = useMemo(() => {
    if (!browserData) return [] as string[];
    const set = new Set<string>();
    for (let i = 0; i < browserData.entries.length; i += 1) {
      set.add(browserData.entries[i].type);
    }
    return [...set].sort();
  }, [browserData]);

  const filteredEntries = useMemo(() => {
    if (!browserData) return [] as RuleSetBrowserEntry[];
    const q = searchQuery.trim().toLowerCase();
    const list = browserData.entries;
    if (!q && typeFilter === 'ALL' && statusFilter === 'all') {
      return list;
    }
    const out: RuleSetBrowserEntry[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const e = list[i];
      if (statusFilter !== 'all' && e.status !== statusFilter) continue;
      if (typeFilter !== 'ALL' && e.type !== typeFilter) continue;
      if (
        q &&
        !e.value.toLowerCase().includes(q) &&
        !e.raw.toLowerCase().includes(q) &&
        !(e.byRouteName && e.byRouteName.toLowerCase().includes(q))
      ) {
        continue;
      }
      out.push(e);
    }
    return out;
  }, [browserData, searchQuery, typeFilter, statusFilter]);

  // Auto-scroll to highlighted line when browserTarget.highlightLine changes
  useEffect(() => {
    if (!browserTarget?.highlightLine || filteredEntries.length === 0) return;
    const idx = filteredEntries.findIndex((e) => e.lineNumber === browserTarget.highlightLine);
    if (idx < 0) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const targetTop = Math.max(0, idx * ROW_HEIGHT - viewportHeight / 2 + ROW_HEIGHT / 2);
    el.scrollTop = targetTop;
    setScrollTop(targetTop);
  }, [browserTarget?.highlightLine, browserTarget?.ruleSetId, filteredEntries, viewportHeight]);

  // Exit picker options
  const exitOptions = useMemo<ExitOption[]>(() => {
    const opts: ExitOption[] = [];
    for (const c of project.chains) {
      opts.push({
        key: `chain:${c.id}`,
        label: c.name,
        group: '中转线路',
        ref: { kind: 'chain', chainId: c.id },
      });
    }
    for (const p of project.policies) {
      opts.push({
        key: `policy:${p.id}`,
        label: `${p.name}（${POLICY_TYPE_LABEL[p.type]}）`,
        group: '组合线路',
        ref: { kind: 'policy', policyId: p.id },
      });
    }
    opts.push({
      key: 'builtin:DIRECT',
      label: builtinLineLabels.DIRECT,
      group: '内置',
      ref: { kind: 'builtin', name: 'DIRECT' },
    });
    opts.push({
      key: 'builtin:REJECT',
      label: builtinLineLabels.REJECT,
      group: '内置',
      ref: { kind: 'builtin', name: 'REJECT' },
    });
    opts.push({
      key: 'builtin:PROXY',
      label: builtinLineLabels.PROXY,
      group: '内置',
      ref: { kind: 'builtin', name: 'PROXY' },
    });
    return opts;
  }, [project.chains, project.policies]);

  const handleRefresh = async () => {
    if (!activeRuleSet) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await onRefreshRuleSet(activeRuleSet.id, true);
    } catch (err) {
      const e = toTauriCommandError(err);
      setRefreshError(e.message);
    } finally {
      setRefreshing(false);
    }
  };

  const displayUrl = activeRuleSet ? resolveDisplayUrl(activeRuleSet, previewTarget) : '';
  const catalogMatch = useMemo(() => {
    if (!activeRuleSet) return undefined;
    return (
      findCatalogById(activeRuleSet.id) ??
      (displayUrl ? findCatalogByUrl(displayUrl) : undefined)
    );
  }, [activeRuleSet, displayUrl]);

  const pinCoords = useMemo(() => {
    if (!activeRuleSet) return null;
    return (
      parsePinTargetUrl(activeRuleSet.pin?.originalShadowrocketUrl ?? activeRuleSet.shadowrocketUrl) ??
      parsePinTargetUrl(activeRuleSet.pin?.originalMihomoUrl ?? activeRuleSet.mihomo?.url)
    );
  }, [activeRuleSet]);

  const repoLabel =
    catalogMatch?.repo ?? (pinCoords ? `${pinCoords.owner}/${pinCoords.repo}` : undefined);

  const handlePinVersion = async () => {
    if (!activeRuleSet || !pinCoords) {
      showToast({
        variant: 'warning',
        message: '只有来自 raw.githubusercontent.com 或 jsdelivr.net/gh 的规则集才能锁定版本',
      });
      return;
    }

    const startedProjectId = projectRef.current.id;
    const targetRuleSetId = activeRuleSet.id;
    const targetRuleSetName = activeRuleSet.name;

    setPinning(true);
    try {
      const { sha } = await githubResolveCommit(pinCoords);
      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      let pinned = false;
      onChangeProject((p) => {
        if (p.id !== startedProjectId) return p;
        const liveRs = p.settings.ruleSets.find((r) => r.id === targetRuleSetId);
        if (!liveRs) return p;
        const origSr = liveRs.pin?.originalShadowrocketUrl ?? liveRs.shadowrocketUrl;
        const origMh = liveRs.pin?.originalMihomoUrl ?? liveRs.mihomo?.url;
        const updated: RuleSetEntry = {
          ...liveRs,
          shadowrocketUrl: origSr ? replaceUrlRefWithSha(origSr, sha) : liveRs.shadowrocketUrl,
          ...(liveRs.mihomo
            ? {
                mihomo: {
                  ...liveRs.mihomo,
                  url: origMh ? replaceUrlRefWithSha(origMh, sha) : liveRs.mihomo.url,
                },
              }
            : {}),
          pin: {
            ref: sha,
            pinnedAt: new Date().toISOString(),
            originalShadowrocketUrl: origSr,
            originalMihomoUrl: origMh,
          },
        };
        pinned = true;
        return upsertRuleSetEntry(p, updated);
      });
      if (pinned) {
        showToast({
          variant: 'success',
          message: `已将「${targetRuleSetName}」锁定在版本 ${sha.slice(0, 7)}`,
        });
      }
    } catch (err) {
      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;
      const e = toTauriCommandError(err);
      showToast({ variant: 'error', message: `锁定版本失败：${e.message}` });
    } finally {
      if (mountedRef.current) {
        setPinning(false);
      }
    }
  };

  const handleUnpin = () => {
    if (!activeRuleSet?.pin) return;
    const targetRuleSetId = activeRuleSet.id;
    const targetRuleSetName = activeRuleSet.name;
    onChangeProject((p) => {
      const liveRs = p.settings.ruleSets.find((r) => r.id === targetRuleSetId);
      if (!liveRs?.pin) return p;
      const updated: RuleSetEntry = {
        ...liveRs,
        shadowrocketUrl: liveRs.pin.originalShadowrocketUrl ?? liveRs.shadowrocketUrl,
        ...(liveRs.mihomo
          ? {
              mihomo: {
                ...liveRs.mihomo,
                url: liveRs.pin.originalMihomoUrl ?? liveRs.mihomo.url,
              },
            }
          : {}),
        pin: undefined,
      };
      return upsertRuleSetEntry(p, updated);
    });
    showToast({ variant: 'info', message: `已解除「${targetRuleSetName}」的版本锁定` });
  };

  const handleCopyUrl = async () => {
    if (!displayUrl) return;
    try {
      await navigator.clipboard.writeText(displayUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1600);
    } catch {
      showToast({ variant: 'error', message: '复制链接失败' });
    }
  };

  const handleCopyEntry = async (entry: RuleSetBrowserEntry) => {
    try {
      await navigator.clipboard.writeText(entry.raw);
      showToast({ variant: 'success', message: `已复制：${entry.raw}` });
    } catch {
      showToast({ variant: 'error', message: '复制规则失败' });
    }
  };

  const handleTestEntry = (entry: RuleSetBrowserEntry) => {
    const sample = deriveSampleQueryFromEntry(entry);
    onTesterQueryChange(sample);
    onTabChange('tester');
  };

  const handleRowClick = (idx: number, entry: RuleSetBrowserEntry, e: React.MouseEvent) => {
    if (e.shiftKey && lastClickedIdx !== null && filteredEntries.length > 0) {
      const start = Math.max(0, Math.min(lastClickedIdx, idx));
      const end = Math.min(filteredEntries.length - 1, Math.max(lastClickedIdx, idx));
      setSelectedLines((prev) => {
        const next = new Set(prev);
        for (let i = start; i <= end; i += 1) {
          const item = filteredEntries[i];
          if (item) next.add(item.lineNumber);
        }
        return next;
      });
    } else {
      setSelectedLines((prev) => {
        const next = new Set(prev);
        if (next.has(entry.lineNumber)) next.delete(entry.lineNumber);
        else next.add(entry.lineNumber);
        return next;
      });
      setLastClickedIdx(idx);
    }
  };

  const handleSelectAllFiltered = () => {
    const next = new Set<number>();
    for (let i = 0; i < filteredEntries.length; i += 1) {
      if (filteredEntries[i].status !== 'unsupported') {
        next.add(filteredEntries[i].lineNumber);
      }
    }
    setSelectedLines(next);
  };

  const handleApplyRedirect = (target: ExitRef) => {
    if (!redirectEntries || redirectEntries.length === 0) return;
    if (!activeRouteId) {
      showToast({
        variant: 'warning',
        message: '请先将规则集添加到分流。',
      });
      setRedirectEntries(null);
      return;
    }

    const matches: RouteMatch[] = [];
    for (const entry of redirectEntries) {
      const m = entryToRouteMatch(entry);
      if (m) matches.push(m);
    }

    if (matches.length === 0) {
      showToast({ variant: 'warning', message: '所选规则不支持单独更换线路。' });
      setRedirectEntries(null);
      return;
    }

    const exitName = resolveExitRefName(project, target) ?? '新线路';
    onChangeProject((p) =>
      addRouteException(p, {
        parentRouteId: activeRouteId,
        matches,
        target,
      }),
    );
    setRedirectEntries(null);
    setSelectedLines(new Set());
    showToast({
      variant: 'success',
      message: `已将 ${matches.length} 条规则拆为例外，改走「${exitName}」`,
    });
  };

  // Virtualized slice bounds
  const totalHeight = filteredEntries.length * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(
    filteredEntries.length,
    Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN,
  );
  const visibleSlice = filteredEntries.slice(startIndex, endIndex);

  if (ruleSets.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-[var(--text-muted)]">
          <FileCode2 className="h-5 w-5" />
        </div>
        <p className="text-xs font-medium text-[var(--text-primary)]">还没有添加规则集</p>
        <p className="mt-1 max-w-[230px] text-[11px] leading-relaxed text-[var(--text-muted)]">
          添加规则集后可搜索规则、批量更换线路。
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      {/* Header */}
      <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex items-center justify-between gap-2">
          <select
            value={activeRuleSet?.id ?? ''}
            onChange={(e) =>
              onOpenRuleSetBrowser({ ruleSetId: e.target.value })
            }
            className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-xs font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {ruleSets.map((rs) => (
              <option key={rs.id} value={rs.id}>
                {rs.name}
              </option>
            ))}
          </select>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={refreshing || !activeRuleSet}
              onClick={() => void handleRefresh()}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
              title="重新下载规则集"
            >
              {refreshing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              刷新
            </button>

            {activeRuleSet?.pin ? (
              <button
                type="button"
                onClick={handleUnpin}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90"
                title={`已锁定到 ${activeRuleSet.pin.ref}，点击解除锁定`}
              >
                <Unlock className="h-3 w-3" />
                解锁
              </button>
            ) : (
              <button
                type="button"
                disabled={pinning || !pinCoords}
                onClick={() => void handlePinVersion()}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-45"
                title={
                  pinCoords
                    ? '固定使用当前最新版本。解锁后才能跟随规则集更新。'
                    : '仅支持 GitHub / jsDelivr 链接锁定'
                }
              >
                {pinning ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Lock className="h-3 w-3" />
                )}
                锁定版本
              </button>
            )}
          </div>
        </div>

        {/* Metadata row: URL, repo, fetchedAt, pin badge */}
        {activeRuleSet && (
          <div className="space-y-1">
            {displayUrl && (
              <div className="flex items-center gap-1.5 rounded bg-[var(--bg-subtle)]/70 px-2 py-1">
                <span
                  className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--text-muted)]"
                  title={redactUrl(displayUrl)}
                >
                  {redactUrl(displayUrl)}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyUrl()}
                  className="shrink-0 text-[var(--text-muted)] hover:text-[var(--accent)]"
                  title="复制规则集链接"
                >
                  {copiedUrl ? (
                    <Check className="h-3 w-3 text-[var(--success)]" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-[var(--text-muted)]">
              {repoLabel && <span>仓库：{repoLabel}</span>}
              {browserData && <span>行数：{browserData.counts.total.toLocaleString()}</span>}
              {cacheEntry?.fetchedAt && (
                <span>上次更新：{formatAppDate(cacheEntry.fetchedAt, { time: true })}</span>
              )}
              {activeRuleSet.pin && (
                <span className="inline-flex items-center gap-0.5 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
                  <GitCommitHorizontal className="h-2.5 w-2.5" />
                  {activeRuleSet.pin.ref.slice(0, 7)}
                </span>
              )}
            </div>

            {/* Route context selector if used by multiple routes */}
            {referencingRoutes.length > 1 && (
              <div className="flex items-center gap-1.5 pt-0.5 text-[11px]">
                <span className="text-[var(--text-muted)]">查看分流视角：</span>
                <select
                  value={activeRouteId}
                  onChange={(e) => setSelectedRouteId(e.target.value)}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                >
                  {referencingRoutes.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Stats + Filter toolbar */}
      {browserData && (
        <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-3 py-2">
          {/* Top stats bar */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-muted)]">
            <span>
              共 <strong className="text-[var(--text-primary)]">{browserData.counts.total.toLocaleString()}</strong> 条
            </span>
            <span>·</span>
            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'effective' ? 'all' : 'effective')}
              className={
                statusFilter === 'effective'
                  ? 'font-semibold text-[var(--success)] underline'
                  : 'hover:text-[var(--text-primary)]'
              }
            >
              生效 {browserData.counts.effective.toLocaleString()}
            </button>
            <span>·</span>
            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'shadowed' ? 'all' : 'shadowed')}
              className={
                statusFilter === 'shadowed'
                  ? 'font-semibold text-[var(--warning)] underline'
                  : 'hover:text-[var(--text-primary)]'
              }
            >
              被先匹配 {browserData.counts.shadowed.toLocaleString()}
            </button>
            <span>·</span>
            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'exception' ? 'all' : 'exception')}
              className={
                statusFilter === 'exception'
                  ? 'font-semibold text-[var(--accent)] underline'
                  : 'hover:text-[var(--text-primary)]'
              }
            >
              例外 {browserData.counts.exception.toLocaleString()}
            </button>
            <span>·</span>
            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'unsupported' ? 'all' : 'unsupported')}
              className={
                statusFilter === 'unsupported'
                  ? 'font-semibold text-[var(--text-primary)] underline'
                  : 'hover:text-[var(--text-primary)]'
              }
            >
              不支持 {browserData.counts.unsupported.toLocaleString()}
            </button>
          </div>

          {/* Search & type filter */}
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索域名/IP/关键词…"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-6 pr-6 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="max-w-[115px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="ALL">全部类型</option>
              {availableTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>

          {/* Bulk selection action bar */}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleSelectAllFiltered}
                disabled={filteredEntries.length === 0}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                <CheckSquare className="h-3 w-3" />
                全选当前搜索结果 ({filteredEntries.length.toLocaleString()})
              </button>
              {selectedLines.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedLines(new Set())}
                  className="text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  清空 ({selectedLines.size})
                </button>
              )}
            </div>

            {selectedLines.size > 0 && (
              <button
                type="button"
                onClick={() => {
                  const source = browserData?.entries ?? filteredEntries;
                  const chosen = source.filter((e) => selectedLines.has(e.lineNumber));
                  setRedirectEntries(chosen);
                }}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-white hover:opacity-90"
              >
                <Split className="h-3 w-3" />
                改走… ({selectedLines.size})
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Exit Picker Drawer when "改走…" is active */}
      {redirectEntries && redirectEntries.length > 0 && (
        <div className="shrink-0 border-b border-[var(--accent)]/40 bg-[var(--accent-soft)]/50 p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[var(--text-primary)]">
              将选中的 {redirectEntries.length} 条规则改走：
            </span>
            <button
              type="button"
              onClick={() => setRedirectEntries(null)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {exitOptions.map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => handleApplyRedirect(opt.ref)}
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Main Content Area: Error / Loading / Opaque / Virtualized List */}
      <div className="relative flex-1 overflow-hidden">
        {refreshError || cacheEntry?.error ? (
          <div className="p-4">
            <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 p-3 space-y-2">
              <div className="flex items-start gap-2 text-[var(--danger)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="text-xs">
                  <div className="font-medium">规则集下载失败</div>
                  <p className="mt-0.5 text-[11px] opacity-90">
                    {refreshError ?? cacheEntry?.error}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--danger)]/40 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--danger)] hover:opacity-90"
              >
                <RefreshCw className="h-3 w-3" />
                重试
              </button>
            </div>
          </div>
        ) : !cacheEntry ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
            <p className="text-xs text-[var(--text-muted)]">尚未缓存该规则集的文本内容。</p>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {refreshing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              下载规则集
            </button>
          </div>
        ) : browserData?.parsed.opaque ? (
          <div className="p-4">
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-3 text-xs text-[var(--text-muted)]">
              {browserData.parsed.opaqueReason ?? '此格式（如 .mrs）不支持逐条查看规则。'}
            </div>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--text-muted)]">
            暂无匹配规则。
          </div>
        ) : (
          <div
            ref={scrollContainerRef}
            onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
            className="h-full overflow-y-auto overflow-x-hidden select-none"
          >
            <div style={{ height: totalHeight, position: 'relative' }}>
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  transform: `translateY(${startIndex * ROW_HEIGHT}px)`,
                }}
              >
                {visibleSlice.map((entry, offset) => {
                  const idx = startIndex + offset;
                  const isSelected = selectedLines.has(entry.lineNumber);
                  const isHighlighted = browserTarget?.highlightLine === entry.lineNumber;
                  const isUnsupported = entry.status === 'unsupported';

                  return (
                    <div
                      key={`${entry.lineNumber}:${idx}`}
                      style={{ height: ROW_HEIGHT }}
                      onClick={(e) => handleRowClick(idx, entry, e)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setContextMenu({ x: e.clientX, y: e.clientY, entry });
                      }}
                      className={`group flex items-center gap-1.5 border-b border-[var(--border-subtle)]/60 px-2.5 text-[11px] cursor-pointer transition-colors ${
                        isHighlighted
                          ? 'bg-[var(--warning)]/20'
                          : isSelected
                            ? 'bg-[var(--accent-soft)]'
                            : 'hover:bg-[var(--bg-subtle)]/55'
                      } ${isUnsupported ? 'opacity-55' : ''}`}
                    >
                      {/* Line number */}
                      <span className="w-9 shrink-0 text-right font-mono text-[10px] text-[var(--text-muted)]">
                        {entry.lineNumber}
                      </span>

                      {/* Type badge */}
                      <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-[9px] text-[var(--text-muted)]">
                        {entry.type}
                      </span>

                      {/* Value */}
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-primary)]"
                        title={entry.raw}
                      >
                        {entry.value}
                      </span>

                      {/* Status badge */}
                      <div className="shrink-0 flex items-center gap-1">
                        {entry.status === 'effective' && (
                          <span className="rounded bg-[var(--success)]/10 px-1.5 py-0.5 text-[9px] font-medium text-[var(--success)]">
                            生效
                          </span>
                        )}
                        {entry.status === 'shadowed' && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (entry.byRouteId) {
                                onSelect({ kind: 'route', id: entry.byRouteId });
                              }
                            }}
                            className="max-w-[96px] truncate rounded bg-[var(--warning)]/15 px-1.5 py-0.5 text-[9px] font-medium text-[var(--warning)] hover:underline"
                            title={`先匹配了「${entry.byRouteName ?? '上方分流'}」中的规则 ${entry.byRaw ?? ''}`}
                          >
                            先匹配「{entry.byRouteName ?? '上方分流'}」
                          </button>
                        )}
                        {entry.status === 'exception' && (
                          <span
                            className="max-w-[96px] truncate rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--accent)]"
                            title={`已拆为例外 → ${
                              entry.exceptionTarget
                                ? displayLineName(project, entry.exceptionTarget) ?? ''
                                : ''
                            }`}
                          >
                            例外
                            {entry.exceptionTarget
                              ? ` → ${displayLineName(project, entry.exceptionTarget) ?? ''}`
                              : ''}
                          </span>
                        )}
                        {entry.status === 'unsupported' && (
                          <span
                            className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]"
                            title={entry.unsupportedReason ?? '当前格式不支持这种规则'}
                          >
                            不支持
                          </span>
                        )}

                        {/* Hover quick actions */}
                        <div className="hidden items-center gap-0.5 group-hover:flex">
                          {!isUnsupported && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRedirectEntries([entry]);
                              }}
                              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--accent)]"
                              title="改走…"
                            >
                              <Split className="h-3 w-3" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCopyEntry(entry);
                            }}
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                            title="复制规则"
                          >
                            <Copy className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleTestEntry(entry);
                            }}
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--accent)]"
                            title="在测试器中测试"
                          >
                            <FlaskConical className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Right-click Context Menu */}
      {contextMenu && (
        <div
          style={{
            position: 'fixed',
            top: Math.min(contextMenu.y, window.innerHeight - 130),
            left: Math.min(contextMenu.x, window.innerWidth - 170),
            zIndex: 60,
          }}
          onClick={(e) => e.stopPropagation()}
          className="w-40 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-lg"
        >
          {contextMenu.entry.status !== 'unsupported' && (
            <button
              type="button"
              onClick={() => {
                setRedirectEntries([contextMenu.entry]);
                setContextMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              <Split className="h-3.5 w-3.5 text-[var(--accent)]" />
              改走…
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void handleCopyEntry(contextMenu.entry);
              setContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            复制规则
          </button>
          <button
            type="button"
            onClick={() => {
              handleTestEntry(contextMenu.entry);
              setContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <FlaskConical className="h-3.5 w-3.5 text-[var(--accent)]" />
            在测试器中测试
          </button>
        </div>
      )}
    </div>
  );
};
