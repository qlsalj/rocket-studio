import { shortcut } from '@/lib/display';
import { projectRuleSets, ruleSetDownloadUrl } from '@shared/analysis/tester';
import { failedCache, refreshedCache, usableNodeCount } from '@shared/subscription/cache';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, Cloud, Download, FilePlus2, Files, Focus, GitBranch, Home, Layers, Layers3,
  LayoutGrid, Library, Link2, ListFilter, Map, Network, PanelLeft, PanelRight, Route as RouteIcon,
  RefreshCw, Search, Spline, Stethoscope, Waypoints,
} from 'lucide-react';
import { DEFAULT_INFO_EXCLUDE_KEYWORDS } from '@shared/shadowrocket-spec';
import { CommandPalette, DiscardDraftDialog, type StudioCommand } from './ui/CommandPalette';
import { LineRoutes, DefaultLineDialog } from './ui/LineRoutes';
import { NoteEditor, type NoteTarget } from './ui/Notes';
import { RouteDrawer } from './ui/RouteDrawer';
import { ReferenceDialog } from './ui/ReferenceDialog';
import { ApplySandboxModal } from './ui/ApplySandboxModal';
import { studioView, changeStudioProject, setStudioTakeover } from './ui/studioDraft';
import { createEmptyProject, deriveRuleSetShortName, generateUuid } from '@shared/model/defaults';
import {
  addPolicy,
  addRoute,
  addSubscription,
  deleteChain,
  deletePolicy,
  deleteRoute,
  deleteSubscription,
  updateSubscription,
  upsertRuleSetEntry,
} from '@shared/model/ops';
import {
  applyLandingBatch,
  type ApplyLandingSetupInput,
} from '@shared/model/landingSetup';
import { applySandboxToMain, commitOnBoard, createSandboxBoard, previewApplySandbox, projectForBoard, setSandboxProxyTakeover } from '@shared/model/layerDraft';
import { boardsOf, findBoard, nextBoardName, removeBoard } from '@shared/model/layout';
import {
  splitRouteSubset,
  type SplitRouteInput,
  type SplitRouteResult,
} from '@shared/model/routeSplit';
import type {
  CachedNode,
  ExitRef,
  ImportResult,
  NodeRef,
  Project,
  RuleSetEntry,
  SubscriptionKind,
  SubscriptionUserInfo,
} from '@shared/model/types';
import { diagnosticIssues } from '@shared/analysis/diagnostics';
import { formatPlacementSources, keepCanvasOrder, planRoutePlacement } from '@shared/analysis/placement';
import {
  reconcilePlaceholdersWithExistingSubscription,
  type AutoReconcileResult,
} from '@shared/import/reconcile';
import type { CatalogRuleSet } from '@shared/types';
import {
  clearAllToasts,
  createWindowCloseController,
  ProjectStoreProvider,
  showToast,
  showUndoToast,
  toRuleSetContentMap,
  useProjectContext,
  useRouteAnalysis,
  type CommitProjectOptions,
} from '@/lib/projectStore';
import { adoptIntoActiveBoard, getActiveBoardId, useActiveBoard } from '@/lib/activeBoard';
import {
  fetchSubscription,
  isTauriRuntime,
  projectDelete,
  projectExport,
  secretDelete,
  stripUrlsFromError,
  toTauriCommandError,
} from '@/lib/tauri';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AddRouteModal } from './ui/AddRouteModal';
import { AgentAccessModal } from './ui/AgentAccessModal';
import { AgentWorkspace } from './ui/AgentChangeBar';
import { useMcpHost } from '@/lib/mcp';
import { ExportModal } from './ui/ExportModal';
import { HomeView } from './ui/HomeView';
import { AppUpdateDialog, useAppUpdates } from './ui/AppUpdateDialog';
import { createAppInstaller } from './lib/appUpdates';
import { ImportConfirmView } from './ui/ImportConfirmView';
import { LandingSetupModal } from './ui/LandingSetupModal';
import { catalogItemToRuleSetEntry, LeftSidebar } from './ui/LeftSidebar';
import { RightPanel } from './ui/RightPanel';
import { TopRuleTester } from './ui/RuleTesterPanel';
import { RoutesView } from './ui/RoutesView';
import { SplitRouteModal } from './ui/SplitRouteModal';
import { ToastHost } from './ui/ToastHost';
import { TopBar } from './ui/TopBar';
import { TopologyView } from './ui/TopologyView';
import type {
  EditorMainTab,
  RightPaneTab,
  RuleSetBrowserTarget,
  SelectedObject,
} from './ui/types';

type AppScreen = 'home' | 'import-confirm' | 'editor';

const BG_REFRESH_CHECK_INTERVAL_MS = 60_000;
const EMPTY_BOARD_PROJECT = { id: '' } as Project;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

