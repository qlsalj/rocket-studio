import { formatAppDate } from '@/lib/display';
import { routeSummary } from './routeSummary';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Clock,
  FileCode2,
  FilePlus2,
  FolderOpen,
  Globe,
  Loader2,
  RefreshCw,
  Rocket,
  Route as RouteIcon,
  Server,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { detectConfigFormat, importConfig } from '@shared/import/index';
import type {
  CachedNode,
  ImportResult,
  Project,
  SubscriptionKind,
  SubscriptionUserInfo,
} from '@shared/model/types';
import { parseFetchedSubscription, parseSubscriptionContent } from '@shared/subscription/parse';
import { usableNodes } from '@shared/subscription/cache';
import { parseSubscriptionUserinfo } from '@shared/subscription/userinfo';
import { showToast, showUndoToast } from '@/lib/projectStore';
import {
  fetchText,
  listRecentDownloads,
  projectDelete,
  projectImportFile,
  projectList,
  projectLoad,
  projectSave,
  stripUrlsFromError,
  toTauriCommandError,
  type ProjectSummary,
  type RecentDownloadFile,
} from '@/lib/tauri';

export interface HomeViewProps {
  onCheckUpdates?: () => void;
  onOpenProject: (id: string) => Promise<void>;
  onOpenLoadedProject: (project: Project) => void;
  onCreateBlank: () => void;
  onImportCompleted: (result: ImportResult) => void;
  onCreateFromSubscription: (args: {
    name: string;
    kind: SubscriptionKind;
    url?: string;
    nodes: CachedNode[];
    userInfo?: SubscriptionUserInfo;
  }) => Promise<void>;
}

interface EnrichedSummary extends ProjectSummary {
  subCount?: number;
  routeSummary?: string;
  identityHint?: string;
  draftCount?: number;
}

interface PendingSubscriptionImport {
  url?: string;
  nodes: CachedNode[];
  userInfo?: SubscriptionUserInfo;
  name: string;
  kind: SubscriptionKind;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUpdatedAt(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffMs = Date.now() - ts;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return formatAppDate(ts, { year: true });
}

function projectHint(project: Project): string {
  const date = new Date(project.createdAt);
  const created = Number.isFinite(date.getTime())
    ? formatAppDate(date, { year: true, time: true }) + ' 创建'
    : '';
  const name = project.subscriptions[0]?.name;
  return [name && !/[:/?@=]/.test(name) ? name : '', created].filter(Boolean).join(' · ');
}

function inferNameFromPathOrUrl(source?: string): string {
  if (!source) return '导入配置';
  try {
    if (/^https?:\/\//i.test(source)) {
      const u = new URL(source);
      return u.hostname.replace(/^www\./, '') || '导入订阅';
    }
  } catch {
    // ignore URL parse error
  }
  const base = source.split(/[\\/]/).pop() ?? source;
  return base.replace(/\.(conf|yaml|yml|rsproj\.json|json|txt)$/i, '').trim() || '导入配置';
}

function tryParseRsprojJson(text: string): Project | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<Project>;
    if (
      parsed &&
      parsed.schemaVersion === 1 &&
      typeof parsed.id === 'string' &&
      typeof parsed.name === 'string' &&
      Array.isArray(parsed.subscriptions) &&
      Array.isArray(parsed.routes) &&
      Array.isArray(parsed.policies) &&
      Array.isArray(parsed.chains)
    ) {
      return parsed as Project;
    }
  } catch {
    // not JSON project file
  }
  return null;
}

