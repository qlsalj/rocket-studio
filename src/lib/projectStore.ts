import { createRuleDownloader, readProjectCache } from './ruleDownloads';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  analyzeRoutes,
  computeAnalysisCacheKey,
  type AnalysisResult,
  type RuleSetContentMap,
} from '@shared/analysis/index';
import type {
  AnalysisWorkerRequest,
  AnalysisWorkerResponse,
} from '@shared/analysis/analysis.worker';
import { createEmptyProject } from '@shared/model/defaults';
import { inferRegionFromNodeName } from '@shared/shadowrocket-spec';
import type { CompileTarget, Project } from '@shared/model/types';
import {
  projectLoad,
  projectSave,
  secretDelete,
  secretGetMany,
  secretSet,
  secretStorageStatus,
  stripUrlsFromError,
  type CredentialStorageStatus,
  toTauriCommandError,
  type ProjectSummary,
  type RulesetFetchResult,
} from './tauri';

// ---------- Constants ----------

export const HISTORY_LIMIT = 50;
export const AUTO_SAVE_DEBOUNCE_MS = 800;
export const ANALYSIS_DEBOUNCE_MS = 500;
export const DEFAULT_UNDO_TOAST_MS = 5000;

// ---------- Types ----------

export type SaveStatus = 'temporary' | 'idle' | 'saving' | 'saved' | 'error';

export interface ProjectHistory {
  past: Project[];
  present: Project | null;
  future: Project[];
}

export interface RuleSetCacheEntry {
  text: string;
  sha256: string;
  fetchedAt: string;
  error?: string;
}

export type RuleSetCacheMap = Record<string, RuleSetCacheEntry>;

export interface CommitProjectOptions {
  /** Whether to push the previous project onto undo history (default: true) */
  recordHistory?: boolean;
  /** Whether to refresh `project.updatedAt` to now (default: true) */
  touchUpdatedAt?: boolean;
}

export interface OpenProjectOptions {
  /** Mark the opened project as dirty to trigger auto-save (default: false) */
  markDirty?: boolean;
  /** Only for a new blank project. The first edit or explicit Save creates its file. */
  deferFirstSave?: boolean;
}

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  message: string;
  variant: ToastVariant;
  durationMs: number;
  createdAt: number;
  onUndo?: () => void;
  undoLabel?: string;
}

export interface ShowToastOptions {
  message: string;
  variant?: ToastVariant;
  durationMs?: number;
  onUndo?: () => void;
  undoLabel?: string;
}

export interface UseRouteAnalysisOptions {
  debounceMs?: number;
  useWorker?: boolean;
}

export interface RouteAnalysisState {
  analysis: AnalysisResult | null;
  analyzing: boolean;
  analysisError: string | null;
  runAnalysisNow: () => Promise<AnalysisResult | null>;
}

export interface UseProjectStoreOptions {
  initialProject?: Project | null;
  initialSecrets?: Record<string, string>;
  initialTarget?: CompileTarget;
  autoSaveDebounceMs?: number;
  analysisDebounceMs?: number;
  useAnalysisWorker?: boolean;
}

export interface SecretsStoreSlice {
  secrets: Record<string, string>;
  setSecret: (key: string, value: string, projectId?: string) => Promise<void>;
  deleteSecret: (key: string, projectId?: string) => Promise<void>;
  setSecretsBatch: (entries: Record<string, string>, projectId?: string) => Promise<void>;
  reloadSecrets: (projectOverride?: Project) => Promise<Record<string, string>>;
}

export interface ToastsStoreSlice {
  toasts: ToastItem[];
  showUndoToast: (message: string, onUndo: () => void, durationMs?: number) => string;
  showToast: (options: ShowToastOptions) => string;
  dismissToast: (id: string) => void;
  executeToastUndo: (id: string) => void;
  clearAllToasts: () => void;
}

export interface ProjectStore extends SecretsStoreSlice, ToastsStoreSlice, RouteAnalysisState {
  credentialStorage: CredentialStorageStatus;

  history: ProjectHistory;
  project: Project | null;
  canUndo: boolean;
  canRedo: boolean;
  saveStatus: SaveStatus;
  saveError: string | null;
  lastSavedSummary: ProjectSummary | null;
  previewTarget: CompileTarget;
  ruleSetCache: RuleSetCacheMap;
  /** Synchronous read of the latest committed project (ahead of React render). */
  getCurrentProject: () => Project | null;
  /** True when the open project has unpersisted edits, a pending debounce, an in-flight save, or a save error. */
  hasUnsavedChanges: () => boolean;
  openProject: (
    project: Project,
    initialSecrets?: Record<string, string>,
    options?: OpenProjectOptions,
  ) => void;
  createProject: (name?: string, initialSecrets?: Record<string, string>) => Project;
  loadProjectById: (id: string) => Promise<Project>;
  closeProject: () => void;
  /** Returns the project as stored after the edit, or null when nothing changed. */
  commitProject: (updater: (prev: Project) => Project, options?: CommitProjectOptions) => Project | null;
  undo: () => void;
  redo: () => void;
  saveNow: (options?: { force?: boolean }) => Promise<boolean>;
  setPreviewTarget: (target: CompileTarget) => void;
  setRuleSetCacheEntry: (key: string, entry: RuleSetCacheEntry) => void;
  fetchRuleSetContent: (url: string, force?: boolean) => Promise<RulesetFetchResult>;
  clearRuleSetCache: () => void;
}