const RocketStudioApp: React.FC = () => {
  const {
    project,
    secrets,
    canUndo,
    canRedo,
    saveStatus,
    saveError,
    previewTarget,
    ruleSetCache,
    analysis: mainAnalysis,
    openProject,
    createProject,
    loadProjectById,
    closeProject,
    commitProject: commitToHistory,
    getCurrentProject,
    hasUnsavedChanges,
    undo,
    redo,
    saveNow,
    setPreviewTarget,
    fetchRuleSetContent,
    setSecret,
    deleteSecret,
    setSecretsBatch,
    reloadSecrets,
  } = useProjectContext();

  // Every edit: cards it brings go on the 图层 being shown too (DESIGN §13.13)
  const commitProject = useCallback(
    (updater: (prev: Project) => Project, options?: CommitProjectOptions) =>
      commitToHistory((prev) => {
        const next = updater(prev);
        if (next === prev) return prev;
        const curBoard = findBoard(next, getActiveBoardId(next.id));
        if (curBoard?.mode === 'sandbox') {
          if (
            prev.subscriptions.length === next.subscriptions.length &&
            prev.manualNodes.length === next.manualNodes.length
          ) {
            return next;
          }
        }
        return adoptIntoActiveBoard(prev, next);
      }, options),
    [commitToHistory],
  );

  const [screen, setScreen] = useState<AppScreen>('home');
  const [pendingImport, setPendingImport] = useState<ImportResult | null>(null);

  const [mainTab, setMainTab] = useState<EditorMainTab>('routes');
  const [activeBoardId, setActiveBoardId] = useActiveBoard(project ?? EMPTY_BOARD_PROJECT);
  const activeBoard = useMemo(
    () => (project ? findBoard(project, activeBoardId) : null),
    [project, activeBoardId],
  );
  const sandboxBoardId = activeBoard?.mode === 'sandbox' ? activeBoard.id : null;
  const sandboxBoardName = activeBoard?.mode === 'sandbox' ? activeBoard.name : null;
  const sandboxProxyTakeoverExit =
    activeBoard?.mode === 'sandbox' ? (activeBoard.draft?.proxyTakeoverExit ?? null) : null;
  const sandboxBoardIdRef = useRef<string | null>(sandboxBoardId);
  sandboxBoardIdRef.current = sandboxBoardId;
  const effectiveProject = useMemo(
    () => (project && sandboxBoardId ? projectForBoard(project, sandboxBoardId) : project),
    [project, sandboxBoardId],
  );
  const { analysis: draftAnalysis } = useRouteAnalysis(sandboxBoardId ? effectiveProject : null, previewTarget, ruleSetCache);
  const analysis = sandboxBoardId ? draftAnalysis : mainAnalysis;
  // The table edits the result of applying the draft. Canvas and MCP keep their own board scope.
  const studioProject = useMemo(() => project && studioView(project, sandboxBoardId), [project, sandboxBoardId]);
  const draftPreview = useMemo(() => project && sandboxBoardId
    ? previewApplySandbox(project, sandboxBoardId) : null, [project, sandboxBoardId]);
  const draftCount = draftPreview ? draftPreview.totalChanges + draftPreview.ruleSetsAdded : 0;
  const editStudio = useCallback((update: (p: Project) => Project) => {
    return commitProject(prev => changeStudioProject(prev, sandboxBoardId, update));
  }, [commitProject, sandboxBoardId]);
  const effectiveProjectRef = useRef<Project | null>(effectiveProject);
  effectiveProjectRef.current = effectiveProject;

  const commitEffectiveProject = useCallback(
    (updater: (effective: Project) => Project, options?: CommitProjectOptions) => {
      const sbId = sandboxBoardIdRef.current;
      if (!sbId) {
        return commitProject(updater, options);
      }
      const committed = commitToHistory((prev) => commitOnBoard(prev, sbId, updater), options);
      return committed ? projectForBoard(committed, sbId) : committed;
    },
    [commitProject, commitToHistory],
  );
  const [rightTab, setRightTab] = useState<RightPaneTab>('inspector');
  const rightTabRef = useRef<RightPaneTab>(rightTab);
  rightTabRef.current = rightTab;
  // Closed until something is selected: an empty properties pane is just noise.
  const [showRightPane, setShowRightPane] = useState(false);
  // Left sidebar: open by default in list view, collapsed by default in topology (subscriptions are on the canvas).
  const [showLeftInRoutes, setShowLeftInRoutes] = useState(() => {
    try {
      return localStorage.getItem('rocket.leftPane') !== 'collapsed';
    } catch {
      return true;
    }
  });
  const [showLeftInTopology, setShowLeftInTopology] = useState(false);
  const showLeftPane = mainTab === 'topology' ? showLeftInTopology : showLeftInRoutes;
  const setShowLeftPane = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (mainTab === 'topology') {
        setShowLeftInTopology(next);
      } else {
        setShowLeftInRoutes(next);
      }
    },
    [mainTab],
  );
  useEffect(() => {
    try {
      localStorage.setItem('rocket.leftPane', showLeftInRoutes ? 'open' : 'collapsed');
    } catch {
      // ignore storage errors in restricted environments
    }
  }, [showLeftInRoutes]);
  const [selected, setSelected] = useState<SelectedObject>(null);
  const [conflictRouteId, setConflictRouteId] = useState<string | null>(null);
  const [browserTarget, setBrowserTarget] = useState<RuleSetBrowserTarget>(null);
  const [testerQuery, setTesterQuery] = useState('');
  const [testerOpen, setTesterOpen] = useState(false);

  const [publicQuery, setPublicQuery] = useState<string>();
  const [addRouteOpen, setAddRouteOpen] = useState(false);
  const [palette, setPalette] = useState<'commands' | 'line' | null>(null);
  const [drawer, setDrawer] = useState<{ id: string | null } | null>(null);
  const [defaultOpen, setDefaultOpen] = useState(false);
  const promptDefault = useCallback((p: Project) => {
    if (p.final.kind !== 'builtin' || p.final.name !== 'DIRECT') return;
    showToast({
      message: '已添加首个机场订阅，默认线路仍为直连',
      variant: 'info', durationMs: 10000, undoLabel: '设置默认线路',
      onUndo: () => { if (getCurrentProject()?.id === p.id) setDefaultOpen(true); },
    });
  }, []);
  const previousAirport = useRef<{ id: string; added: boolean } | null>(null);
  useEffect(() => {
    const previous = previousAirport.current;
    const added = !!project?.subscriptions.some(s => s.kind === 'airport');
    previousAirport.current = project ? { id: project.id, added } : null;
    if (project && previous?.id === project.id && !previous.added && added) promptDefault(project);
  }, [project, promptDefault]);
  const [batchMode, setBatchMode] = useState<'replace' | 'default' | null>(null);
  const [searchPaths, setSearchPaths] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [libraryRequest, setLibraryRequest] = useState(0);
  const [advancedRoutes, setAdvancedRoutes] = useState(false);
  const [topologyCommand, setTopologyCommand] = useState<{ action: string; tick: number }>();
  const [agentOpen, setAgentOpen] = useState(false);
  const [landingSetupOpen, setLandingSetupOpen] = useState(false);
  const [landingSetupInitial, setLandingSetupInitial] = useState<NodeRef | null>(null);
  const [splitRouteTarget, setSplitRouteTarget] = useState<{
    parentRouteId?: string | null;
    exitRef?: ExitRef | null;
  } | null>(null);
  const [addRouteExit, setAddRouteExit] = useState<ExitRef | null>(null);
  const [subAddRequest, setSubAddRequest] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);

  const [refreshingKeys, setRefreshingKeys] = useState<Set<string>>(() => new Set());
  const refreshingRef = useRef<Set<string>>(new Set());
  const updates = useAppUpdates();
  const installer = useMemo(() => createAppInstaller({
    getCurrentProject, saveNow, hasUnsavedChanges, refreshing: () => refreshingRef.current.size > 0,
  }), [getCurrentProject, saveNow, hasUnsavedChanges]);
  const refreshingSubIds = useMemo(() => {
    const out = new Set<string>();
    const pid = project?.id;
    if (!pid) return out;
    const prefix = `${pid}:`;
    for (const key of refreshingKeys) {
      if (key.startsWith(prefix)) {
        out.add(key.slice(prefix.length));
      }
    }
    return out;
  }, [refreshingKeys, project?.id]);
  const projectRef = useRef<Project | null>(project);
  projectRef.current = project;
  const secretsRef = useRef<Record<string, string>>(secrets);
  secretsRef.current = secrets;
  const getCurrentProjectRef = useRef(getCurrentProject);
  getCurrentProjectRef.current = getCurrentProject;
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  // Closing the window (or Cmd+Q routed through window close) must not drop edits
  // still inside the autosave debounce: flush first, and if that fails keep the
  // window open and let the user retry or explicitly close without saving.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const win = getCurrentWindow();
    const controller = createWindowCloseController({
      hasProject: () => Boolean(getCurrentProjectRef.current()),
      hasUnsavedChanges: () => hasUnsavedChangesRef.current(),
      saveNow: () => saveNowRef.current(),
      destroyWindow: () => win.destroy(),
      onSaveFailed: (forceClose) => {
        showToast({
          message: '保存失败，窗口没有关闭，修改还在。可以重试保存，或选择不保存直接关闭。',
          variant: 'error',
          durationMs: 10000,
          onUndo: forceClose,
          undoLabel: '不保存关闭',
        });
      },
    });
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void win
      .onCloseRequested(async (event) => {
        await controller.handleCloseRequested(event);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Browser / dev-mode fallback when Tauri window events are unavailable.
  useEffect(() => {
    if (isTauriRuntime()) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!getCurrentProjectRef.current() || !hasUnsavedChangesRef.current()) return;
      void saveNowRef.current();
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Model-level validation issues (Section 10)
  // Issues that only concern the other format (e.g. a Mihomo-only problem while
  // previewing Shadowrocket) are hidden; switching the format shows them.
  const ruleSetContentMap = useMemo(() => toRuleSetContentMap(ruleSetCache), [ruleSetCache]);
  const modelIssues = useMemo(
    () =>
      effectiveProject ? diagnosticIssues(effectiveProject, previewTarget, secrets) : [],
    [effectiveProject, secrets, previewTarget],
  );

  // ---------- Subscription Refresh (Manual & Background, Section 13.4 & 13.12) ----------

  const handleRefreshSubscription = useCallback(
    async (subId: string, opts: { silent?: boolean; urlOverride?: string } = {}) => {
      if (installer.busy()) return;
      const curProject = getCurrentProject();
      if (!curProject) return;
      const startedProjectId = curProject.id;
      const sub = curProject.subscriptions.find((s) => s.id === subId);
      if (!sub) return;
      const url = (opts.urlOverride ?? secretsRef.current[sub.urlSecretRef])?.trim();
      if (!url) {
        if (!opts.silent) {
          showToast({
            message: `订阅「${sub.name}」缺少链接，请在右侧「属性」中填写`,
            variant: 'warning',
          });
        }
        return;
      }
      const effectiveSecrets = opts.urlOverride
        ? { ...secretsRef.current, [sub.urlSecretRef]: url }
        : secretsRef.current;
      const refreshKey = `${startedProjectId}:${subId}`;
      if (refreshingRef.current.has(refreshKey)) return;

      refreshingRef.current.add(refreshKey);
      setRefreshingKeys(new Set(refreshingRef.current));

      try {
        const { nodes, userInfo } = await fetchSubscription({
          url,
          userAgent: sub.userAgent || 'clash.meta',
        });
        if (getCurrentProject()?.id !== startedProjectId) return;

        const fetchedAt = new Date().toISOString();

        // Check if any chain's landing node disappeared after refresh (Section 13.12)
        const latestProject = getCurrentProject();
        if (!latestProject || latestProject.id !== startedProjectId) return;
        const missingLandingChains: { chainName: string; nodeName: string }[] = [];
        const newNodeNames = new Set(nodes.map((n) => n.name));
        for (const chain of latestProject.chains) {
          if (
            chain.landing.kind === 'sub' &&
            chain.landing.subscriptionId === subId &&
            !newNodeNames.has(chain.landing.nodeName)
          ) {
            missingLandingChains.push({
              chainName: chain.name,
              nodeName: chain.landing.nodeName,
            });
          }
        }

        const cache = refreshedCache(nodes, userInfo, fetchedAt);
        const previewUpdated = updateSubscription(latestProject, subId, { cache });
        const previewReconcile = reconcilePlaceholdersWithExistingSubscription(
          previewUpdated,
          subId,
          effectiveSecrets,
        );
        const willReconcile = previewReconcile.totalMatched > 0;

        let reconcileRes: AutoReconcileResult | null = null;
        const committed = commitProject(
          (prev) => {
            if (prev.id !== startedProjectId) return prev;
            if (!prev.subscriptions.some((s) => s.id === subId)) return prev;
            const updated = updateSubscription(prev, subId, { cache });
            reconcileRes = reconcilePlaceholdersWithExistingSubscription(
              updated,
              subId,
              effectiveSecrets,
            );
            return reconcileRes.project;
          },
          willReconcile
            ? { recordHistory: true, touchUpdatedAt: true }
            : { recordHistory: false, touchUpdatedAt: false },
        );
        if (!committed) return;

        const appliedReconcile = reconcileRes as AutoReconcileResult | null;
        if (appliedReconcile && appliedReconcile.removedPlaceholderIds.length > 0) {
          setSelected((curSel) =>
            curSel?.kind === 'subscription' &&
            appliedReconcile.removedPlaceholderIds.includes(curSel.id)
              ? { kind: 'subscription', id: subId }
              : curSel,
          );
        }

        if (missingLandingChains.length > 0) {
          const summary = missingLandingChains
            .map((m) => `线路「${m.chainName}」的落地节点「${m.nodeName}」`)
            .join('、');
          showToast({
            message: `刷新「${sub.name}」后找不到${summary}。请打开「诊断」检查线路。`,
            variant: 'warning',
            durationMs: 8000,
          });
        } else if (appliedReconcile && appliedReconcile.totalMatched > 0) {
          const removedNote =
            appliedReconcile.removedPlaceholderNames.length > 0
              ? `，并已移除临时订阅「${appliedReconcile.removedPlaceholderNames.join('、')}」`
              : '';
          showToast({
            message: `已刷新「${sub.name}」（${usableNodeCount(nodes)} 个节点），已匹配原配置中的 ${appliedReconcile.totalMatched} 个节点${removedNote}`,
            variant: 'success',
            durationMs: 6000,
          });
        } else if (!opts.silent) {
          showToast({
            message: `已刷新「${sub.name}」（${usableNodeCount(nodes)} 个节点）`,
            variant: 'success',
          });
        }
      } catch (err) {
        if (getCurrentProject()?.id !== startedProjectId) return;
        const tauriErr = toTauriCommandError(err, 'SUB_REFRESH_FAILED');
        const safeErrMsg = stripUrlsFromError(tauriErr.message) || '无法连接订阅服务器';
        commitProject(
          (prev) => {
            if (prev.id !== startedProjectId) return prev;
            const cur = prev.subscriptions.find((s) => s.id === subId);
            if (!cur) return prev;
            return updateSubscription(prev, subId, {
              cache: failedCache(cur.cache, `获取节点失败：${safeErrMsg}`),
            });
          },
          { recordHistory: false, touchUpdatedAt: false },
        );
        if (!opts.silent) {
          showToast({ message: `刷新「${sub.name}」失败：${safeErrMsg}`, variant: 'error' });
        }
      } finally {
        refreshingRef.current.delete(refreshKey);
        setRefreshingKeys(new Set(refreshingRef.current));
      }
    },
    [commitProject, getCurrentProject, installer],
  );

  // Periodic background subscription refresh based on each subscription's updateIntervalHours
  useEffect(() => {
    if (screen !== 'editor' || !project) return;

    const checkDueSubscriptions = () => {
      const cur = getCurrentProject();
      if (!cur) return;
      const now = Date.now();
      for (const sub of cur.subscriptions) {
        if (!secretsRef.current[sub.urlSecretRef]?.trim()) continue;
        if (refreshingRef.current.has(`${cur.id}:${sub.id}`)) continue;
        const intervalMs = Math.max(1, sub.updateIntervalHours || 24) * 3_600_000;
        const lastFetched = sub.cache?.fetchedAt ? Date.parse(sub.cache.fetchedAt) : 0;
        if (!lastFetched || Number.isNaN(lastFetched) || now - lastFetched >= intervalMs) {
          void handleRefreshSubscription(sub.id, { silent: true });
        }
      }
    };

    const timer = setInterval(checkDueSubscriptions, BG_REFRESH_CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [screen, project?.id, handleRefreshSubscription, getCurrentProject]);

  // ---------- RuleSet Refresh Helper ----------

  const handleRefreshRuleSet = useCallback(
    async (ruleSetId: string, force = false) => {
      const cur = projectRef.current;
      if (!cur) return;
      const eff = sandboxBoardIdRef.current ? projectForBoard(cur, sandboxBoardIdRef.current) : cur;
      const entry =
        projectRuleSets(eff, previewTarget).find((r) => r.id === ruleSetId) ??
        cur.settings.ruleSets.find((r) => r.id === ruleSetId);
      if (!entry) return;
      const url = ruleSetDownloadUrl(entry, previewTarget);
      if (!url) return;
      try {
        await fetchRuleSetContent(url, force);
      } catch (err) {
        const tauriErr = toTauriCommandError(err, 'RULESET_FETCH_FAILED');
        showToast({
          message: `下载规则集「${entry.name}」失败：${tauriErr.message}`,
          variant: 'error',
        });
      }
    },
    [previewTarget, fetchRuleSetContent],
  );

  // Auto-fetch uncached rule-sets when opening browser or switching target
  useEffect(() => {
    const activeProj = effectiveProject ?? project;
    if (screen !== 'editor' || !activeProj || !browserTarget) return;
    const entry = projectRuleSets(activeProj, previewTarget).find((r) => r.id === browserTarget.ruleSetId);
    if (!entry) return;
    const url = ruleSetDownloadUrl(entry, previewTarget);
    if (url && !ruleSetCache[url]) {
      void handleRefreshRuleSet(entry.id, false);
    }
  }, [screen, project, effectiveProject, browserTarget, previewTarget, ruleSetCache, handleRefreshRuleSet]);

  // ---------- Agent access over MCP (DESIGN §19) ----------
  const agentChanges = useMcpHost({
    project,
    getCurrentProject: () => installer.busy() ? null : getCurrentProject(),
    previewTarget,
    selected,
    ruleSetCache,
    activeLayer: activeBoard?.id ?? null,
    secretPresence: Object.fromEntries(Object.keys(secrets).filter((key) => secrets[key]?.trim()).map((key) => [key, 'present'])),
    commitProject: commitToHistory,
    undo,
    fetchRuleSetContent,
    setSecret,
    deleteSecret,
    refreshSubscription: handleRefreshSubscription,
  });

  // ---------- Rule sets added by the user are downloaded once in the background (DESIGN 13.5) ----------
  // So the browser (exceptions) and the conflict check work right away, not only after a manual refresh.
  const ruleSetUrlFor = useCallback(
    (rs: RuleSetEntry) => ruleSetDownloadUrl(rs, previewTarget),
    [previewTarget],
  );
  const inFlightRef = useRef(new Set<string>());
  const fetchInBackground = useCallback(
    (rs: RuleSetEntry) => {
      const url = ruleSetUrlFor(rs);
      if (!url || ruleSetCache[url] || inFlightRef.current.has(url)) return;
      inFlightRef.current.add(url);
      fetchRuleSetContent(url, false)
        .catch((err) => {
          const tauriErr = toTauriCommandError(err, 'RULESET_FETCH_FAILED');
          showToast({ message: `下载规则集「${rs.name}」失败：${tauriErr.message}`, variant: 'error' });
        })
        .finally(() => inFlightRef.current.delete(url));
    },
    [ruleSetUrlFor, ruleSetCache, fetchRuleSetContent],
  );
  const knownRuleSetsRef = useRef<{ projectId: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    const activeProj = effectiveProject ?? project;
    if (!activeProj) return;
    const entries = projectRuleSets(activeProj, previewTarget);
    const ids = new Set(entries.map((r) => r.id));
    const known = knownRuleSetsRef.current;
    knownRuleSetsRef.current = { projectId: activeProj.id, ids };
    // Opening or importing a project is not "adding" its rule sets: no burst of downloads then
    if (!known || known.projectId !== activeProj.id) return;
    const added = entries.filter((r) => !known.ids.has(r.id));
    if (added.length === 0 || added.length > 3) return;
    for (const rs of added) fetchInBackground(rs);
  }, [project, effectiveProject, previewTarget, fetchInBackground]);

  // ---------- A route that was just created goes where it can take effect (DESIGN 13.5) ----------
  const pendingPlacementRef = useRef<string | null>(null);
  const routeWaitsForRuleSets = useCallback(
    (p: Project, routeId: string) => {
      const route = p.routes.find((r) => r.id === routeId);
      if (!route) return false;
      return route.matches.some((m) => {
        if (m.kind !== 'ruleset') return false;
        const rs = p.settings.ruleSets.find((r) => r.id === m.ruleSetId);
        const url = rs && ruleSetUrlFor(rs);
        return !!url && !ruleSetCache[url];
      });
    },
    [ruleSetUrlFor, ruleSetCache],
  );
  const placeRoute = useCallback(
    (p: Project, routeId: string) => {
      const plan = planRoutePlacement(p, routeId, previewTarget, ruleSetContentMap);
      const route = p.routes.find((r) => r.id === routeId);
      if (!plan || !route) return;
      const targetProjectId = p.id;
      const moveUp = (prev: Project) =>
        prev.id === targetProjectId && prev.routes.some((r) => r.id === routeId)
          ? keepCanvasOrder(prev, planRoutePlacement(prev, routeId, previewTarget, ruleSetContentMap)?.project ?? prev)
          : prev;
      if (plan.kind === 'auto') {
        const committed = commitEffectiveProject(moveUp);
        if (committed) {
          showUndoToast(
            `「${route.name}」原位置有 ${formatPlacementSources(plan)}。已移到「${plan.aboveRouteName}」之前。`,
            () => {
              if (getCurrentProject()?.id === targetProjectId) undo();
            },
            8000,
          );
        }
      } else {
        showToast({
          message: `「${route.name}」中有 ${formatPlacementSources(plan)}。可将新分流上移，让这些规则走你选的线路。${
            plan.takenCount > 0 ? `上移后，原有分流中的 ${plan.takenCount} 条规则会优先匹配新分流。` : ''
          }`,
          variant: 'info',
          durationMs: 10000,
          onUndo: () => {
            if (getCurrentProject()?.id === targetProjectId) {
              commitEffectiveProject(moveUp);
            }
          },
          undoLabel: '上移新分流',
        });
      }
    },
    [previewTarget, ruleSetContentMap, commitEffectiveProject, undo, getCurrentProject],
  );
  const handleRouteCreated = useCallback(
    (p: Project, routeId: string) => {
      const route = p.routes.find((r) => r.id === routeId);
      if (!route) return;
      for (const m of route.matches) {
        const rs = m.kind === 'ruleset' ? p.settings.ruleSets.find((r) => r.id === m.ruleSetId) : undefined;
        if (rs) fetchInBackground(rs);
      }
      // Judge it once what it matches is known; a rule set that cannot be downloaded just stays unjudged
      if (routeWaitsForRuleSets(p, routeId)) pendingPlacementRef.current = routeId;
      else placeRoute(p, routeId);
    },
    [fetchInBackground, routeWaitsForRuleSets, placeRoute],
  );
  useEffect(() => {
    const id = pendingPlacementRef.current;
    const activeProj = effectiveProject ?? project;
    if (!id || !activeProj) return;
    if (!activeProj.routes.some((r) => r.id === id)) {
      pendingPlacementRef.current = null;
      return;
    }
    if (routeWaitsForRuleSets(activeProj, id)) return;
    pendingPlacementRef.current = null;
    placeRoute(activeProj, id);
  }, [project, effectiveProject, routeWaitsForRuleSets, placeRoute]);

  // ---------- Delete Selected Object (with 5s Undo Toast, Section 13.12) ----------

  // Both the trash button and keyboard shortcut must confirm the same chain
  // in the same layer. Never resolve a pending deletion against a new selection.
  const [pendingDelete, setPendingDelete] = useState<{
    projectId: string; boardId: string | null; id: string; name: string;
  } | null>(null);

  const confirmDeleteChain = () => {
    const request = pendingDelete;
    setPendingDelete(null);
    if (!request || getCurrentProject()?.id !== request.projectId ||
        sandboxBoardIdRef.current !== request.boardId ||
        selected?.kind !== 'chain' || selected.id !== request.id) return;
    let warnings: string[] = [];
    const committed = commitEffectiveProject((prev) => {
      const chain = prev.chains.find((c) => c.id === request.id);
      if (!chain || chain.name !== request.name) return prev;
      const res = deleteChain(prev, request.id);
      warnings = res.warnings;
      return res.project;
    });
    if (!committed) return;
    setSelected(null);
    const warnSuffix = warnings.length > 0 ? `（${warnings[0]}）` : '';
    showUndoToast(`已删除线路「${request.name}」${warnSuffix}`, () => {
      if (getCurrentProject()?.id === request.projectId) undo();
    });
  };

  const handleDeleteSelected = useCallback(() => {
    const cur = getCurrentProject();
    if (!cur || !selected) return;
    if (sandboxBoardIdRef.current && (
      (selected.kind === 'route' && cur.routes.some(r => r.id === selected.id)) ||
      (selected.kind === 'chain' && cur.chains.some(c => c.id === selected.id)) ||
      (selected.kind === 'policy' && cur.policies.some(g => g.id === selected.id))
    )) {
      showToast({ message: '仅可在主配置中删除', variant: 'info' });
      return;
    }
    const eff = sandboxBoardIdRef.current ? projectForBoard(cur, sandboxBoardIdRef.current) : cur;
    const targetProjectId = cur.id;
    const undoIfSameProject = () => {
      if (getCurrentProject()?.id === targetProjectId) undo();
    };

    if (selected.kind === 'subscription') {
      const sub = cur.subscriptions.find((s) => s.id === selected.id);
      if (!sub) return;
      let warnings: string[] = [];
      const committed = commitProject((prev) => {
        if (prev.id !== targetProjectId) return prev;
        const res = deleteSubscription(prev, sub.id);
        warnings = res.warnings;
        return res.project;
      });
      if (!committed) return;
      setSelected(null);
      const warnSuffix = warnings.length > 0 ? `（${warnings[0]}）` : '';
      showUndoToast(`已删除订阅「${sub.name}」${warnSuffix}`, undoIfSameProject);
      return;
    }

    if (selected.kind === 'policy') {
      const pol = eff.policies.find((p) => p.id === selected.id);
      if (!pol) return;
      let warnings: string[] = [];
      const committed = commitEffectiveProject((prev) => {
        if (prev.id !== targetProjectId) return prev;
        const res = deletePolicy(prev, pol.id);
        warnings = res.warnings;
        return res.project;
      });
      if (!committed) return;
      setSelected(null);
      const warnSuffix = warnings.length > 0 ? `（${warnings[0]}）` : '';
      showUndoToast(`已删除组合线路「${pol.name}」${warnSuffix}`, undoIfSameProject);
      return;
    }

    if (selected.kind === 'chain') {
      const chain = eff.chains.find((c) => c.id === selected.id);
      if (!chain) return;
      setPendingDelete({ projectId: targetProjectId, boardId: sandboxBoardIdRef.current, id: chain.id, name: chain.name });
      return;
    }

    if (selected.kind === 'route') {
      const route = eff.routes.find((r) => r.id === selected.id);
      if (!route) return;
      const committed = commitEffectiveProject((prev) => {
        if (prev.id !== targetProjectId) return prev;
        return deleteRoute(prev, route.id, true).project;
      });
      if (!committed) return;
      setSelected(null);
      showUndoToast(`已删除分流「${route.name}」`, undoIfSameProject);
    }
  }, [selected, commitProject, commitEffectiveProject, undo, getCurrentProject]);

  // ---------- Global Keyboard Shortcuts (Section 13.1) ----------

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (screen !== 'editor' || !getCurrentProject() || e.defaultPrevented || e.isComposing || pendingDelete) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      // Explicit save feedback
      if (mod && key === 's') {
        e.preventDefault();
        void saveNow({ force: true }).then((ok) => {
          if (ok) showToast({ message: '项目已保存', variant: 'success', durationMs: 2000 });
        });
        return;
      }

      if (mod && key === 'e') {
        e.preventDefault();
        setExportOpen(true);
        return;
      }

      if (mod && key === 'k') {
        e.preventDefault();
        setTesterOpen(false);
        setPalette('commands');
        return;
      }

      // Ignore undo/redo/delete while typing inside inputs or any open modal dialog
      if (
        isTypingTarget(e.target) ||
        isTypingTarget(document.activeElement) ||
        exportOpen ||
        addRouteOpen ||
        agentOpen ||
        landingSetupOpen ||
        Boolean(splitRouteTarget) ||
        Boolean(document.querySelector('[role="dialog"]'))
      ) {
        return;
      }

      if (mod && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
        return;
      }

      if ((mod && key === 'z' && e.shiftKey) || (mod && key === 'y')) {
        e.preventDefault();
        redo();
        return;
      }

      if (!e.repeat && (e.key === 'Delete' || e.key === 'Backspace')) {
        if (selected) {
          e.preventDefault();
          handleDeleteSelected();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    screen,
    selected,
    exportOpen,
    addRouteOpen,
    agentOpen,
    landingSetupOpen,
    splitRouteTarget,
    saveNow,
    undo,
    redo,
    handleDeleteSelected,
    pendingDelete,
    getCurrentProject,
  ]);

  // ---------- Navigation & Workflow Handlers ----------

  const resetEditorUi = () => {
    // Undo and discard actions belong to the previous editing session.
    clearAllToasts();
    setPendingDelete(null);
    setPalette(null);
    setDrawer(null);
    setDefaultOpen(false);
    setBatchMode(null);
    setSearchPaths(false);
    setReviewOpen(false);
    setDiscardOpen(false);
    setLibraryRequest(0);
    setSubAddRequest(0);
    setAdvancedRoutes(false);
    setTopologyCommand(undefined);
    setTesterOpen(false);
    pendingPlacementRef.current = null;
    setMainTab('routes');
    setRightTab('inspector');
    setShowRightPane(false);
    setSelected(null);
    setConflictRouteId(null);
    setBrowserTarget(null);
    setTesterQuery('');
    setAddRouteOpen(false);
    setAddRouteExit(null);
    setExportOpen(false);
    setAgentOpen(false);
    setLandingSetupOpen(false);
    setLandingSetupInitial(null);
    setSplitRouteTarget(null);
  };

  const handleOpenProjectById = async (id: string) => {
    await loadProjectById(id);
    if (getCurrentProject()?.id !== id) return;
    resetEditorUi();
    setPendingImport(null);
    setScreen('editor');
  };

  const handleOpenLoadedProject = (loaded: Project) => {
    openProject(loaded, {}, { markDirty: true });
    // A backup keeps the project id, so links and node URIs saved in this machine's
    // keychain under it are still there: load them like opening a saved project does.
    void reloadSecrets(loaded).catch(() => undefined);
    resetEditorUi();
    setPendingImport(null);
    setScreen('editor');
    showToast({ message: `已导入项目「${loaded.name}」`, variant: 'success' });
  };

  const handleCreateBlank = async () => {
    // The project menu can start a new session during the current autosave debounce.
    const current = getCurrentProject();
    if (current && !(await saveNow())) {
      if (getCurrentProject()?.id === current.id) {
        showToast({ message: '当前项目保存失败，请重试保存后再新建。', variant: 'error' });
      }
      return;
    }
    if (getCurrentProject()?.id !== current?.id) return;
    createProject('新项目');
    resetEditorUi();
    setPendingImport(null);
    setScreen('editor');
  };

  const handleImportCompleted = async (result: ImportResult) => {
    try {
      if (Object.keys(result.secrets).length > 0) {
        await setSecretsBatch(result.secrets, result.project.id);
      }
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'IMPORT_SECRET_ERROR');
      showToast({ message: `保存导入凭证失败：${tauriErr.message}`, variant: 'error' });
      return;
    }
    const needsConfirm = result.findings.length > 0;
    openProject(result.project, result.secrets, { markDirty: !needsConfirm });
    resetEditorUi();
    setPreviewTarget(result.source);

    if (needsConfirm) {
      setPendingImport(result);
      setScreen('import-confirm');
    } else {
      setPendingImport(null);
      setScreen('editor');
      showToast({
        message: result.restoredFromMeta
          ? `已从配置中恢复项目「${result.project.name}」`
          : `已导入「${result.project.name}」`,
        variant: 'success',
      });
    }
  };

  const handleCreateFromSubscription = async (args: {
    name: string;
    kind: SubscriptionKind;
    url?: string;
    nodes: CachedNode[];
    userInfo?: SubscriptionUserInfo;
  }) => {
    let newProj = createEmptyProject(args.name || '新项目');
    const subId = generateUuid();
    const secretRef = `sec-sub-${subId}`;
    const initialSecrets: Record<string, string> = {};
    if (args.url?.trim()) {
      initialSecrets[secretRef] = args.url.trim();
      await setSecret(secretRef, args.url.trim(), newProj.id);
    }
    newProj = addSubscription(newProj, {
      id: subId,
      name: args.name,
      kind: args.kind,
      urlSecretRef: secretRef,
      cache: args.url?.trim()
        ? refreshedCache(args.nodes, args.userInfo)
        : { fetchedAt: new Date().toISOString(), lastSuccessAt: null, nodes: args.nodes, userInfo: args.userInfo },
    });
    openProject(newProj, initialSecrets, { markDirty: true });
    resetEditorUi();
    setSelected({ kind: 'subscription', id: subId });
    setScreen('editor');
    if (args.kind === 'airport') promptDefault(newProj);
    else showToast({
      message: `已创建项目并添加订阅「${args.name}」（${usableNodeCount(args.nodes)} 个节点）`,
      variant: 'success',
    });
  };

  const leaveToHome = () => {
    closeProject();
    resetEditorUi();
    setPendingImport(null);
    setScreen('home');
  };

  const handleCancelImport = async () => {
    const cur = getCurrentProject();
    const cancelledId = cur?.id ?? pendingImport?.project.id ?? null;
    const keysToDelete = new Set<string>([
      ...Object.keys(pendingImport?.secrets ?? {}),
      ...Object.keys(secretsRef.current),
    ]);
    closeProject();
    if (cancelledId) {
      await Promise.allSettled([
        projectDelete(cancelledId),
        ...Array.from(keysToDelete).map((key) => secretDelete({ projectId: cancelledId, key })),
      ]);
    }
    resetEditorUi();
    setPendingImport(null);
    setScreen('home');
  };

  const handleBackHome = async () => {
    const current = getCurrentProject();
    const saved = !current || (await saveNow());
    if (getCurrentProject()?.id !== current?.id) return;
    if (!saved) {
      // Closing now would drop the unsaved changes: stay, and let the user choose.
      showToast({
        message: '保存失败，已留在当前项目，修改还在。可以重试保存，或选择不保存直接离开。',
        variant: 'error',
        durationMs: 10000,
        onUndo: leaveToHome,
        undoLabel: '不保存离开',
      });
      return;
    }
    leaveToHome();
  };

  const handleExportProjectFile = async () => {
    if (!project) return;
    try {
      const savedPath = await projectExport({ project });
      if (savedPath) {
        showToast({ message: `已导出项目文件到 ${savedPath}`, variant: 'success' });
      }
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'PROJECT_EXPORT_FAILED');
      showToast({ message: `导出项目失败：${tauriErr.message}`, variant: 'error' });
    }
  };

  const handleOpenRuleSetBrowser = useCallback((ruleSetId: string, routeId?: string) => {
    setBrowserTarget({ ruleSetId, routeId });
    setRightTab('browser');
    setShowRightPane(true);
  }, []);

  const handleOpenConflictDetail = useCallback((routeId: string) => {
    setConflictRouteId(routeId);
    setRightTab('conflicts');
    setShowRightPane(true);
  }, []);

  const handleSelectObject = useCallback((sel: SelectedObject) => {
    setSelected(sel);
    if (sel) {
      setRightTab('inspector');
      setShowRightPane(true);
    } else if (rightTabRef.current === 'inspector') {
      // Clicking empty canvas hides the properties drawer so it never sits open empty.
      setShowRightPane(false);
    }
  }, []);

  const [noteTarget, setNoteTarget] = useState<NoteTarget>();
  const editNote = useCallback((object: NoteTarget) => {
    if (object.kind === 'route') {
      const override = draftPreview?.routes.find(item => item.id === object.id)?.targetMainId;
      const id = override ?? object.id;
      setDrawer({ id });
      setNoteTarget({ kind: 'route', id });
    } else {
      handleSelectObject(object);
      setNoteTarget({ ...object });
    }
  }, [draftPreview, handleSelectObject]);
  useEffect(() => {
    if (!noteTarget) return;
    // Wait for the dialog to open and finish its default focus handling.
    const frame = requestAnimationFrame(() => {
      const scope = noteTarget.kind === 'route' ? 'dialog[open] ' : '';
      const field = Array.from(document.querySelectorAll<HTMLTextAreaElement>(scope + '[data-note-id]'))
        .find(el => el.dataset.noteId === noteTarget.id && el.getClientRects().length);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'nearest' });
      setNoteTarget(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [noteTarget]);

  // A card-specific action may pass an explicit exit. Global entry points start blank.
  const openAddRoute = useCallback((exit: ExitRef | null = null) => {
    setAddRouteExit(exit);
    setAddRouteOpen(true);
  }, []);

  // New group from the topology: starts with every subscription's nodes, so the inspector's
  // node picker (keywords / regions, live preview) is right there to narrow it down
  const handleRequestAddSubscription = useCallback(() => {
    setShowLeftPane(true);
    setLibraryRequest(0);
    setSubAddRequest((n) => n + 1);
  }, [setShowLeftPane]);

  // Clear stale selection when switching into/out of a sandbox draft layer
  useEffect(() => {
    const eff = effectiveProjectRef.current;
    if (!eff) return;
    setSelected((cur) => {
      if (!cur) return cur;
      if (cur.kind === 'policy' && !eff.policies.some((p) => p.id === cur.id)) return null;
      if (cur.kind === 'chain' && !eff.chains.some((c) => c.id === cur.id)) return null;
      if (cur.kind === 'route' && !eff.routes.some((r) => r.id === cur.id)) return null;
      return cur;
    });
  }, [sandboxBoardId]);

  const handleCreatePolicy = useCallback(() => {
    const cur = effectiveProjectRef.current ?? projectRef.current;
    if (!cur) return;
    // A group needs nodes to pick from: without any, send the user to step ① first.
    if (cur.subscriptions.length === 0 && cur.manualNodes.length === 0) {
      showToast({ message: '请先添加订阅，再为组合线路选择节点。', variant: 'info' });
      handleRequestAddSubscription();
      return;
    }
    const id = generateUuid();
    commitEffectiveProject((prev) =>
      addPolicy(prev, {
        id,
        name: '新组合线路',
        type: 'select',
        members:
          prev.subscriptions.length > 0
            ? [
                {
                  kind: 'filter',
                  filter: {
                    // 落地 (VPS) nodes are reached through chains; a new group starts from the airports
                    subscriptionIds: (prev.subscriptions.some((sub) => sub.kind !== 'landing')
                      ? prev.subscriptions.filter((sub) => sub.kind !== 'landing')
                      : prev.subscriptions
                    ).map((sub) => sub.id),
                    keywordGroups: [],
                    // 「剩余流量 / 到期」这类信息节点默认排除
                    excludeKeywords: [...DEFAULT_INFO_EXCLUDE_KEYWORDS],
                  },
                },
              ]
            : prev.manualNodes.map((mn) => ({
                kind: 'node' as const,
                node: { kind: 'manual' as const, manualNodeId: mn.id },
              })),
      }),
    );
    handleSelectObject({ kind: 'policy', id });
  }, [commitEffectiveProject, handleSelectObject, handleRequestAddSubscription]);

  const handleAddCatalogRuleSetToRoute = useCallback(
    (item: CatalogRuleSet) => {
      const entry = catalogItemToRuleSetEntry(item);
      const shortName = deriveRuleSetShortName(item.name);
      const routeId = generateUuid();
      const committed = commitEffectiveProject((prev) => {
        const withRs = upsertRuleSetEntry(prev, entry);
        const rec = item.recommendedPolicy.trim();
        const recUpper = rec.toUpperCase();
        let defaultTarget: ExitRef;
        if (recUpper === 'DIRECT' || recUpper === 'REJECT') {
          defaultTarget = { kind: 'builtin', name: recUpper };
        } else {
          const recLower = rec.toLowerCase();
          const matchedChain = withRs.chains.find((c) => c.name.toLowerCase() === recLower);
          const matchedPolicy = withRs.policies.find((p) => p.name.toLowerCase() === recLower);
          const managed = withRs.policies.find(p => p.defaultProxy);
          if (matchedChain) {
            defaultTarget = { kind: 'chain', chainId: matchedChain.id };
          } else if (matchedPolicy) {
            defaultTarget = { kind: 'policy', policyId: matchedPolicy.id };
          } else if (managed) {
            defaultTarget = { kind: 'policy', policyId: managed.id };
          } else if (withRs.chains[0]) {
            defaultTarget = { kind: 'chain', chainId: withRs.chains[0].id };
          } else if (withRs.policies[0]) {
            defaultTarget = { kind: 'policy', policyId: withRs.policies[0].id };
          } else {
            defaultTarget = { kind: 'builtin', name: 'PROXY' };
          }
        }
        return addRoute(withRs, {
          id: routeId,
          name: shortName,
          matches: [{ kind: 'ruleset', ruleSetId: entry.id }],
          target: defaultTarget,
          enabled: true,
        });
      });
      showToast({ message: `已添加分流「${shortName}」`, variant: 'success' });
      if (committed) {
        handleRouteCreated(committed, routeId);
      }
    },
    [commitEffectiveProject, handleRouteCreated],
  );

  const handleOpenLandingSetup = useCallback((initial?: NodeRef | null) => {
    setLandingSetupInitial(initial ?? null);
    setLandingSetupOpen(true);
  }, []);

  const handleCreateChainFromNode = useCallback(
    (subId: string, nodeName: string) => {
      handleOpenLandingSetup({ kind: 'sub', subscriptionId: subId, nodeName });
    },
    [handleOpenLandingSetup],
  );

  const handleApplyLandingSetup = useCallback(
    (inputs: ApplyLandingSetupInput[]) => {
      const cur = getCurrentProject();
      if (!cur) return '项目已关闭';
      const targetProjectId = cur.id;
      let result: ReturnType<typeof applyLandingBatch> | null = null;
      const committed = commitEffectiveProject((prev) => {
        if (prev.id !== targetProjectId) return prev;
        result = applyLandingBatch(prev, inputs);
        return result.project;
      });
      const applied = result as ReturnType<typeof applyLandingBatch> | null;
      if (!committed || !applied) return '项目已切换，请重试';

      for (const rsId of applied.addedRuleSetIds) {
        const rs = committed.settings.ruleSets.find((item) => item.id === rsId);
        if (rs) fetchInBackground(rs);
      }

      if (applied.createdChainIds[0]) {
        setSelected({ kind: 'chain', id: applied.createdChainIds[0] });
        setRightTab('inspector');
        setShowRightPane(true);
      } else if (applied.createdRouteIds[0] || applied.updatedRouteIds[0]) {
        const rid = applied.createdRouteIds[0] ?? applied.updatedRouteIds[0];
        if (rid && rid !== '__FINAL__') {
          setSelected({ kind: 'route', id: rid });
          setRightTab('inspector');
          setShowRightPane(true);
        }
      }

      const boundTotal = applied.updatedRouteIds.length + applied.createdRouteIds.length;
      const groupNames = applied.updatedPolicyIds
        .map((id) => committed.policies.find((p) => p.id === id)?.name)
        .filter((n): n is string => Boolean(n));
      const skippedNames = applied.skippedPolicyIds
        .map((id) => committed.policies.find((p) => p.id === id)?.name)
        .filter((n): n is string => Boolean(n));
      const bound = [
        boundTotal > 0 ? `${boundTotal} 条分流` : '',
        groupNames.length > 0 ? `组合线路「${groupNames.join('」「')}」` : '',
      ]
        .filter(Boolean)
        .join('和');
      const chainName = applied.createdChainIds[0]
        ? committed.chains.find((c) => c.id === applied.createdChainIds[0])?.name
        : undefined;
      const summary =
        (inputs.length > 1
          ? `已设置 ${inputs.length} 个落地节点，新建 ${applied.createdChainIds.length} 条线路`
          : chainName
          ? `已创建落地线路「${chainName}」${bound ? `，已用于${bound}` : ''}`
          : `已将${bound || ' 0 条分流'}接到所选 VPS 节点`) +
        (skippedNames.length > 0
          ? `；「${skippedNames.join('」「')}」负责连接此线路，不能再将线路加入该组`
          : '');
      showUndoToast(summary, () => {
        if (getCurrentProject()?.id === targetProjectId) undo();
      });
    },
    [commitEffectiveProject, fetchInBackground, getCurrentProject, undo],
  );

  const handleOpenSplitRoute = useCallback(
    (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => {
      setSplitRouteTarget(target);
    },
    [],
  );

  const handleApplySplitRoute = useCallback(
    (input: SplitRouteInput) => {
      const cur = getCurrentProject();
      if (!cur) return;
      const targetProjectId = cur.id;
      let result: SplitRouteResult | null = null;
      const committed = commitEffectiveProject((prev) => {
        if (prev.id !== targetProjectId) return prev;
        result = splitRouteSubset(prev, input);
        return result.project;
      });
      const applied = result as SplitRouteResult | null;
      if (!committed || !applied || !applied.subsetRouteId) return;

      if (applied.addedRuleSetId) {
        const rs = committed.settings.ruleSets.find((item) => item.id === applied.addedRuleSetId);
        if (rs) fetchInBackground(rs);
        else void handleRefreshRuleSet(applied.addedRuleSetId);
      }

      if (applied.createdPolicyId) {
        setSelected({ kind: 'policy', id: applied.createdPolicyId });
      } else {
        setSelected({ kind: 'route', id: applied.subsetRouteId });
      }
      setRightTab('inspector');
      setShowRightPane(true);

      showUndoToast(applied.summary, () => {
        if (getCurrentProject()?.id === targetProjectId) undo();
      });
    },
    [commitEffectiveProject, fetchInBackground, getCurrentProject, handleRefreshRuleSet, undo],
  );

  const useMergedView = mainTab === 'routes' && !advancedRoutes;
  const handleSetSandboxProxyTakeover = useCallback(
    (exit: ExitRef | null) => {
      const sbId = sandboxBoardIdRef.current;
      const cur = getCurrentProject();
      if (!sbId || !cur) return;
      const targetProjectId = cur.id;
      const result = commitToHistory((prev) => {
        if (prev.id !== targetProjectId) return prev;
        return useMergedView ? setStudioTakeover(prev, sbId, exit) : setSandboxProxyTakeover(prev, sbId, exit);
      });
      if (!result || result === cur) return;
      showUndoToast(
        exit ? '已设置 PROXY 默认线路' : '已取消 PROXY 默认线路',
        () => {
          if (getCurrentProject()?.id === targetProjectId) undo();
        },
      );
    },
    [commitToHistory, getCurrentProject, undo, useMergedView],
  );

  const activeRightProject = useMergedView ? studioProject : effectiveProject;
  const switchBoard = (id: string | null) => {
    setActiveBoardId(id);
    setConflictRouteId(null);
    setBrowserTarget(null);
    setSelected(null);
    setRightTab('inspector');
    setShowRightPane(false);
    setReviewOpen(false);
    setDiscardOpen(false);
    setAdvancedRoutes(false);
  };
  const newDraft = () => {
    const id = generateUuid();
    commitToHistory(p => createSandboxBoard(p, { id, name: nextBoardName(p, '草稿') }));
    switchBoard(id);
  };
  const drafts = project ? boardsOf(project).filter(b => b.mode === 'sandbox') : [];
  const toggleDraft = () => {
    if (sandboxBoardId) switchBoard(null);
    else if (drafts.length) switchBoard(drafts[drafts.length - 1].id);
    else newDraft();
  };
  const finishDraft = (options?: Parameters<typeof applySandboxToMain>[2]) => {
    if (!sandboxBoardId || !project) return;
    const id = sandboxBoardId;
    commitToHistory(p => options ? applySandboxToMain(p, id, options).project : removeBoard(p, id));
    switchBoard(null);
    showUndoToast(options ? '已应用草稿' : '已丢弃草稿', () => {
      if (getCurrentProject()?.id === project.id) {
        undo();
        const restored = getCurrentProject();
        if (restored && findBoard(restored, id)) switchBoard(id);
      }
    });
  };
  function switchTab(tab: EditorMainTab) {
    setMainTab(tab);
    setTopologyCommand(undefined);
    setSearchPaths(false);
    setAdvancedRoutes(false);
    setSubAddRequest(0);
    setLibraryRequest(0);
  }
  function topologyAction(action: string) {
    switchTab('topology');
    setTopologyCommand({ action, tick: Date.now() });
  }

  const setRightPaneVisible = (open: boolean) => {
    if (open && selected) setRightTab('inspector');
    setShowRightPane(open);
  };
  const newLineCommands: StudioCommand[] = [
    { id: 'new-group', label: '新建策略组', group: '线路与订阅', icon: Layers3,
      keywords: 'xjclz 新建组合线路 new policy group', action: handleCreatePolicy },
    { id: 'new-chain', label: '新建链路（经前置访问落地）', group: '线路与订阅', icon: Link2,
      keywords: 'xjll 新建中转线路 new chain relay vps', action: () => handleOpenLandingSetup(null) },
  ];
  const canvasCommands: StudioCommand[] = mainTab === 'topology' ? [
    { id: 'cards', label: '添加卡片', icon: FilePlus2, keywords: 'tjkp add card' },
    { id: 'layout', label: '自动排版', icon: LayoutGrid, keywords: 'zdpb auto layout' },
    { id: 'style', label: '连线样式', icon: Spline, keywords: 'lxys line style edge' },
    { id: 'focus', label: '聚焦', icon: Focus, keywords: 'jj focus' },
    { id: 'layers', label: '图层管理', icon: Layers, keywords: 'tcgl layers' },
    { id: 'search', label: '搜索拓扑', icon: Search, keywords: 'sstp search topology' },
    { id: 'detail', label: '详细视图', icon: Network, keywords: 'xxst detail' },
    { id: 'overview', label: '概览', icon: Map, keywords: 'gl overview' },
  ].map(c => ({ ...c, group: '视图', action: () => topologyAction(c.id) })) : [];
  const commands: StudioCommand[] = palette !== 'commands' ? newLineCommands : [
    { id: 'route', label: '添加分流', icon: RouteIcon, group: '常用', keywords: 'tjfl 高级添加分流 add route rule',
      action: () => setDrawer({ id: null }) },
    { id: 'subscription', label: '添加订阅', icon: Cloud, group: '常用', keywords: 'tjdy add subscription airport',
      action: handleRequestAddSubscription },
    { id: 'default', label: '更改默认线路', icon: Waypoints, group: '常用',
      keywords: 'ggmrxl 默认出口 批量更换线路 批量替换 配置默认线路引用 change default line batch replace',
      action: () => setDefaultOpen(true) },
    { id: 'assistant', label: 'AI 助手', icon: Bot, group: '常用', keywords: 'aizs MCP 设置 mcp settings agent assistant',
      action: () => setAgentOpen(true) },
    ...newLineCommands,
    { id: 'library', label: '管理订阅和规则集', icon: Library, group: '线路与订阅',
      keywords: 'gldyhgzj 规则集库 订阅管理 manage subscription ruleset library', action: () => {
        setShowLeftPane(true);
        setSubAddRequest(0);
        setLibraryRequest(n => n + 1);
      } },
    { id: 'left', label: showLeftPane ? '隐藏左栏' : '显示左栏', icon: PanelLeft, group: '视图',
      keywords: 'yczl xszl left sidebar', action: () => setShowLeftPane(!showLeftPane) },
    { id: 'right', label: showRightPane ? '隐藏右栏' : '显示右栏', icon: PanelRight, group: '视图',
      keywords: 'ycyl xsyl right sidebar inspector', action: () => setRightPaneVisible(!showRightPane) },
    ...canvasCommands,
    { id: 'organize', label: '整理分流', group: '工具', icon: ListFilter,
      keywords: 'zlfl 筛选分流路径 高级分流管理 排序 冲突 organize route path filter sort', action: () => {
        switchTab('routes');
        setSearchPaths(true);
      } },
    { id: 'issues', label: '诊断', icon: Stethoscope, group: '工具', keywords: 'zd conflicts diagnose issues',
      action: () => { setRightTab('issues'); setShowRightPane(true); } },
    { id: 'export', label: '导出配置', icon: Download, group: '工具', keywords: 'dcpz export config',
      shortcut: shortcut('E'), action: () => setExportOpen(true) },
    ...(updates.show ? [{ id: 'check-updates', label: '检查更新', icon: RefreshCw, group: '工具' as const,
      keywords: 'jcgx GitHub 版本 升级 update release', action: updates.show }] : []),
    { id: 'draft', label: '新建草稿', icon: FilePlus2, group: '工具', keywords: 'xjcg new draft', action: newDraft },
    ...(activeBoardId ? [{ id: 'main', label: '返回主配置', icon: Home, group: '工具' as const,
      keywords: 'fhzpz main', action: () => switchBoard(null) }] : []),
    ...drafts.filter(b => b.id !== activeBoardId).map(b => ({ id: 'draft:' + b.id, label: b.name, icon: Files,
      group: '工具' as const, keywords: '切换草稿 switch draft', action: () => switchBoard(b.id) })),
    ...(studioProject?.policies ?? []).map(g => ({ id: 'group:' + g.id, label: g.name, icon: Layers3,
      group: '线路与订阅' as const, keywords: '策略组 policy group',
      action: () => { switchTab('routes'); handleSelectObject({ kind: 'policy', id: g.id }); } })),
    ...(studioProject?.chains ?? []).map(c => ({ id: 'chain:' + c.id, label: c.name, icon: GitBranch,
      group: '线路与订阅' as const, keywords: '链路 chain',
      action: () => { switchTab('routes'); handleSelectObject({ kind: 'chain', id: c.id }); } })),
  ];
  const rightPanelEl = activeRightProject ? (
    <RightPanel
      project={activeRightProject}
      secrets={secrets}
      previewTarget={previewTarget}
      activeTab={rightTab}
      onTabChange={(tab) => {
        if (tab === 'tester') {
          setTesterOpen(true);
          return;
        }
        setRightTab(tab);
      }}
      selected={selected}
      onSelect={handleSelectObject}
      conflictRouteId={conflictRouteId}
      browserTarget={browserTarget}
      onOpenRuleSetBrowser={(target) => {
        setBrowserTarget(target);
        if (target) {
          setRightTab('browser');
          setShowRightPane(true);
        }
      }}
      modelIssues={modelIssues}
      analysis={analysis}
      ruleSetCache={ruleSetCache}
      onRefreshRuleSet={handleRefreshRuleSet}
      onRefreshSubscription={(subId, urlOverride) =>
        handleRefreshSubscription(subId, urlOverride ? { urlOverride } : {})
      }
      onCreateChainFromNode={handleCreateChainFromNode}
      onOpenLandingSetup={handleOpenLandingSetup}
      onAddRoute={openAddRoute}
      onSplitRoute={handleOpenSplitRoute}
      proxyTakeoverExit={useMergedView ? draftPreview?.proxyTakeover?.targetExit : sandboxProxyTakeoverExit}
      onSetProxyTakeover={sandboxBoardId ? handleSetSandboxProxyTakeover : undefined}
      onSetSecret={(key, value) => setSecret(key, value, activeRightProject.id)}
      onChangeProject={useMergedView ? editStudio : commitEffectiveProject}
      onRequestDeleteChain={handleDeleteSelected}
      onUndo={undo}
      onTesterQueryChange={setTesterQuery}
      draftMain={sandboxBoardId && project ? project : undefined}
      onClose={() => setRightPaneVisible(false)}
    />
  ) : null;

  return (
    <div
      style={{ backgroundColor: 'var(--bg-app)', color: 'var(--text-primary)' }}
      className="flex h-screen w-screen flex-col overflow-hidden"
    >
      {screen === 'home' && (
        <HomeView
          onCheckUpdates={updates.show}
          onOpenProject={handleOpenProjectById}
          onOpenLoadedProject={handleOpenLoadedProject}
          onCreateBlank={handleCreateBlank}
          onImportCompleted={(res) => void handleImportCompleted(res)}
          onCreateFromSubscription={handleCreateFromSubscription}
        />
      )}

      {screen === 'import-confirm' && pendingImport && project && (
        <ImportConfirmView
          importResult={pendingImport}
          project={project}
          secrets={secrets}
          onUpdateProject={(updater) => commitProject(updater)}
          onSetSecret={(key, val) => setSecret(key, val, project.id)}
          onDeleteSecret={(key) => deleteSecret(key, project.id)}
          onFinish={() => {
            setPendingImport(null);
            setScreen('editor');
            void saveNow({ force: true });
          }}
          onCancel={() => void handleCancelImport()}
        />
      )}

      {screen === 'editor' && project && studioProject && (
        <NoteEditor.Provider value={editNote}>
          <TopBar
            onOpenMcp={() => setAgentOpen(true)}
            project={project}
            saveStatus={saveStatus}
            isDraft={Boolean(sandboxBoardId)}
            tab={mainTab}
            onTab={switchTab}
            tester={
              <TopRuleTester
                open={testerOpen}
                onOpenChange={setTesterOpen}
                key={project.id + ':' + (sandboxBoardId ?? 'main')}
                onDownloadRuleSet={fetchRuleSetContent}
                simulation={sandboxBoardId ? { main: project, boardId: sandboxBoardId } : undefined}
                project={effectiveProject ?? project}
                secrets={secrets}
                previewTarget={previewTarget}
                ruleSetCache={ruleSetCache}
                testerQuery={testerQuery}
                onTesterQueryChange={setTesterQuery}
                onSelect={handleSelectObject}
                onOpenRuleSetBrowser={(target) => {
                  setBrowserTarget(target);
                  if (target) {
                    setRightTab('browser');
                    setShowRightPane(true);
                  }
                }}
              />
            }
            onCommands={() => setPalette('commands')}
            onDraft={toggleDraft}
            saveError={saveError}
            canUndo={canUndo}
            canRedo={canRedo}
            onBackHome={() => void handleBackHome()}
            onRenameProject={(name) => commitProject((p) => ({ ...p, name }))}
            onExportProjectFile={() => void handleExportProjectFile()}
            onNewProject={handleCreateBlank}
            onUndo={undo}
            onRedo={redo}
            onSaveNow={() => {
              void saveNow({ force: true }).then((ok) => {
                if (ok) showToast({ message: '项目已保存', variant: 'success', durationMs: 2000 });
              });
            }}
            onOpenExport={() => setExportOpen(true)}
          />

          {draftPreview && <div className="studio-draft">
            <strong>{sandboxBoardName}</strong>
            <span>·　{draftCount} 项更改 · 应用前不影响当前配置</span>
            <button onClick={() => setReviewOpen(true)}>查看更改</button>
            <button onClick={() => setDiscardOpen(true)}>丢弃</button>
            <button disabled={!draftCount} onClick={() => {
              const overrides = [...draftPreview.routes, ...draftPreview.policies, ...draftPreview.chains]
                .some(item => item.targetMainId);
              if (overrides || draftPreview.proxyTakeover) setReviewOpen(true);
              else finishDraft({ keepBoard: false });
            }}>应用</button>
          </div>}

          <div className="flex min-h-0 flex-1 overflow-hidden">
            {showLeftPane && (
              <LeftSidebar
                onCollapse={() => setShowLeftPane(false)}
                project={activeRightProject ?? project}
                libraryRequest={libraryRequest}
                onCreateLine={() => setPalette('line')}
                onChangeDefault={() => setDefaultOpen(true)}
                secrets={secrets}
                selected={selected}
                refreshingSubIds={refreshingSubIds}
                addRequest={subAddRequest}
                onSelect={handleSelectObject}
                onChangeProject={useMergedView ? editStudio : commitEffectiveProject}
                onSetSecret={(key, value) => setSecret(key, value, project.id)}
                onRefreshSubscription={(subId) => handleRefreshSubscription(subId)}
                onOpenRuleSetBrowser={(ruleSetId) => handleOpenRuleSetBrowser(ruleSetId)}
                onAddCatalogRuleSetToRoute={handleAddCatalogRuleSetToRoute}
                onSearchPublic={(query) => { setPublicQuery(query); openAddRoute(); }}
                onCreateChainFromNode={handleCreateChainFromNode}
                onOpenLandingSetup={handleOpenLandingSetup}
              />
            )}

            {/* Center Workspace: [分流] [拓扑] */}
            <main className="relative isolate flex min-w-0 flex-1 flex-col overflow-hidden">
              <AgentWorkspace changes={agentChanges} projectId={project.id} onLocate={() => switchTab('topology')}>
              <div className="relative min-h-0 flex-1 overflow-hidden">
                {mainTab === 'routes' && !advancedRoutes ? (
                  <LineRoutes
                    key={project.id + ':' + sandboxBoardId}
                    project={studioProject}
                    analysis={analysis}
                    main={project}
                    draft={!!sandboxBoardId}
                    onChange={editStudio}
                    onEdit={id => setDrawer({ id })}
                    searchPaths={searchPaths}
                    onCloseSearch={() => setSearchPaths(false)}
                    onOrganize={() => setSearchPaths(true)}
                    onSortRoutes={() => setAdvancedRoutes(true)}
                    onBatch={setBatchMode}
                    onSelect={handleSelectObject}
                  />
                ) : mainTab === 'routes' ? (
                  <div className="flex h-full flex-col">
                    <button className="self-start px-4 py-2 text-xs text-[var(--accent)]"
                      onClick={() => setAdvancedRoutes(false)}>← 返回分流</button>
                    <div className="min-h-0 flex-1">
                      <RoutesView
                        project={activeRightProject ?? project}
                        previewTarget={previewTarget}
                        analysis={analysis}
                        modelIssues={modelIssues}
                        selected={selected}
                        onSelect={handleSelectObject}
                        onChangeProject={(updater) => commitEffectiveProject(updater)}
                        onOpenAddRoute={() => openAddRoute()}
                        onOpenRuleSetBrowser={handleOpenRuleSetBrowser}
                        onOpenConflictDetail={handleOpenConflictDetail}
                      />
                    </div>
                  </div>
                ) : (
                  <TopologyView
                    command={topologyCommand}
                    project={project}
                    previewTarget={previewTarget}
                    analysis={analysis}
                    ruleSetCache={ruleSetCache}
                    selected={selected}
                    onSelect={handleSelectObject}
                    onChangeProject={(updater) => commitProject(updater)}
                    onUndo={undo}
                    onOpenRuleSetBrowser={handleOpenRuleSetBrowser}
                    refreshingSubIds={refreshingSubIds}
                    onAddRoute={openAddRoute}
                    onCreatePolicy={handleCreatePolicy}
                    onAddSubscription={handleRequestAddSubscription}
                    onRefreshSubscription={(subId) => void handleRefreshSubscription(subId)}
                    onRefreshRuleSet={handleRefreshRuleSet}
                    onCreateChainFromNode={handleCreateChainFromNode}
                    onOpenLandingSetup={() => handleOpenLandingSetup(null)}
                  />
                )}
              </div>
              </AgentWorkspace>
            </main>

            {/* Give the canvas and the inspector disjoint scroll and paint areas. */}
            {showRightPane && rightPanelEl}
          </div>

          {palette && <CommandPalette title={palette === 'commands' ? '命令面板' : '新建线路'}
            items={commands} projectId={project.id} project={studioProject} onClose={() => setPalette(null)} />}
          {drawer && <RouteDrawer project={studioProject} routeId={drawer.id}
            mainRouteInDraft={!!sandboxBoardId && project.routes.some(r => r.id === drawer.id)}
            cache={ruleSetCache} target={previewTarget}
            onChange={update => {
              const result = editStudio(update);
              if (!result || drawer.id !== null) return;
              const current = sandboxBoardId ? projectForBoard(result, sandboxBoardId) : result;
              const added = current.routes.find(r => !studioProject.routes.some(old => old.id === r.id));
              if (added) handleRouteCreated(current, added.id);
            }}
            onClose={() => setDrawer(null)}
            onAdvanced={() => {
              setDrawer(null);
              if (drawer.id) {
                switchTab('routes');
                handleSelectObject({ kind: 'route', id: drawer.id });
              } else openAddRoute();
            }}
          />}
          {defaultOpen && <DefaultLineDialog project={studioProject} onChange={editStudio} onBatch={setBatchMode}
            onClose={() => setDefaultOpen(false)} />}
          {batchMode && <ReferenceDialog project={studioProject} mode={batchMode}
            commit={editStudio} close={() => setBatchMode(null)} undo={undo} />}
          {reviewOpen && draftPreview && <ApplySandboxModal open project={project}
            boardName={draftPreview.boardName} preview={draftPreview}
            onClose={() => setReviewOpen(false)} onConfirm={finishDraft} />}
          {discardOpen && draftPreview && <DiscardDraftDialog name={draftPreview.boardName}
            onClose={() => setDiscardOpen(false)} onConfirm={() => finishDraft()} />}

          <AgentAccessModal open={agentOpen} onClose={() => setAgentOpen(false)} />

          <AddRouteModal
            open={addRouteOpen}
            onClose={() => { setAddRouteOpen(false); setPublicQuery(undefined); }}
            target={previewTarget}
            initialPublicQuery={publicQuery}
            initialExit={addRouteExit}
            project={effectiveProject ?? project}
            onChangeProject={(updater) => commitEffectiveProject(updater)}
            onRouteCreated={handleRouteCreated}
          />

          {landingSetupOpen && <LandingSetupModal
            open
            project={effectiveProject ?? project}
            initialLanding={landingSetupInitial}
            isDraft={Boolean(sandboxBoardId)}
            onClose={() => setLandingSetupOpen(false)}
            onApply={handleApplyLandingSetup}
            onRequestAddSubscription={handleRequestAddSubscription}
          />}

          <SplitRouteModal
            open={Boolean(splitRouteTarget)}
            project={effectiveProject ?? project}
            previewTarget={previewTarget}
            ruleSetCache={ruleSetCache}
            initialParentRouteId={splitRouteTarget?.parentRouteId}
            initialExitRef={splitRouteTarget?.exitRef}
            onClose={() => setSplitRouteTarget(null)}
            onApplySplit={handleApplySplitRoute}
            onOpenLandingSetup={() => {
              setSplitRouteTarget(null);
              handleOpenLandingSetup(null);
            }}
          />

          <ExportModal
            ruleSetCache={ruleSetCache}
            open={exportOpen}
            onClose={() => setExportOpen(false)}
            project={project}
            secrets={secrets}
            initialTarget={previewTarget}
            onTargetChange={setPreviewTarget}
            sandboxBoardName={sandboxBoardName}
          />
        </NoteEditor.Provider>
      )}

      {pendingDelete && (
        <dialog
          ref={(element) => { if (element && !element.open) element.showModal(); }}
          role="dialog"
          aria-labelledby="delete-chain-title"
          onCancel={() => setPendingDelete(null)}
          className="m-auto w-96 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] shadow-xl backdrop:bg-black/30"
        >
          <h2 id="delete-chain-title" className="break-words text-sm font-semibold">删除线路「{pendingDelete.name}」？</h2>
          <p className="mt-2 text-xs text-[var(--text-muted)]">
            {pendingDelete.boardId ? '当前草稿' : '主配置'} · 引用此线路的分流可能受影响
          </p>
          <div className="mt-5 flex justify-end gap-2 text-xs">
            <button type="button" className="rounded-md border border-[var(--border-subtle)] px-3 py-1.5" onClick={() => setPendingDelete(null)}>取消</button>
            <button type="button" className="rounded-md bg-[var(--danger)] px-3 py-1.5 text-white" onClick={confirmDeleteChain}>确认删除</button>
          </div>
        </dialog>
      )}
      {updates.open && <AppUpdateDialog request={updates.request} install={installer.install} onClose={updates.close} />}
      <ToastHost />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <ProjectStoreProvider>
      <RocketStudioApp />
    </ProjectStoreProvider>
  );
};

export default App;
