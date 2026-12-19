import { fetchPublicText } from './publicRules';
// Agent access (DESIGN §19): the window side of the MCP endpoint. Rust forwards each JSON-RPC message
// as an event; the tools run here against the open project, and changes go through commitProject so
// they land in the same undo history as the user's own edits.

import { failedCache, refreshedCache, usableNodeCount } from '@shared/subscription/cache';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { generateUuid } from '@shared/model/defaults';
import { addSubscription } from '@shared/model/ops';
import type { CompileTarget, Project, RuleSetEntry, Subscription } from '@shared/model/types';
import { handleMcpMessage, TOOLS_VERSION, type McpSession } from '@shared/mcp/protocol';
import type { ToolSelection } from '@shared/mcp/tools';
import { sanitizeAgentError } from '@shared/mcp/resolve';
import { ruleSetDownloadUrl } from '@shared/analysis/tester';
import type { TextCache } from '@shared/analysis/tester';
import { isLocalSubscriptionSource } from '@shared/subscription/source';
import { getActiveBoardId } from './activeBoard';
import { adoptNewCards } from '@shared/analysis/overviewChanges';
import { AgentChanges } from './agentChanges';
import { resolveTestHost, clearTestDnsCache } from './testDns';
import { showToast, type RuleSetCacheMap } from './projectStore';
import {
  fetchSubscription,
  isTauriRuntime,
  stripUrlsFromError,
  toTauriCommandError,
  type RulesetFetchResult,
} from './tauri';
import { inferSubNameFromUrl } from '../ui/LeftSidebar';

export interface McpStatus {
  enabled: boolean;
  url?: string | null;
  token?: string | null;
  executable: string;
}

export type McpClientId =
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'claude-desktop'
  | 'cursor';

export type McpClientInstallState =
  | 'not_installed'
  | 'installed'
  | 'outdated_path'
  | 'custom_config'
  | 'config_error';

export interface McpClientInfo {
  id: McpClientId;
  name: string;
  configPath: string;
  detected: boolean;
  state: McpClientInstallState;
  configuredCommand?: string | null;
  error?: string | null;
  reloadHint: string;
}

const ENABLED_KEY = 'rocket-studio.agent-access';
const VERSION = '0.1.0';

export function agentAccessWanted(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export async function mcpSetEnabled(enabled: boolean, resetToken = false): Promise<McpStatus> {
  try {
    localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // preference only
  }
  if (!isTauriRuntime()) return { enabled: false, executable: '' };
  try {
    return await invoke<McpStatus>('mcp_set_enabled', { enabled, resetToken });
  } catch (err) {
    throw toTauriCommandError(err, 'MCP_ERROR');
  }
}

export async function mcpStatus(): Promise<McpStatus> {
  if (!isTauriRuntime()) return { enabled: false, executable: '' };
  return invoke<McpStatus>('mcp_status');
}

export async function mcpClientsStatus(): Promise<McpClientInfo[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<McpClientInfo[]>('mcp_clients_status');
  } catch (err) {
    throw toTauriCommandError(err, 'MCP_CLIENTS_ERROR');
  }
}

export async function mcpClientInstall(clientId: McpClientId): Promise<McpClientInfo> {
  if (!isTauriRuntime()) {
    throw toTauriCommandError('仅桌面版支持一键写入客户端配置', 'MCP_NOT_DESKTOP');
  }
  try {
    return await invoke<McpClientInfo>('mcp_client_install', { clientId });
  } catch (err) {
    throw toTauriCommandError(err, 'MCP_INSTALL_ERROR');
  }
}

export async function mcpClientUninstall(clientId: McpClientId): Promise<McpClientInfo> {
  if (!isTauriRuntime()) {
    throw toTauriCommandError('仅桌面版支持一键移除客户端配置', 'MCP_NOT_DESKTOP');
  }
  try {
    return await invoke<McpClientInfo>('mcp_client_uninstall', { clientId });
  } catch (err) {
    throw toTauriCommandError(err, 'MCP_UNINSTALL_ERROR');
  }
}