// ---------- Serialized Save & Window-Close Flush Controllers ----------

export interface ProjectSaveControllerDeps {
  getProject: () => Project | null;
  save: (project: Project) => Promise<ProjectSummary>;
  debounceMs?: number;
  onStatusChange?: (status: SaveStatus, error: string | null) => void;
  onSavedSummary?: (summary: ProjectSummary) => void;
}

export interface ProjectSaveController {
  markDirty: () => void;
  resetSession: (opts: OpenProjectOptions & { hasProject: boolean }) => void;
  cancelPendingTimer: () => void;
  hasUnsavedChanges: () => boolean;
  flush: (opts?: { force?: boolean }) => Promise<boolean>;
  getSessionId: () => number;
}

/**
 * Serializes disk writes per project ID so concurrent autosaves / manual saves can
 * never race out of order, and loops if new edits arrive mid-save so `flush()` only
 * resolves `true` once the latest dirty revision is durably saved.
 */
export function createProjectSaveController(
  deps: ProjectSaveControllerDeps,
): ProjectSaveController {
  const debounceMs = deps.debounceMs ?? AUTO_SAVE_DEBOUNCE_MS;
  let sessionId = 0;
  let dirtyVersion = 0;
  let savedVersion = 0;
  let status: SaveStatus = 'idle';
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeLoopPromise: Promise<boolean> | null = null;
  let activeLoopSession: number | null = null;
  const inFlightByProjectId = new Map<string, Promise<void>>();

  const cancelPendingTimer = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const setStatus = (nextStatus: SaveStatus, nextError: string | null) => {
    status = nextStatus;
    deps.onStatusChange?.(nextStatus, nextError);
  };

  const scheduleDebouncedSave = () => {
    cancelPendingTimer();
    if (!deps.getProject() || dirtyVersion <= savedVersion) return;
    const expectedSession = sessionId;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (sessionId === expectedSession) {
        void flush({ force: false });
      }
    }, debounceMs);
  };

  const flush = async (opts: { force?: boolean } = {}): Promise<boolean> => {
    cancelPendingTimer();
    const cur = deps.getProject();
    if (!cur) return false;

    const targetSession = sessionId;
    const force = Boolean(opts.force);

    if (
      !force &&
      dirtyVersion <= savedVersion &&
      status !== 'error' &&
      activeLoopSession !== targetSession
    ) {
      return true;
    }

    if (activeLoopPromise && activeLoopSession === targetSession) {
      const prevOk = await activeLoopPromise;
      if (sessionId !== targetSession) return false;
      if (!prevOk) return false;
      if (dirtyVersion > savedVersion || (force && status !== 'saved')) {
        return flush({ force });
      }
      return true;
    }

    let needForce = force;
    let loop!: Promise<boolean>;
    loop = (async (): Promise<boolean> => {
      try {
        while (true) {
          if (sessionId !== targetSession) return false;
          const snapshotBeforeWait = deps.getProject();
          if (!snapshotBeforeWait) return false;

          const shouldWrite = needForce || dirtyVersion > savedVersion || status === 'error';
          if (!shouldWrite) {
            setStatus('saved', null);
            return true;
          }

          cancelPendingTimer();
          needForce = false;
          setStatus('saving', null);

          const prevWrite = inFlightByProjectId.get(snapshotBeforeWait.id);
          if (prevWrite) {
            await prevWrite.catch(() => undefined);
            if (sessionId !== targetSession) return false;
          }

          const targetProject = deps.getProject();
          if (!targetProject || sessionId !== targetSession) return false;
          const versionAtStart = dirtyVersion;

          let releaseGate!: () => void;
          const gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          inFlightByProjectId.set(targetProject.id, gate);

          let summary: ProjectSummary;
          try {
            summary = await deps.save(targetProject);
          } catch (err) {
            if (sessionId === targetSession) {
              const tauriErr = toTauriCommandError(err, 'SAVE_ERROR');
              setStatus('error', tauriErr.message);
            }
            return false;
          } finally {
            releaseGate();
            if (inFlightByProjectId.get(targetProject.id) === gate) {
              inFlightByProjectId.delete(targetProject.id);
            }
          }

          if (sessionId !== targetSession) return false;
          savedVersion = Math.max(savedVersion, versionAtStart);
          deps.onSavedSummary?.(summary);

          if (dirtyVersion > savedVersion) {
            // Edits landed while this write was in flight: loop immediately.
            continue;
          }

          setStatus('saved', null);
          return true;
        }
      } finally {
        if (activeLoopPromise === loop) {
          activeLoopPromise = null;
          activeLoopSession = null;
        }
      }
    })();

    activeLoopPromise = loop;
    activeLoopSession = targetSession;
    return loop;
  };

  return {
    markDirty() {
      dirtyVersion += 1;
      if (status === 'temporary' || status === 'saved') setStatus('idle', null);
      scheduleDebouncedSave();
    },
    resetSession({ hasProject, markDirty: shouldMarkDirty = false, deferFirstSave = false }) {
      cancelPendingTimer();
      sessionId += 1;
      if (!hasProject) {
        savedVersion = dirtyVersion;
        setStatus('idle', null);
        return;
      }
      if (shouldMarkDirty) {
        dirtyVersion += 1;
        setStatus('idle', null);
        scheduleDebouncedSave();
      } else {
        // A pristine blank has no unsaved edits. Navigation and close use a
        // normal flush, while the Save button and Cmd+S explicitly force one.
        savedVersion = dirtyVersion;
        setStatus(deferFirstSave ? 'temporary' : 'saved', null);
      }
    },
    cancelPendingTimer,
    hasUnsavedChanges() {
      if (!deps.getProject()) return false;
      return (
        dirtyVersion > savedVersion ||
        debounceTimer !== null ||
        activeLoopSession === sessionId ||
        status === 'error'
      );
    },
    flush,
    getSessionId: () => sessionId,
  };
}

