import type { CompileTarget, Project } from '../model/types';
import {
  analyzeRoutes,
  computeAnalysisCacheKey,
  type AnalysisResult,
  type AnalyzeOptions,
  type RuleSetContentMap,
} from './index';

export interface AnalysisWorkerRequest {
  id: string | number;
  type: 'analyze' | 'clear-cache';
  project?: Project;
  target?: CompileTarget;
  ruleSetContents?: RuleSetContentMap;
  options?: AnalyzeOptions;
}

export type AnalysisWorkerResponse =
  | {
      id: string | number;
      type: 'result';
      result: AnalysisResult;
      cacheKey: string;
      cached: boolean;
      durationMs: number;
    }
  | {
      id: string | number;
      type: 'cleared';
    }
  | {
      id: string | number;
      type: 'error';
      error: string;
    };

const MAX_CACHE_ENTRIES = 16;
const resultCache = new Map<string, AnalysisResult>();

function setCachedResult(key: string, value: AnalysisResult): void {
  if (resultCache.has(key)) {
    resultCache.delete(key);
  }
  resultCache.set(key, value);
  if (resultCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = resultCache.keys().next().value;
    if (oldestKey !== undefined) {
      resultCache.delete(oldestKey);
    }
  }
}

export function clearAnalysisWorkerCache(): void {
  resultCache.clear();
}

/**
 * Pure message handler for the analysis Web Worker.
 * Exported so callers and tests can exercise the exact worker protocol directly.
 */
export function handleAnalysisWorkerRequest(req: AnalysisWorkerRequest): AnalysisWorkerResponse {
  if (req.type === 'clear-cache') {
    resultCache.clear();
    return { id: req.id, type: 'cleared' };
  }

  if (req.type !== 'analyze' || !req.project || !req.target) {
    return {
      id: req.id,
      type: 'error',
      error: 'Invalid analysis worker request: missing project or target',
    };
  }

  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    const contents = req.ruleSetContents ?? {};
    const recordEntryStatuses = req.options?.recordEntryStatuses ?? true;
    const cacheKey = computeAnalysisCacheKey(req.project, req.target, contents);
    const fullCacheKey = `${cacheKey}:${recordEntryStatuses ? '1' : '0'}`;
    const cached = resultCache.get(fullCacheKey);
    if (cached) {
      const durationMs =
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
      return {
        id: req.id,
        type: 'result',
        result: cached,
        cacheKey,
        cached: true,
        durationMs,
      };
    }

    const result = analyzeRoutes(req.project, req.target, contents, req.options);
    setCachedResult(fullCacheKey, result);
    const durationMs =
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
    return {
      id: req.id,
      type: 'result',
      result,
      cacheKey,
      cached: false,
      durationMs,
    };
  } catch (err) {
    return {
      id: req.id,
      type: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Attach Web Worker message listener when running in a Worker global scope
interface MinimalWorkerGlobal {
  onmessage: ((event: MessageEvent<AnalysisWorkerRequest>) => void) | null;
  postMessage?: (message: AnalysisWorkerResponse) => void;
  importScripts?: unknown;
}

const maybeWorker = globalThis as unknown as MinimalWorkerGlobal & { window?: unknown };
if (typeof maybeWorker.window === 'undefined' && typeof maybeWorker.postMessage === 'function') {
  maybeWorker.onmessage = (event: MessageEvent<AnalysisWorkerRequest>) => {
    const response = handleAnalysisWorkerRequest(event.data);
    maybeWorker.postMessage!(response);
  };
}