export interface McpHostDeps {
  project: Project | null;
  /** Synchronous read of the latest committed project in the store (avoids render lag / rewind). */
  getCurrentProject?: () => Project | null;
  previewTarget: CompileTarget;
  selected?: ToolSelection;
  activeLayer?: string | null;
  secretPresence?: Record<string, string>;
  ruleSetCache: RuleSetCacheMap;
  /** Returns the project as stored after the edit, or null when nothing changed. */
  commitProject: (updater: (prev: Project) => Project) => Project | null;
  undo: () => void;
  fetchRuleSetContent: (url: string, force?: boolean) => Promise<RulesetFetchResult>;
  setSecret: (key: string, value: string, projectId?: string) => Promise<void>;
  deleteSecret?: (key: string, projectId?: string) => Promise<void>;
  refreshSubscription: (subId: string, opts?: { silent?: boolean }) => Promise<void>;
}

/**
 * Parse and dispatch a single raw JSON-RPC request body through `handleMcpMessage`.
 * Separates JSON syntax errors (-32700) from unexpected runtime exceptions (-32603, preserving id).
 */
export async function dispatchMcpRequestBody(
  body: string,
  session: McpSession,
): Promise<unknown | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
    };
  }

  try {
    return await handleMcpMessage(parsed, session);
  } catch (err) {
    const reqId =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'id' in parsed
        ? (parsed as { id?: string | number | null }).id ?? null
        : null;
    return {
      jsonrpc: '2.0',
      id: reqId,
      error: {
        code: -32603,
        message: `Internal error: ${stripUrlsFromError(err instanceof Error ? err.message : String(err))}`,
      },
    };
  }
}

/**
 * Build an `McpSession` wired to live store dependencies.
 * Exported so unit tests can exercise multi-commit, concurrency, and rollback behavior directly.
 */