export interface CloseRequestedEventLike {
  preventDefault: () => void;
}

export interface WindowCloseControllerDeps {
  hasProject: () => boolean;
  hasUnsavedChanges: () => boolean;
  saveNow: () => Promise<boolean>;
  destroyWindow: () => Promise<void> | void;
  onSaveFailed: (forceClose: () => void) => void;
}

/**
 * Coordinates desktop window close / Cmd+Q flush with a re-entrancy guard so
 * rapid double-close clicks cannot bypass an in-flight save and destroy the window.
 */
export function createWindowCloseController(deps: WindowCloseControllerDeps) {
  let forceClosing = false;
  let closeInFlight = false;

  const triggerForceClose = () => {
    forceClosing = true;
    void Promise.resolve(deps.destroyWindow()).catch(() => undefined);
  };

  return {
    handleCloseRequested: async (event: CloseRequestedEventLike): Promise<'allow' | 'prevented'> => {
      if (forceClosing) return 'allow';
      if (closeInFlight) {
        event.preventDefault();
        return 'prevented';
      }
      if (!deps.hasProject() || !deps.hasUnsavedChanges()) {
        return 'allow';
      }

      closeInFlight = true;
      let saved = true;
      try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          if (!deps.hasProject() || !deps.hasUnsavedChanges()) {
            saved = true;
            break;
          }
          saved = await deps.saveNow();
          if (!saved) break;
        }
      } catch {
        saved = false;
      } finally {
        closeInFlight = false;
      }

      if (saved && (!deps.hasProject() || !deps.hasUnsavedChanges())) {
        return 'allow';
      }

      event.preventDefault();
      deps.onSaveFailed(triggerForceClose);
      return 'prevented';
    },
    isClosing: () => closeInFlight,
  };
}

// ---------- Pure History & Secret Key Helpers ----------

export function createInitialHistory(present: Project | null = null): ProjectHistory {
  return { past: [], present, future: [] };
}

export function pushProjectHistory(
  history: ProjectHistory,
  updater: (prev: Project) => Project,
  options: CommitProjectOptions = {},
): ProjectHistory {
  const { recordHistory = true, touchUpdatedAt = true } = options;
  if (!history.present) return history;

  const updated = updater(history.present);
  if (updated === history.present) return history;

  const nextPresent: Project = touchUpdatedAt
    ? { ...updated, updatedAt: new Date().toISOString() }
    : updated;

  if (!recordHistory) {
    return { ...history, present: nextPresent };
  }

  const nextPast = [...history.past.slice(-(HISTORY_LIMIT - 1)), history.present];
  return {
    past: nextPast,
    present: nextPresent,
    future: [],
  };
}

export function undoProjectHistory(history: ProjectHistory): ProjectHistory {
  if (!history.present || history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1];
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future.slice(0, HISTORY_LIMIT - 1)],
  };
}

export function redoProjectHistory(history: ProjectHistory): ProjectHistory {
  if (!history.present || history.future.length === 0) return history;
  const next = history.future[0];
  return {
    past: [...history.past.slice(-(HISTORY_LIMIT - 1)), history.present],
    present: next,
    future: history.future.slice(1),
  };
}

export function collectProjectSecretKeys(project: Project): string[] {
  const keys = new Set<string>();
  for (const sub of project.subscriptions) {
    if (sub.urlSecretRef?.trim()) {
      keys.add(sub.urlSecretRef.trim());
    }
  }
  for (const node of project.manualNodes) {
    if (node.uriSecretRef?.trim()) {
      keys.add(node.uriSecretRef.trim());
    }
  }
  return [...keys];
}

// ---------- Global 5-Second Undoable Toast Store (Section 13.12) ----------

let toastSeq = 0;
let toastSnapshot: ToastItem[] = [];
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
const toastListeners = new Set<() => void>();