export const HomeView: React.FC<HomeViewProps> = ({
  onCheckUpdates,
  onOpenProject,
  onOpenLoadedProject,
  onCreateBlank,
  onImportCompleted,
  onCreateFromSubscription,
}) => {
  const [projects, setProjects] = useState<EnrichedSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  const deleteDialog = useRef<HTMLDialogElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<EnrichedSummary | null>(null);

  // Import modal state
  const [importOpen, setImportOpen] = useState(false);
  const [importTab, setImportTab] = useState<'file' | 'paste' | 'url'>('file');
  const [pasteText, setPasteText] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [importLoading, setImportLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);
  const [recentDownloads, setRecentDownloads] = useState<RecentDownloadFile[]>([]);
  const [pendingSub, setPendingSub] = useState<PendingSubscriptionImport | null>(null);
  const previewNodes = usableNodes(pendingSub?.nodes);
  const lastImportActionRef = useRef<(() => Promise<void>) | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const importSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      importSeqRef.current += 1;
    };
  }, []);

  const loadList = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadingList(true);
    setListError(null);
    try {
      const list = await projectList();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const sorted = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      setProjects(sorted);
      setLoadingList(false);

      // Enrich subscription & route counts asynchronously without resurrecting deleted projects
      const enriched = await Promise.all(
        sorted.map(async (item): Promise<EnrichedSummary> => {
          try {
            const full = await projectLoad(item.id);
            return {
              ...item,
              subCount: full.subscriptions.length,
              draftCount: full.layout?.overview?.boards?.filter(b => b.mode === 'sandbox').length ?? 0,
              routeSummary: routeSummary(full.routes),
              identityHint: projectHint(full),
            };
          } catch {
            return item;
          }
        }),
      );
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const byId = new Map(enriched.map((e) => [e.id, e]));
      setProjects((prev) => prev.map((p) => byId.get(p.id) ?? p));
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const tauriErr = toTauriCommandError(err, 'PROJECT_LIST_FAILED');
      setListError(tauriErr.message);
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!importOpen) {
      importSeqRef.current += 1;
      setImportLoading(false);
      return;
    }
    let cancelled = false;
    void listRecentDownloads(8)
      .then((items) => {
        if (!cancelled) setRecentDownloads(items);
      })
      .catch(() => {
        if (!cancelled) setRecentDownloads([]);
      });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setImportOpen(false);
        setPendingSub(null);
        setImportError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [importOpen]);

  const handleOpen = async (id: string) => {
    if (openingId) return;
    setOpeningId(id);
    try {
      await onOpenProject(id);
    } catch (err) {
      if (!mountedRef.current) return;
      const tauriErr = toTauriCommandError(err, 'PROJECT_LOAD_FAILED');
      showToast({ message: `打开项目失败：${tauriErr.message}`, variant: 'error' });
    } finally {
      if (mountedRef.current) {
        setOpeningId(null);
      }
    }
  };

  const handleDeleteProject = async (item: EnrichedSummary) => {
    let backup: Project | null = null;
    try {
      backup = await projectLoad(item.id);
    } catch {
      // still proceed with delete if unreadable
    }
    try {
      await projectDelete(item.id);
      if (mountedRef.current) {
        setProjects((prev) => prev.filter((p) => p.id !== item.id));
      }
      if (backup) {
        const snapshot = backup;
        showUndoToast(`已删除项目「${item.name}」`, () => {
          void projectSave(snapshot)
            .then(() => {
              if (mountedRef.current) void loadList();
            })
            .catch((err) => {
              const tauriErr = toTauriCommandError(err, 'PROJECT_RESTORE_FAILED');
              showToast({ message: `恢复项目失败：${tauriErr.message}`, variant: 'error' });
            });
        });
      } else {
        showToast({ message: `已删除项目「${item.name}」`, variant: 'info' });
      }
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'PROJECT_DELETE_FAILED');
      showToast({ message: `删除失败：${tauriErr.message}`, variant: 'error' });
    }
  };

  const processImportedText = useCallback(
    (
      text: string,
      meta: { sourceName?: string; sourceUrl?: string; userinfoHeader?: string } = {},
    ) => {
      setImportError(null);
      setPendingSub(null);

      // 1. Check for .rsproj.json project backup
      const rsproj = tryParseRsprojJson(text);
      if (rsproj) {
        setImportOpen(false);
        onOpenLoadedProject(rsproj);
        return;
      }

      // 2. Detect format (Section 8.1)
      const fmt = detectConfigFormat(text);
      if (fmt === 'subscription') {
        let nodes: CachedNode[];
        try {
          nodes = meta.sourceUrl ? parseFetchedSubscription(text) : parseSubscriptionContent(text);
        } catch {
          setImportError('订阅没有返回可识别的节点协议，请检查链接。');
          return;
        }
        const userInfo = meta.userinfoHeader
          ? parseSubscriptionUserinfo(meta.userinfoHeader)
          : undefined;
        setPendingSub({
          url: meta.sourceUrl,
          nodes,
          userInfo,
          name: inferNameFromPathOrUrl(meta.sourceUrl || meta.sourceName) || '我的订阅',
          kind: 'airport',
        });
        return;
      }

      // 3. Import Shadowrocket or Mihomo config
      try {
        const res = importConfig(text, {
          name: inferNameFromPathOrUrl(meta.sourceName || meta.sourceUrl),
        });
        setImportOpen(false);
        onImportCompleted(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setImportError(msg);
      }
    },
    [onImportCompleted, onOpenLoadedProject],
  );

  const handlePickFile = async () => {
    const reqSeq = ++importSeqRef.current;
    setImportError(null);
    setImportLoading(true);
    lastImportActionRef.current = handlePickFile;
    try {
      const imported = await projectImportFile();
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      if (!imported) return;
      processImportedText(imported.text, { sourceName: imported.path });
    } catch (err) {
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      const tauriErr = toTauriCommandError(err, 'IMPORT_FILE_FAILED');
      setImportError(tauriErr.message);
    } finally {
      if (mountedRef.current && reqSeq === importSeqRef.current) {
        setImportLoading(false);
      }
    }
  };

  const handleImportRecentDownload = async (item: RecentDownloadFile) => {
    const reqSeq = ++importSeqRef.current;
    setImportError(null);
    setImportLoading(true);
    lastImportActionRef.current = () => handleImportRecentDownload(item);
    try {
      const imported = await projectImportFile({ path: item.path });
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      if (!imported) return;
      processImportedText(imported.text, { sourceName: imported.path });
    } catch (err) {
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      const tauriErr = toTauriCommandError(err, 'IMPORT_FILE_FAILED');
      setImportError(tauriErr.message);
    } finally {
      if (mountedRef.current && reqSeq === importSeqRef.current) {
        setImportLoading(false);
      }
    }
  };

  const handleDropFile = async (e: React.DragEvent) => {
    e.preventDefault();
    setDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    const reqSeq = ++importSeqRef.current;
    setImportError(null);
    setImportLoading(true);
    try {
      const text = await file.text();
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      processImportedText(text, { sourceName: file.name });
    } catch (err) {
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && reqSeq === importSeqRef.current) {
        setImportLoading(false);
      }
    }
  };

  const handleImportPaste = () => {
    if (!pasteText.trim()) {
      setImportError('请先粘贴配置文本');
      return;
    }
    processImportedText(pasteText, { sourceName: '粘贴导入' });
  };

  const handleImportUrl = async () => {
    const trimmed = importUrl.trim();
    if (!trimmed) {
      setImportError('请输入配置或订阅链接');
      return;
    }
    const reqSeq = ++importSeqRef.current;
    setImportError(null);
    setImportLoading(true);
    lastImportActionRef.current = handleImportUrl;
    try {
      const res = await fetchText({ url: trimmed });
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      processImportedText(res.text, {
        sourceUrl: trimmed,
        userinfoHeader: res.subscriptionUserinfo,
      });
    } catch (err) {
      if (!mountedRef.current || reqSeq !== importSeqRef.current) return;
      const tauriErr = toTauriCommandError(err, 'FETCH_FAILED');
      const safeErr = stripUrlsFromError(tauriErr.message) || '无法连接服务器';
      setImportError(`下载失败，请检查链接和网络。${safeErr}`);
    } finally {
      if (mountedRef.current && reqSeq === importSeqRef.current) {
        setImportLoading(false);
      }
    }
  };

  const handleConfirmCreateSub = async () => {
    if (!pendingSub) return;
    setImportLoading(true);
    try {
      await onCreateFromSubscription({
        name: pendingSub.name.trim() || '新订阅',
        kind: pendingSub.kind,
        url: pendingSub.url,
        nodes: pendingSub.nodes,
        userInfo: pendingSub.userInfo,
      });
      setImportOpen(false);
      setPendingSub(null);
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'CREATE_SUB_FAILED');
      setImportError(tauriErr.message);
    } finally {
      setImportLoading(false);
    }
  };

  return (
    <div
      style={{ backgroundColor: 'var(--bg-app)', color: 'var(--text-primary)' }}
      className="flex h-full w-full flex-col overflow-y-auto"
    >
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-6 py-10">
        {/* Header */}
        <div className="mb-8 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-ink)' }}
              className="flex h-10 w-10 items-center justify-center rounded-xl"
            >
              <Rocket className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">Rocket Studio</h1>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                为 Shadowrocket 或 Mihomo 配置分流
              </p>
            </div>
          </div>
          {onCheckUpdates && <button type="button" onClick={onCheckUpdates}
            className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]">
            <RefreshCw size={14} />检查更新
          </button>}
        </div>

        {/* Primary actions (Section 13.2) */}
        <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={onCreateBlank}
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--accent)',
            }}
            className="group flex flex-col items-start rounded-xl border-2 p-5 text-left transition-all"
          >
            <div
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg"
            >
              <FilePlus2 className="h-5 w-5" />
            </div>
            <div className="text-base font-semibold">新建项目</div>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              从空白配置开始
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setImportOpen(true);
              setImportError(null);
              setPendingSub(null);
            }}
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
            className="group flex flex-col items-start rounded-xl border p-5 text-left transition-all hover:border-[var(--accent)]"
          >
            <div
              style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-primary)' }}
              className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg"
            >
              <Upload className="h-5 w-5" />
            </div>
            <div className="text-base font-semibold">导入配置</div>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              配置文件、项目备份或订阅链接
            </p>
          </button>
        </div>

        {/* Recent Projects List */}
        <section className="flex flex-1 flex-col">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">最近项目</h2>
            <button
              type="button"
              onClick={() => void loadList()}
              style={{ color: 'var(--text-muted)' }}
              className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} />
              刷新
            </button>
          </div>

          {listError && (
            <div
              style={{
                backgroundColor: 'rgba(220, 38, 38, 0.08)',
                borderColor: 'var(--danger)',
                color: 'var(--danger)',
              }}
              className="mb-3 flex items-center justify-between rounded-lg border px-3 py-2 text-xs"
            >
              <span className="flex items-center gap-1.5">
                <AlertCircle className="h-4 w-4 shrink-0" />
                加载项目列表失败：{listError}
              </span>
              <button
                type="button"
                onClick={() => void loadList()}
                className="rounded px-2 py-0.5 font-medium underline"
              >
                重试
              </button>
            </div>
          )}

          {loadingList && projects.length === 0 ? (
            <div
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
              className="flex items-center justify-center gap-2 rounded-xl border py-12 text-xs"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              正在加载最近项目…
            </div>
          ) : projects.length === 0 ? (
            <div
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
              className="flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-12 text-center"
            >
              <FolderOpen className="mb-3 h-8 w-8" style={{ color: 'var(--text-muted)' }} />
              <div className="text-sm font-medium">还没有保存的项目</div>
              <p className="mt-1 max-w-sm text-xs" style={{ color: 'var(--text-muted)' }}>
                新建项目从头设置，或导入已有配置继续编辑。
              </p>
              <div className="mt-4 flex items-center gap-2">
                <button
                  type="button"
                  onClick={onCreateBlank}
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-ink)' }}
                  className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                  新建项目
                </button>
                <button
                  type="button"
                  onClick={() => setImportOpen(true)}
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    color: 'var(--text-primary)',
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium"
                >
                  <Upload className="h-3.5 w-3.5" />
                  导入配置
                </button>
              </div>
            </div>
          ) : (
            <div
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
              className="divide-y rounded-xl border"
            >
              {projects.map((item) => (
                <div
                  key={item.id}
                  style={{ borderColor: 'var(--border-subtle)' }}
                  className="group flex items-center gap-2 pr-3 transition-colors hover:bg-[var(--bg-subtle)]"
                >
                  <button
                    type="button"
                    onClick={() => void handleOpen(item.id)}
                    disabled={openingId !== null}
                    className="flex min-w-0 flex-1 items-center gap-4 rounded-lg px-4 py-3.5 text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold">{item.name}</span>
                        {item.identityHint && projects.some(p => p.id !== item.id && p.name === item.name) && (
                          <span className="max-w-[65%] truncate rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-xs text-[var(--text-muted)]"
                            title={item.identityHint}>{item.identityHint}</span>
                        )}
                        {openingId === item.id && (
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin"
                            style={{ color: 'var(--accent)' }}
                          />
                        )}
                      </div>
                      <div
                        className="mt-1 flex flex-wrap items-center gap-3 text-xs"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          {formatUpdatedAt(item.updatedAt)}
                        </span>
                        {item.subCount !== undefined && (
                          <span className="inline-flex items-center gap-1">
                            <Server className="h-3 w-3" />
                            {item.subCount} 个订阅
                          </span>
                        )}
                        {!!item.draftCount && <span>{item.draftCount} 份草稿</span>}
                        {item.routeSummary && (
                          <span className="inline-flex items-center gap-1">
                            <RouteIcon className="h-3 w-3" />
                            {item.routeSummary}
                          </span>
                        )}
                      </div>
                    </div>
                    <span
                      style={{ color: 'var(--accent)' }}
                      className="hidden text-xs font-medium group-hover:inline"
                    >
                      打开
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={openingId !== null}
                    onClick={() => {
                      setDeleteTarget(item);
                      deleteDialog.current?.showModal();
                    }}
                    title="删除项目"
                    aria-label={`删除项目 ${item.name}`}
                    style={{ color: 'var(--text-muted)' }}
                    className="rounded-md p-1.5 opacity-60 transition-all hover:bg-[rgba(220,38,38,0.1)] hover:text-[var(--danger)] hover:opacity-100"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <dialog
        ref={deleteDialog}
        aria-labelledby="delete-project-title"
        onClose={() => setDeleteTarget(null)}
        className="m-auto w-80 rounded-xl p-5 backdrop:bg-black/40"
        style={{ backgroundColor: 'var(--bg-surface)', color: 'var(--text-primary)' }}
      >
        <h2 id="delete-project-title" className="break-words text-sm font-semibold">
          删除项目「{deleteTarget?.name}」？
          {deleteTarget?.identityHint && projects.some(p => p.id !== deleteTarget.id && p.name === deleteTarget.name) &&
            <span className="mt-1 block text-xs font-normal text-[var(--text-muted)]">{deleteTarget.identityHint}</span>}
        </h2>
        <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
          {deleteTarget && formatUpdatedAt(deleteTarget.updatedAt)}
          {deleteTarget?.subCount !== undefined && ` · ${deleteTarget.subCount} 个订阅`}
          {deleteTarget?.routeSummary && ` · ${deleteTarget.routeSummary}`}
        </p>
        <div className="mt-5 flex justify-end gap-2 text-xs">
          <button
            type="button"
            className="rounded-md px-3 py-1.5"
            style={{ backgroundColor: 'var(--bg-subtle)' }}
            onClick={() => deleteDialog.current?.close()}
          >
            取消
          </button>
          <button
            type="button"
            className="rounded-md bg-red-600 px-3 py-1.5 text-white"
            onClick={() => {
              deleteDialog.current?.close();
              if (deleteTarget) void handleDeleteProject(deleteTarget);
            }}
          >
            确认删除
          </button>
        </div>
      </dialog>

      {/* Import Modal */}
      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setImportOpen(false);
              setPendingSub(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="导入配置"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
            className="flex w-full max-w-xl flex-col overflow-hidden rounded-xl border"
          >
            <div
              style={{ borderColor: 'var(--border-subtle)' }}
              className="flex items-center justify-between border-b px-5 py-3.5"
            >
              <div>
                <h3 className="text-sm font-semibold">导入配置</h3>
                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  支持 Shadowrocket、Mihomo、项目备份和节点订阅
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setImportOpen(false);
                  setPendingSub(null);
                }}
                aria-label="关闭"
                style={{ color: 'var(--text-muted)' }}
                className="rounded p-1 hover:bg-[var(--bg-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5">
              {pendingSub ? (
                <div className="space-y-4">
                  <div
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      borderColor: 'var(--accent)',
                    }}
                    className="rounded-lg border p-3.5 text-xs leading-relaxed"
                  >
                    <div className="font-semibold" style={{ color: 'var(--accent)' }}>
                      发现节点订阅，要用它新建项目吗？
                    </div>
                    <p className="mt-1" style={{ color: 'var(--text-primary)' }}>
                      检测到 {previewNodes.length} 个节点
                      {previewNodes.length > 0
                        ? `（示例：${previewNodes
                            .slice(0, 3)
                            .map((n) => n.name)
                            .join('、')}）`
                        : ''}
                      。确认名称和用途后即可添加。
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1 block text-xs font-medium">订阅名称</label>
                      <input
                        value={pendingSub.name}
                        onChange={(e) =>
                          setPendingSub((prev) =>
                            prev ? { ...prev, name: e.target.value } : prev,
                          )
                        }
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="w-full rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium">订阅用途</label>
                      <select
                        value={pendingSub.kind}
                        onChange={(e) =>
                          setPendingSub((prev) =>
                            prev
                              ? { ...prev, kind: e.target.value as SubscriptionKind }
                              : prev,
                          )
                        }
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="w-full rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                      >
                        <option value="airport">机场节点（直接上网或中转）</option>
                        <option value="landing">落地节点（VPS 等）</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setPendingSub(null)}
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        color: 'var(--text-primary)',
                      }}
                      className="rounded-md px-3 py-1.5 text-xs font-medium"
                    >
                      返回
                    </button>
                    <button
                      type="button"
                      disabled={importLoading}
                      onClick={() => void handleConfirmCreateSub()}
                      style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-ink)' }}
                      className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      {importLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      创建项目并添加订阅
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {/* Source Tabs */}
                  <div
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      borderColor: 'var(--border-subtle)',
                    }}
                    className="mb-4 grid grid-cols-3 rounded-lg border p-0.5 text-xs"
                  >
                    {(
                      [
                        { id: 'file', label: '选择文件', icon: FolderOpen },
                        { id: 'paste', label: '粘贴文本', icon: FileCode2 },
                        { id: 'url', label: '粘贴链接', icon: Globe },
                      ] as const
                    ).map((t) => {
                      const Icon = t.icon;
                      const active = importTab === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => {
                            setImportTab(t.id);
                            setImportError(null);
                          }}
                          style={{
                            backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                            color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                          }}
                          className={`inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition-all ${
                            active ? 'shadow-xs' : ''
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" />
                          {t.label}
                        </button>
                      );
                    })}
                  </div>

                  {importTab === 'file' && (
                    <div className="space-y-4">
                      <div
                        onDragOver={(e) => {
                          e.preventDefault();
                          setDraggingFile(true);
                        }}
                        onDragLeave={() => setDraggingFile(false)}
                        onDrop={(e) => void handleDropFile(e)}
                        style={{
                          backgroundColor: draggingFile
                            ? 'var(--accent-soft)'
                            : 'var(--bg-app)',
                          borderColor: draggingFile
                            ? 'var(--accent)'
                            : 'var(--border-subtle)',
                        }}
                        className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors"
                      >
                        <Upload
                          className="mb-2.5 h-8 w-8"
                          style={{ color: draggingFile ? 'var(--accent)' : 'var(--text-muted)' }}
                        />
                        <div className="text-sm font-medium">
                          拖放配置文件到这里
                        </div>
                        <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                          支持 .conf、.yaml 和项目备份。没有扩展名也能识别。
                        </p>
                        <button
                          type="button"
                          disabled={importLoading}
                          onClick={() => void handlePickFile()}
                          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-ink)' }}
                          className="mt-4 inline-flex items-center gap-1.5 rounded-md px-4 py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          {importLoading ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <FolderOpen className="h-3.5 w-3.5" />
                          )}
                          选择本地文件
                        </button>
                      </div>

                      {recentDownloads.length > 0 && (
                        <div>
                          <div
                            className="mb-1.5 flex items-center justify-between text-[11px] font-medium"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <span>“下载”文件夹中的配置</span>
                            <span>最近修改的排在前面</span>
                          </div>
                          <div
                            style={{
                              backgroundColor: 'var(--bg-app)',
                              borderColor: 'var(--border-subtle)',
                            }}
                            className="max-h-44 divide-y overflow-y-auto rounded-lg border"
                          >
                            {recentDownloads.map((item) => (
                              <button
                                key={item.path}
                                type="button"
                                disabled={importLoading}
                                onClick={() => void handleImportRecentDownload(item)}
                                style={{ borderColor: 'var(--border-subtle)' }}
                                className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium">{item.name}</div>
                                  <div
                                    className="mt-0.5 text-[11px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    {formatUpdatedAt(new Date(item.modifiedAtMs).toISOString())} ·{' '}
                                    {formatFileSize(item.sizeBytes)}
                                  </div>
                                </div>
                                <span
                                  style={{ color: 'var(--accent)' }}
                                  className="shrink-0 text-[11px] font-medium"
                                >
                                  导入
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {importTab === 'paste' && (
                    <div className="space-y-3">
                      <textarea
                        rows={9}
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                        placeholder="粘贴 Shadowrocket .conf、Mihomo YAML 配置或订阅内容..."
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                        className="font-mono w-full resize-none rounded-lg border p-3 text-xs outline-none focus:border-[var(--accent)]"
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={handleImportPaste}
                          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-ink)' }}
                          className="rounded-md px-4 py-1.5 text-xs font-medium"
                        >
                          识别并导入
                        </button>
                      </div>
                    </div>
                  )}

                  {importTab === 'url' && (
                    <div className="space-y-3">
                      <div>
                        <label className="mb-1.5 block text-xs font-medium">
                          配置或订阅链接（仅支持 http / https）
                        </label>
                        <input
                          type="url"
                          value={importUrl}
                          onChange={(e) => setImportUrl(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleImportUrl();
                          }}
                          placeholder="https://example.com/config.yaml"
                          style={{
                            backgroundColor: 'var(--bg-app)',
                            borderColor: 'var(--border-subtle)',
                          }}
                          className="w-full rounded-md border px-3 py-2 text-xs outline-none focus:border-[var(--accent)]"
                        />
                        <p className="mt-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          项目文件不含链接。导出配置可能含链接，请勿公开分享。
                        </p>
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={importLoading}
                          onClick={() => void handleImportUrl()}
                          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-ink)' }}
                          className="inline-flex items-center gap-1.5 rounded-md px-4 py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          {importLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          下载并导入
                        </button>
                      </div>
                    </div>
                  )}

                  {importError && (
                    <div
                      style={{
                        backgroundColor: 'rgba(220, 38, 38, 0.08)',
                        borderColor: 'var(--danger)',
                        color: 'var(--danger)',
                      }}
                      className="mt-4 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 break-all">
                        <AlertCircle className="h-4 w-4 shrink-0" />
                        {importError}
                      </span>
                      {lastImportActionRef.current && (
                        <button
                          type="button"
                          onClick={() => void lastImportActionRef.current?.()}
                          className="shrink-0 font-medium underline"
                        >
                          重试
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