export function createMcpSession(getDeps: () => McpHostDeps): McpSession & { changes: AgentChanges } {
  // Fallback tracking used only when callers omit `getCurrentProject`.
  let fallbackRendered: Project | null = getDeps().project;
  let fallbackLatest: Project | null = fallbackRendered;
  const unrenderedCommits: Project[] = [];

  const readCurrentProject = (): Project | null => {
    const deps = getDeps();
    if (deps.getCurrentProject) {
      return deps.getCurrentProject();
    }
    if (deps.project !== fallbackRendered) {
      fallbackRendered = deps.project;
      const idx = deps.project ? unrenderedCommits.indexOf(deps.project) : -1;
      if (idx >= 0) {
        // React flushed an intermediate MCP commit while a newer MCP commit is already stored:
        // drop rendered entries up to `idx`, without rewinding `fallbackLatest`.
        unrenderedCommits.splice(0, idx + 1);
      } else {
        // An external (user / open / close) state change took effect.
        unrenderedCommits.length = 0;
        fallbackLatest = deps.project;
      }
    }
    return fallbackLatest;
  };

  // Session-local mirror of rule-set fetches for the active project so back-to-back MCP calls
  // (e.g. refresh_rulesets followed immediately by check_conflicts) see freshly fetched texts
  // even before React commits setRuleSetCache. Cleared whenever the active project changes.
  let localCacheProjectId: string | null = readCurrentProject()?.id ?? null;
  const localRuleSetCache = new Map<string, { text?: string; error?: string; fetchedAtMs: number }>();

  const syncLocalCacheScope = (projectId: string | null) => {
    if (projectId !== localCacheProjectId) {
      localRuleSetCache.clear();
      localCacheProjectId = projectId;
    }
  };

  const mergedRuleSetCache = (projectId: string, depsCache: RuleSetCacheMap): TextCache => {
    syncLocalCacheScope(projectId);
    const out: TextCache = {};
    for (const [k, v] of Object.entries(depsCache)) {
      if (v) out[k] = { text: v.text, error: v.error };
    }
    for (const [url, local] of localRuleSetCache.entries()) {
      const existing = depsCache[url];
      const existingMs = existing?.fetchedAt ? Date.parse(existing.fetchedAt) : Number.NaN;
      const existingHasText = Boolean(existing && !existing.error && existing.text !== undefined);
      if (
        existingHasText &&
        (existing.text === local.text || (Number.isFinite(existingMs) && existingMs > local.fetchedAtMs))
      ) {
        // React store has caught up with this exact text (or surpassed it with a strictly newer fetch).
        localRuleSetCache.delete(url);
        continue;
      }
      const localIsNewer = !existingHasText || !Number.isFinite(existingMs) || local.fetchedAtMs >= existingMs;
      if (localIsNewer && local.text !== undefined && !local.error) {
        out[url] = { text: local.text };
      } else if (!existing && local.error) {
        out[url] = { error: local.error };
      }
    }
    return out;
  };

  const apply = (base: Project, proposed: Project) => {
    if (base !== readCurrentProject()) return null;
    const next = getDeps().commitProject(prev => prev === base ? proposed : prev);
    if (next && !getDeps().getCurrentProject) {
      fallbackLatest = next;
      unrenderedCommits.push(next);
    }
    return next;
  };
  const changes = new AgentChanges(readCurrentProject, apply);
  const session: McpSession & { changes: AgentChanges } = {
    changes,
    version: VERSION,
    context: () => {
      const project = readCurrentProject();
      changes.resetIfChanged(project?.id);
      if (!project) {
        syncLocalCacheScope(null);
        return null;
      }
      const deps = getDeps();
      return {
        project,
        target: deps.previewTarget,
        cache: mergedRuleSetCache(project.id, deps.ruleSetCache),
        secretPresence: deps.secretPresence,
        activeLayer: deps.activeLayer === undefined ? getActiveBoardId(project.id) : deps.activeLayer,
        selection: deps.selected ?? null,
      };
    },
    commit: ({ next: proposed, summary, intent, details }, base) => {
      const next = apply(base, proposed);
      if (!next) return false;
      changes.record(base, next, summary, intent, details);
      return true;
    },
    host: {
      changes,
      resolveTestHost,
      fetchPublicText,
      ensureRuleSets: async (entries, options) => {
        const initial = readCurrentProject();
        if (!initial) throw new Error('没有打开的项目');
        const startedProjectId = initial.id;
        syncLocalCacheScope(startedProjectId);
        const target = getDeps().previewTarget;
        const force = Boolean(options?.force);

        const uniqueUrls: string[] = [];
        const seen = new Set<string>();
        for (const rs of entries) {
          const url = ruleSetDownloadUrl(rs, target);
          if (!url || seen.has(url)) continue;
          seen.add(url);
          uniqueUrls.push(url);
        }

        const out: TextCache = {};
        const CONCURRENCY = 4;
        let cursor = 0;
        let switched = false;

        const worker = async () => {
          while (cursor < uniqueUrls.length) {
            if (readCurrentProject()?.id !== startedProjectId) {
              switched = true;
              return;
            }
            const url = uniqueUrls[cursor++];
            const deps = getDeps();
            const existing = mergedRuleSetCache(startedProjectId, deps.ruleSetCache)[url];
            if (!force && existing && !existing.error && existing.text !== undefined) {
              out[url] = { text: existing.text };
              continue;
            }
            type Got = { text?: string; error?: string; fetchedAtMs?: number };
            const res = await deps.fetchRuleSetContent(url, force).then(
              (r): Got => ({
                text: r.text,
                fetchedAtMs: Number.isFinite(Date.parse(r.fetchedAt)) ? Date.parse(r.fetchedAt) : Date.now(),
              }),
              (e): Got => ({ error: sanitizeAgentError(toTauriCommandError(e).message) }),
            );
            // Re-check originating projectId after await (Codex Playbook #5):
            // never write fetched rule-set data into a different project's cache.
            if (readCurrentProject()?.id !== startedProjectId) {
              switched = true;
              return;
            }
            if (!res.error && res.text !== undefined) {
              localRuleSetCache.set(url, { text: res.text, fetchedAtMs: res.fetchedAtMs ?? Date.now() });
              out[url] = { text: res.text };
            } else {
              out[url] = { error: sanitizeAgentError(res.error ?? '下载失败') };
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uniqueUrls.length) }, worker));

        if (switched || readCurrentProject()?.id !== startedProjectId) {
          throw new Error('项目已切换或关闭，已取消规则集刷新');
        }
        return out;
      },
      addSubscription: async ({ url, kind, name, intent }) => {
        const layerId = session.context()?.activeLayer ?? null;
        const initial = readCurrentProject();
        if (!initial) throw new Error('没有打开的项目');
        const startedProjectId = initial.id;

        const local = isLocalSubscriptionSource(url);
        let cache: NonNullable<Subscription['cache']>;
        try {
          const { nodes, userInfo } = await fetchSubscription({ url, userAgent: 'clash.meta' });
          cache = refreshedCache(nodes, userInfo);
        } catch (err) {
          // A bad local path isn't a refreshable remote subscription. Don't
          // retain it in the keychain or add an empty card.
          if (local) throw err;
          const safeMsg = stripUrlsFromError(toTauriCommandError(err, 'SUB_FETCH_FAILED').message);
          cache = failedCache(undefined, `获取节点失败：${safeMsg || '无法连接订阅服务器'}`);
        }

        const afterFetch = readCurrentProject();
        if (!afterFetch || afterFetch.id !== startedProjectId) {
          throw new Error('项目已切换或关闭，未添加订阅');
        }

        const subId = generateUuid();
        const secretRef = `sec-sub-${subId}`;
        await getDeps().setSecret(secretRef, url, startedProjectId);

        const base = readCurrentProject();
        if (!base || base.id !== startedProjectId || session.context()?.activeLayer !== layerId) {
          await getDeps().deleteSecret?.(secretRef, startedProjectId).catch(() => undefined);
          throw new Error('项目已切换或关闭，未添加订阅');
        }

        const subName = name?.trim() || (local ? '本地订阅' : inferSubNameFromUrl(url, kind));
        const count = usableNodeCount(cache.nodes);
        const next = addSubscription(base, {
          id: subId,
          name: subName,
          kind,
          urlSecretRef: secretRef,
          cache,
        });
        const finalName = next.subscriptions.find((s) => s.id === subId)?.name ?? subName;
        const committed = session.commit(
          { next: adoptNewCards(base, next, layerId), intent, summary: `添加订阅「${finalName}」：${cache.error ? '暂时无法获取节点' : '共 ' + count + ' 个节点'}` },
          base,
        );
        if (!committed) {
          await getDeps().deleteSecret?.(secretRef, startedProjectId).catch(() => undefined);
          throw new Error('项目刚被修改过，订阅未添加，请重新读取后再试');
        }
        return cache.error
          ? `已添加订阅「${finalName}」，但未能获取节点：${cache.error}`
          : `已添加订阅「${finalName}」（${kind === 'landing' ? '自建落地' : '机场'}，${count} 个节点）`;
      },
      refreshSubscription: async (subId, intent) => {
        const initial = readCurrentProject();
        if (!initial) return '没有打开的项目';
        const startedProjectId = initial.id;

        await getDeps().refreshSubscription(subId, { silent: true });

        const cur = readCurrentProject();
        if (!cur || cur.id !== startedProjectId) return '项目已切换或关闭';
        const sub = cur.subscriptions.find((s) => s.id === subId);
        if (!sub) return '订阅已不存在';
        const previous = initial.subscriptions.find(s => s.id === subId);
        if (previous && sub.cache !== previous.cache) {
          const before = { ...cur, subscriptions: cur.subscriptions.map(s => s.id === subId ? { ...s, cache: previous.cache } : s) };
          changes.record(before, cur, '刷新订阅「' + sub.name + '」：' +
            (sub.cache?.error ? '未能更新节点' : '共 ' + usableNodeCount(sub.cache?.nodes) + ' 个节点'), intent);
        }
        return sub.cache?.error
          ? `刷新「${sub.name}」失败：${stripUrlsFromError(sub.cache.error)}`
          : `已刷新「${sub.name}」（${usableNodeCount(sub.cache?.nodes)} 个节点）`;
      },
    },
  };

  return session;
}