function emitToastChange(): void {
  for (const listener of toastListeners) {
    listener();
  }
}

function subscribeToasts(listener: () => void): () => void {
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

function getToastsSnapshot(): ToastItem[] {
  return toastSnapshot;
}

export function dismissToast(id: string): void {
  const timer = toastTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    toastTimers.delete(id);
  }
  const next = toastSnapshot.filter((t) => t.id !== id);
  if (next.length !== toastSnapshot.length) {
    toastSnapshot = next;
    emitToastChange();
  }
}

export function clearAllToasts(): void {
  for (const timer of toastTimers.values()) {
    clearTimeout(timer);
  }
  toastTimers.clear();
  if (toastSnapshot.length > 0) {
    toastSnapshot = [];
    emitToastChange();
  }
}

export function showToast(options: ShowToastOptions): string {
  toastSeq += 1;
  const id = `toast-${toastSeq}`;
  const durationMs = options.durationMs ?? DEFAULT_UNDO_TOAST_MS;
  const item: ToastItem = {
    id,
    message: options.message,
    variant: options.variant ?? 'info',
    durationMs,
    createdAt: Date.now(),
    onUndo: options.onUndo,
    undoLabel: options.undoLabel ?? (options.onUndo ? '撤销' : undefined),
  };

  toastSnapshot = [...toastSnapshot, item];
  emitToastChange();

  if (durationMs > 0) {
    const timer = setTimeout(() => {
      dismissToast(id);
    }, durationMs);
    toastTimers.set(id, timer);
  }

  return id;
}

/**
 * Show a 5-second undoable toast notification (Section 13.12).
 * Returns the toast ID so callers may dismiss it programmatically if needed.
 */
export function showUndoToast(
  message: string,
  onUndo: () => void,
  durationMs = DEFAULT_UNDO_TOAST_MS,
): string {
  return showToast({
    message,
    variant: 'info',
    durationMs,
    onUndo,
    undoLabel: '撤销',
  });
}

/**
 * Trigger a toast's undo handler once and immediately dismiss the toast.
 */
export function executeToastUndo(id: string): void {
  const target = toastSnapshot.find((t) => t.id === id);
  if (!target) return;
  dismissToast(id);
  target.onUndo?.();
}

export function useToasts(): ToastsStoreSlice {
  const toasts = useSyncExternalStore(subscribeToasts, getToastsSnapshot, getToastsSnapshot);
  return useMemo(
    () => ({
      toasts,
      showUndoToast,
      showToast,
      dismissToast,
      executeToastUndo,
      clearAllToasts,
    }),
    [toasts],
  );
}

// ---------- Analysis Worker Runner ----------

interface AnalysisRunner {
  analyze: (
    project: Project,
    target: CompileTarget,
    ruleSetContents: RuleSetContentMap,
  ) => Promise<AnalysisResult>;
  dispose: () => void;
}

export function toRuleSetContentMap(cache: RuleSetCacheMap): RuleSetContentMap {
  const out: RuleSetContentMap = {};
  for (const [key, entry] of Object.entries(cache)) {
    out[key] = {
      text: entry.text,
      sha256: entry.sha256,
      error: entry.error,
    };
  }
  return out;
}

function createAnalysisRunner(useWorker: boolean): AnalysisRunner {
  let worker: Worker | null = null;
  let workerBroken = false;
  let reqCounter = 0;
  const pending = new Map<
    number,
    { resolve: (res: AnalysisResult) => void; reject: (err: Error) => void }
  >();
  const syncCache = new Map<string, AnalysisResult>();

  const runSync = (
    project: Project,
    target: CompileTarget,
    ruleSetContents: RuleSetContentMap,
  ): AnalysisResult => {
    const cacheKey = computeAnalysisCacheKey(project, target, ruleSetContents);
    const cached = syncCache.get(cacheKey);
    if (cached) return cached;

    const result = analyzeRoutes(project, target, ruleSetContents);
    syncCache.set(cacheKey, result);
    if (syncCache.size > 16) {
      const oldest = syncCache.keys().next().value;
      if (oldest !== undefined) syncCache.delete(oldest);
    }
    return result;
  };

  const ensureWorker = (): Worker | null => {
    if (!useWorker || workerBroken || typeof Worker === 'undefined') {
      return null;
    }
    if (worker) return worker;
    try {
      const w = new Worker(
        new URL('../../shared/analysis/analysis.worker.ts', import.meta.url),
        { type: 'module' },
      );
      w.onmessage = (event: MessageEvent<AnalysisWorkerResponse>) => {
        const msg = event.data;
        const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        if (msg.type === 'result') {
          entry.resolve(msg.result);
        } else if (msg.type === 'error') {
          entry.reject(new Error(msg.error));
        }
      };
      w.onerror = () => {
        workerBroken = true;
        w.terminate();
        worker = null;
        for (const [id, entry] of pending.entries()) {
          pending.delete(id);
          entry.reject(new Error('Analysis worker failed'));
        }
      };
      worker = w;
      return worker;
    } catch {
      workerBroken = true;
      return null;
    }
  };

  return {
    async analyze(project, target, ruleSetContents) {
      const w = ensureWorker();
      if (!w) {
        return runSync(project, target, ruleSetContents);
      }

      reqCounter += 1;
      const id = reqCounter;
      const request: AnalysisWorkerRequest = {
        id,
        type: 'analyze',
        project,
        target,
        ruleSetContents,
      };

      try {
        return await new Promise<AnalysisResult>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          w.postMessage(request);
        });
      } catch {
        // Gracefully fall back to synchronous analysis if the worker crashes
        return runSync(project, target, ruleSetContents);
      }
    },

    dispose() {
      if (worker) {
        worker.terminate();
        worker = null;
      }
      pending.clear();
      syncCache.clear();
    },
  };
}

/**
 * Debounced (500ms) route overlap and shadowing analysis hook backed by
 * `shared/analysis/analysis.worker.ts` with automatic synchronous fallback.
 */
export function useRouteAnalysis(
  project: Project | null,
  target: CompileTarget,
  ruleSetCache: RuleSetCacheMap,
  options: UseRouteAnalysisOptions = {},
): RouteAnalysisState {
  const debounceMs = options.debounceMs ?? ANALYSIS_DEBOUNCE_MS;
  const useWorker = options.useWorker ?? true;

  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);

  const runnerRef = useRef<AnalysisRunner | null>(null);
  const runSeqRef = useRef(0);
  const lastKeyRef = useRef<string | null>(null);
  const latestInputsRef = useRef({ project, target, ruleSetCache });
  latestInputsRef.current = { project, target, ruleSetCache };

  useEffect(() => {
    const runner = createAnalysisRunner(useWorker);
    runnerRef.current = runner;
    return () => {
      runner.dispose();
      runnerRef.current = null;
    };
  }, [useWorker]);

  const executeAnalysis = useCallback(async (force = false): Promise<AnalysisResult | null> => {
    const { project: curProject, target: curTarget, ruleSetCache: curCache } =
      latestInputsRef.current;

    if (!curProject) {
      lastKeyRef.current = null;
      setAnalysis(null);
      setAnalyzing(false);
      setAnalysisError(null);
      return null;
    }

    const contentMap = toRuleSetContentMap(curCache);
    const cacheKey = computeAnalysisCacheKey(curProject, curTarget, contentMap);
    if (!force && cacheKey === lastKeyRef.current) {
      setAnalyzing(false);
      return null;
    }

    const runner = runnerRef.current;
    if (!runner) return null;

    const seq = ++runSeqRef.current;
    setAnalyzing(true);
    setAnalysisError(null);

    try {
      const result = await runner.analyze(curProject, curTarget, contentMap);
      if (seq !== runSeqRef.current) return null;
      lastKeyRef.current = cacheKey;
      setAnalysis(result);
      setAnalyzing(false);
      return result;
    } catch (err) {
      if (seq !== runSeqRef.current) return null;
      setAnalysisError(err instanceof Error ? err.message : String(err));
      setAnalyzing(false);
      return null;
    }
  }, []);

  const lastProjectIdRef = useRef<string | null>(project?.id ?? null);

  useEffect(() => {
    if (!project) {
      runSeqRef.current += 1;
      lastKeyRef.current = null;
      lastProjectIdRef.current = null;
      setAnalysis(null);
      setAnalyzing(false);
      setAnalysisError(null);
      return;
    }

    if (lastProjectIdRef.current !== project.id) {
      runSeqRef.current += 1;
      lastKeyRef.current = null;
      lastProjectIdRef.current = project.id;
      setAnalysis(null);
      setAnalyzing(false);
      setAnalysisError(null);
    }

    const timer = setTimeout(() => {
      void executeAnalysis(false);
    }, debounceMs);

    return () => clearTimeout(timer);
  }, [project, target, ruleSetCache, debounceMs, executeAnalysis]);

  const runAnalysisNow = useCallback(() => executeAnalysis(true), [executeAnalysis]);

  return {
    analysis,
    analyzing,
    analysisError,
    runAnalysisNow,
  };
}

export function inferPreferredTarget(project: Project): CompileTarget {
  try {
    const saved = localStorage.getItem(`rocket.target.${project.id}`);
    if (saved === 'shadowrocket' || saved === 'mihomo') return saved;
  } catch {
    // ignore storage errors in restricted environments
  }
  const hasSrOrigin =
    project.settings.shadowrocket.generalBase === 'imported' ||
    Boolean(project.passthrough?.shadowrocket) ||
    project.subscriptions.some((s) => s.shadowrocketMode === 'app');
  const hasMihomoOrigin = Boolean(project.passthrough?.mihomo);
  if (hasMihomoOrigin && !hasSrOrigin) return 'mihomo';
  return 'shadowrocket';
}

// ---------- Main Project Store Hook ----------

/**
 * Recompute cached node regions with the current flag-first `inferRegionFromNodeName`
 * when opening/loading a project so legacy cached regions (e.g. `🇹🇼 HiNet 香港中转`
 * previously tagged `HK`) immediately reflect the correct region without waiting for a refresh.
 */