/** Serve agent requests while the app runs. Mount once, in the app shell. */
export function useMcpHost(deps: McpHostDeps): AgentChanges {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const [session] = useState(() => createMcpSession(() => depsRef.current));
  useEffect(() => {
    session.changes.resetIfChanged(deps.project?.id);
    clearTestDnsCache();
  }, [session, deps.project?.id]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invoke('mcp_set_tools_version', { version: TOOLS_VERSION }).catch(() => undefined);
    if (agentAccessWanted()) {
      mcpSetEnabled(true).catch((err) =>
        showToast({
          message: `无法启动 Agent 接入服务：${toTauriCommandError(err).message}`,
          variant: 'error',
        }),
      );
    }



    let stopped = false;
    let unlisten: (() => void) | undefined;
    // Serialize overlapping MCP requests so parallel tool calls from an agent apply
    // in order instead of racing against each other's base project snapshot.
    let requestQueue: Promise<void> = Promise.resolve();

    void listen<{ id: number; body: string }>('mcp://request', (event) => {
      const { id, body } = event.payload;
      requestQueue = requestQueue
        .then(async () => {
          if (stopped) return;
          const answer = await dispatchMcpRequestBody(body, session);
          if (stopped) return;
          await invoke('mcp_respond', { id, body: answer ? JSON.stringify(answer) : '' });
        })
        .catch(() => undefined);
    })
      .then((fn) => {
        if (stopped) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);

    return () => {
      stopped = true;
      unlisten?.();
    };
  }, []);
  return session.changes;
}