export function normalizeProjectCachedNodeRegions(project: Project): Project {
  const resolveRegion = (name: string, cached?: string): string => {
    const inferred = inferRegionFromNodeName(name);
    return inferred !== 'OTHER' ? inferred : cached || 'OTHER';
  };

  let subsChanged = false;
  const nextSubs = project.subscriptions.map((sub) => {
    if (!sub.cache?.nodes?.length) return sub;
    let nodesChanged = false;
    const nextNodes = sub.cache.nodes.map((node) => {
      const nextRegion = resolveRegion(node.name, node.region);
      if (nextRegion === node.region) return node;
      nodesChanged = true;
      return { ...node, region: nextRegion };
    });
    if (!nodesChanged) return sub;
    subsChanged = true;
    return { ...sub, cache: { ...sub.cache, nodes: nextNodes } };
  });

  let manualsChanged = false;
  const nextManuals = project.manualNodes.map((manual) => {
    const nextRegion = resolveRegion(manual.name, manual.meta.region);
    if (nextRegion === manual.meta.region) return manual;
    manualsChanged = true;
    return { ...manual, meta: { ...manual.meta, region: nextRegion } };
  });

  if (!subsChanged && !manualsChanged) return project;
  return {
    ...project,
    subscriptions: subsChanged ? nextSubs : project.subscriptions,
    manualNodes: manualsChanged ? nextManuals : project.manualNodes,
  };
}

// A project and its cached nodes remain usable when unlocking the keyring fails.
// Keep the raw diagnostic out of project data, normal notifications and MCP replies.
export async function readProjectCredentials(project: Project) {
  const keys = collectProjectSecretKeys(project);
  let values: Record<string, string> = {};
  let failure: string | undefined;
  if (keys.length) {
    try {
      values = await secretGetMany({ projectId: project.id, keys });
    } catch (error) {
      failure = stripUrlsFromError(toTauriCommandError(error).message) || '读取凭据失败';
    }
  }
  let status: CredentialStorageStatus = await secretStorageStatus().catch(() => ({ mode: 'system' as const }));
  if (failure) status = { mode: 'unavailable', detail: status.detail || failure };
  return { values, status };
}

export function useProjectStore(options: UseProjectStoreOptions = {}): ProjectStore {
  const autoSaveDebounceMs = options.autoSaveDebounceMs ?? AUTO_SAVE_DEBOUNCE_MS;
  const analysisDebounceMs = options.analysisDebounceMs ?? ANALYSIS_DEBOUNCE_MS;
  const useAnalysisWorker = options.useAnalysisWorker ?? true;

  const [history, setHistory] = useState<ProjectHistory>(() =>
    createInitialHistory(
      options.initialProject ? normalizeProjectCachedNodeRegions(options.initialProject) : null,
    ),
  );
  // Secrets live strictly in memory — NEVER written to localStorage
  const [secrets, setSecrets] = useState<Record<string, string>>(() => ({
    ...(options.initialSecrets ?? {}),
  }));
  const [credentialStorage, setCredentialStorage] = useState<CredentialStorageStatus>({ mode: 'system' });
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSavedSummary, setLastSavedSummary] = useState<ProjectSummary | null>(null);
  const [previewTarget, setPreviewTargetState] = useState<CompileTarget>(
    options.initialTarget ??
      (options.initialProject ? inferPreferredTarget(options.initialProject) : 'shadowrocket'),
  );
  const setPreviewTarget = useCallback((next: CompileTarget) => {
    setPreviewTargetState(next);
    const pid = historyRef.current.present?.id;
    if (pid) {
      try {
        localStorage.setItem(`rocket.target.${pid}`, next);
      } catch {
        // ignore storage errors
      }
    }
  }, []);
  const downloadRuleSet = useMemo(() => createRuleDownloader(), []);
  const [ruleSetCache, setRuleSetCache] = useState<RuleSetCacheMap>({});

  const project = history.present;
  const projectRef = useRef<Project | null>(project);
  projectRef.current = project;
  // The latest history, ahead of React's render: transitions read and write it
  // synchronously, so whether an edit changed anything is known before the call returns
  // (a functional setState updater may run later, during render).
  const historyRef = useRef<ProjectHistory>(history);
  const mountedRef = useRef(true);
  const loadRequestSeqRef = useRef(0);

  const saveControllerRef = useRef<ProjectSaveController | null>(null);
  if (!saveControllerRef.current) {
    saveControllerRef.current = createProjectSaveController({
      getProject: () => historyRef.current.present,
      save: (p) => projectSave(p),
      debounceMs: autoSaveDebounceMs,
      onStatusChange: (status, err) => {
        if (!mountedRef.current) return;
        setSaveStatus(status);
        setSaveError(err);
      },
      onSavedSummary: (summary) => {
        if (!mountedRef.current) return;
        setLastSavedSummary(summary);
      },
    });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveControllerRef.current?.cancelPendingTimer();
    };
  }, []);

  const replaceHistory = useCallback((next: ProjectHistory) => {
    historyRef.current = next;
    projectRef.current = next.present;
    setHistory(next);
  }, []);

  /** Apply a history transition now; a real change also advances the dirty revision. */
  const transitionHistory = useCallback(
    (fn: (prev: ProjectHistory) => ProjectHistory) => {
      const prev = historyRef.current;
      const next = fn(prev);
      if (next === prev) return null;
      replaceHistory(next);
      saveControllerRef.current?.markDirty();
      return next;
    },
    [replaceHistory],
  );

  const getCurrentProject = useCallback(() => historyRef.current.present, []);

  const hasUnsavedChanges = useCallback(
    () => saveControllerRef.current?.hasUnsavedChanges() ?? false,
    [],
  );

  const saveNow = useCallback(
    async (saveOptions?: { force?: boolean }): Promise<boolean> => {
      return saveControllerRef.current?.flush(saveOptions) ?? false;
    },
    [],
  );

  const openProject = useCallback(
    (
      nextProject: Project,
      initialSecrets: Record<string, string> = {},
      openOptions: OpenProjectOptions = {},
    ) => {
      const normalized = normalizeProjectCachedNodeRegions(nextProject);
      loadRequestSeqRef.current += 1;
      setRuleSetCache({});
      replaceHistory(createInitialHistory(normalized));
      setSecrets({ ...initialSecrets });
      setPreviewTargetState(inferPreferredTarget(normalized));
      setLastSavedSummary(null);
      saveControllerRef.current?.resetSession({
        hasProject: true,
        ...openOptions,
      });
    },
    [replaceHistory],
  );

  const createProject = useCallback(
    (name = '新项目', initialSecrets: Record<string, string> = {}): Project => {
      const created = createEmptyProject(name);
      openProject(created, initialSecrets, { deferFirstSave: true });
      return created;
    },
    [openProject],
  );

  const loadProjectById = useCallback(
    async (id: string): Promise<Project> => {
      const reqSeq = ++loadRequestSeqRef.current;
      const loaded = normalizeProjectCachedNodeRegions(await projectLoad(id));
      if (reqSeq !== loadRequestSeqRef.current) return loaded;
      const [credentials, restored] = await Promise.all([
        readProjectCredentials(loaded),
        readProjectCache(loaded),
      ]);
      if (reqSeq !== loadRequestSeqRef.current) return loaded;
      openProject(loaded, credentials.values, { markDirty: false });
      setCredentialStorage(credentials.status);
      setRuleSetCache(restored);
      return loaded;
    },
    [openProject],
  );

  const closeProject = useCallback(() => {
    loadRequestSeqRef.current += 1;
    setRuleSetCache({});
    replaceHistory(createInitialHistory(null));
    setSecrets({});
    setLastSavedSummary(null);
    saveControllerRef.current?.resetSession({ hasProject: false });
  }, [replaceHistory]);

  const commitProject = useCallback(
    (updater: (prev: Project) => Project, commitOptions?: CommitProjectOptions) => {
      return transitionHistory((prev) => pushProjectHistory(prev, updater, commitOptions))?.present ?? null;
    },
    [transitionHistory],
  );

  const undo = useCallback(() => {
    transitionHistory(undoProjectHistory);
  }, [transitionHistory]);

  const redo = useCallback(() => {
    transitionHistory(redoProjectHistory);
  }, [transitionHistory]);

  // ---------- In-Memory Secrets + Keychain Sync ----------

  const updateStorage = useCallback(async () => {
    const status = await secretStorageStatus().catch(() => null);
    if (status) setCredentialStorage(status);
  }, []);

  const setSecret = useCallback(async (key: string, value: string, projectId?: string) => {
    const pid = projectId ?? historyRef.current.present?.id;
    if (pid) {
      await secretSet({ projectId: pid, key, value }).finally(updateStorage);
    }
    if (!pid || historyRef.current.present?.id === pid) {
      setSecrets((prev) => ({ ...prev, [key]: value }));
    }
  }, [updateStorage]);

  const deleteSecret = useCallback(async (key: string, projectId?: string) => {
    const pid = projectId ?? historyRef.current.present?.id;
    if (pid) {
      await secretDelete({ projectId: pid, key }).finally(updateStorage);
    }
    if (!pid || historyRef.current.present?.id === pid) {
      setSecrets((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, [updateStorage]);

  const setSecretsBatch = useCallback(
    async (entries: Record<string, string>, projectId?: string) => {
      const pid = projectId ?? historyRef.current.present?.id;
      const pairs = Object.entries(entries);
      if (pairs.length === 0) return;

      if (pid) {
        await Promise.all(
          pairs.map(([key, value]) => secretSet({ projectId: pid, key, value })),
        ).finally(updateStorage);
      }
      if (!pid || historyRef.current.present?.id === pid) {
        setSecrets((prev) => ({ ...prev, ...entries }));
      }
    },
    [updateStorage],
  );

  const reloadSecrets = useCallback(
    async (projectOverride?: Project): Promise<Record<string, string>> => {
      const target = projectOverride ?? historyRef.current.present;
      if (!target) {
        setSecrets({});
        return {};
      }
      const sessionAtStart = saveControllerRef.current?.getSessionId();
      const { values: loaded, status } = await readProjectCredentials(target);
      if (
        saveControllerRef.current?.getSessionId() === sessionAtStart &&
        historyRef.current.present?.id === target.id
      ) {
        setCredentialStorage(status);
        // Keep links that still work in this session after a failed recovery.
        setSecrets(prev => status.mode === 'system' ? loaded : { ...prev, ...loaded });
      }
      return loaded;
    },
    [],
  );

  // Probe for the return of an absent service. Never loop on a cancelled unlock
  // prompt. Other failures retry on demand or on the next credential operation.
  useEffect(() => {
    if (!project || credentialStorage.mode !== 'local' ||
        !/not provided by any|ServiceUnknown|NameHasNoOwner/.test(credentialStorage.detail ?? '')) return;
    const timer = setInterval(() => void reloadSecrets(), 60_000);
    return () => clearInterval(timer);
  }, [project?.id, credentialStorage, reloadSecrets]);

  // ---------- Rule-set Content Cache ----------

  const setRuleSetCacheEntry = useCallback((key: string, entry: RuleSetCacheEntry) => {
    setRuleSetCache((prev) => ({ ...prev, [key]: entry }));
  }, []);

  const fetchRuleSetContent = useCallback(
    async (url: string, force = false): Promise<RulesetFetchResult> => {
      const trimmed = url.trim();
      const session = loadRequestSeqRef.current;
      try {
        const res = await downloadRuleSet(trimmed, force);
        if (session !== loadRequestSeqRef.current) return res;
        setRuleSetCache((prev) => ({
          ...prev,
          [trimmed]: {
            text: res.text,
            sha256: res.sha256,
            fetchedAt: res.fetchedAt,
          },
        }));
        return res;
      } catch (err) {
        const tauriErr = toTauriCommandError(err, 'RULESET_FETCH_FAILED');
        if (session !== loadRequestSeqRef.current) throw tauriErr;
        setRuleSetCache((prev) => {
          const existing = prev[trimmed];
          if (existing && !existing.error) return prev;
          return {
            ...prev,
            [trimmed]: {
              text: existing?.text ?? '',
              sha256: existing?.sha256 ?? '',
              fetchedAt: existing?.fetchedAt ?? new Date().toISOString(),
              error: tauriErr.message,
            },
          };
        });
        throw tauriErr;
      }
    },
    [downloadRuleSet],
  );

  const clearRuleSetCache = useCallback(() => {
    setRuleSetCache({});
  }, []);

  // ---------- Debounced 500ms Route Overlap Analysis ----------

  const analysisState = useRouteAnalysis(project, previewTarget, ruleSetCache, {
    debounceMs: analysisDebounceMs,
    useWorker: useAnalysisWorker,
  });

  // ---------- Undoable Toasts ----------

  const toastSlice = useToasts();

  return {
    history,
    project,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    saveStatus,
    saveError,
    lastSavedSummary,
    previewTarget,
    ruleSetCache,
    credentialStorage,
    secrets,
    getCurrentProject,
    hasUnsavedChanges,
    openProject,
    createProject,
    loadProjectById,
    closeProject,
    commitProject,
    undo,
    redo,
    saveNow,
    setPreviewTarget,
    setRuleSetCacheEntry,
    fetchRuleSetContent,
    clearRuleSetCache,
    setSecret,
    deleteSecret,
    setSecretsBatch,
    reloadSecrets,
    ...analysisState,
    ...toastSlice,
  };
}

// ---------- React Context & Convenience Hooks ----------

const ProjectStoreContext = createContext<ProjectStore | null>(null);

export interface ProjectStoreProviderProps extends UseProjectStoreOptions {
  children: React.ReactNode;
}

export function ProjectStoreProvider({
  children,
  ...options
}: ProjectStoreProviderProps): React.ReactElement {
  const store = useProjectStore(options);
  return React.createElement(ProjectStoreContext.Provider, { value: store }, children);
}

export function useCredentialStorage() {
  const store = useContext(ProjectStoreContext);
  return {
    status: store?.credentialStorage,
    retry: store?.reloadSecrets,
    unread: (key: string) => Boolean(store && store.credentialStorage.mode !== 'system' && !store.secrets[key]),
  };
}

export function useProjectContext(): ProjectStore {
  const ctx = useContext(ProjectStoreContext);
  if (!ctx) {
    throw new Error('useProjectContext must be used within a ProjectStoreProvider');
  }
  return ctx;
}

/**
 * Access in-memory project secrets (Section 12.1).
 * Secrets are never persisted to localStorage.
 */
export function useSecrets(): SecretsStoreSlice {
  const { secrets, setSecret, deleteSecret, setSecretsBatch, reloadSecrets } =
    useProjectContext();
  return useMemo(
    () => ({ secrets, setSecret, deleteSecret, setSecretsBatch, reloadSecrets }),
    [secrets, setSecret, deleteSecret, setSecretsBatch, reloadSecrets],
  );
}
