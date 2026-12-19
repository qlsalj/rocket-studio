import { formatAppDate, undoChangedMessage } from '@/lib/display';
import { failedCache, refreshedCache, usableNodeCount, usableNodes } from '@shared/subscription/cache';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Server,
  X,
} from 'lucide-react';
import { GITHUB_RULESET_CATALOG } from '@shared/github-catalog';
import {
  findPlaceholderMergeCandidates,
  mergePlaceholderIntoSubscription,
  reconcilePlaceholdersWithExistingSubscription,
  type AutoReconcileResult,
  type PlaceholderMergeCandidate,
} from '@shared/import/reconcile';
import { deriveRuleSetShortName, generateUuid } from '@shared/model/defaults';
import { addSubscription, upsertRuleSetEntry } from '@shared/model/ops';
import type {
  CachedNode,
  Project,
  RuleSetEntry,
  Subscription,
  SubscriptionKind,
  SubscriptionUserInfo,
} from '@shared/model/types';
import { inferRegionFromNodeName, isInfoNodeName } from '@shared/shadowrocket-spec';
import { parseFetchedSubscription } from '@shared/subscription/parse';
import { parseSubscriptionUserinfo, subscriptionNotice } from '@shared/subscription/userinfo';
import type { CatalogRuleSet } from '@shared/types';
import { showToast, showUndoToast, useCredentialStorage } from '@/lib/projectStore';
import { fetchText, stripUrlsFromError, toTauriCommandError } from '@/lib/tauri';
import type { SelectedObject } from './types';
import { LineSidebar } from './lineSidebar';

export interface LeftSidebarProps {
  onSearchPublic?: (query: string) => void;
  project: Project;
  secrets: Record<string, string>;
  selected: SelectedObject;
  refreshingSubIds: Set<string>;
  /** Bumped by other views (e.g. the topology's "+ 添加订阅") to open the add-subscription form. */
  addRequest?: number;
  libraryRequest?: number;
  onCreateLine: () => void;
  onChangeDefault: () => void;
  onCollapse?: () => void;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onSetSecret: (key: string, value: string) => Promise<void>;
  onRefreshSubscription: (subId: string) => Promise<void>;
  onOpenRuleSetBrowser: (ruleSetId: string) => void;
  onAddCatalogRuleSetToRoute: (item: CatalogRuleSet) => void;
  onCreateChainFromNode: (subId: string, nodeName: string) => void;
  onOpenLandingSetup?: (initial?: import('@shared/model/types').NodeRef | null) => void;
}

const REGION_LABELS: Record<string, string> = {
  HK: '香港',
  TW: '台湾',
  JP: '日本',
  SG: '新加坡',
  US: '美国',
  KR: '韩国',
  UK: '英国',
  DE: '德国',
  CA: '加拿大',
  AU: '澳大利亚',
  OTHER: '其他地区',
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatExpireInfo(expire?: number): { label: string; urgent: boolean; expired: boolean } | null {
  if (!expire || expire <= 0) return null;
  const ms = expire > 1e12 ? expire : expire * 1000;
  const daysLeft = Math.ceil((ms - Date.now()) / 86_400_000);
  const dateStr = formatAppDate(ms, { year: true });
  if (daysLeft < 0) {
    return { label: `已过期 (${dateStr})`, urgent: true, expired: true };
  }
  if (daysLeft <= 7) {
    return { label: `${daysLeft} 天后到期 (${dateStr})`, urgent: true, expired: false };
  }
  return { label: `到期 ${dateStr}`, urgent: false, expired: false };
}

export function subscriptionAddedMessage(name: string, nodes: CachedNode[]): string {
  return `已添加订阅「${name}」（${usableNodeCount(nodes)} 个节点）`;
}

export function inferSubNameFromUrl(rawUrl: string, kind: SubscriptionKind): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^www\./, '');
    if (host) return host;
  } catch {
    // ignore
  }
  return kind === 'landing' ? '我的 VPS' : '新机场';
}

export function catalogItemToRuleSetEntry(item: CatalogRuleSet): RuleSetEntry {
  return {
    id: item.id,
    name: deriveRuleSetShortName(item.name),
    category: item.category,
    shadowrocketUrl: item.url,
    ...(item.mihomo ? { mihomo: { ...item.mihomo } } : {}),
  };
}

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  project,
  secrets,
  selected,
  refreshingSubIds,
  addRequest = 0,
  libraryRequest = 0,
  onCreateLine,
  onChangeDefault,
  onCollapse,
  onSelect,
  onChangeProject,
  onSetSecret,
  onRefreshSubscription,
  onOpenRuleSetBrowser,
  onAddCatalogRuleSetToRoute,
  onSearchPublic,
  onCreateChainFromNode,
  onOpenLandingSetup,
}) => {
  const [expandedSubIds, setExpandedSubIds] = useState<Record<string, boolean>>({});
  const [nodeSearchBySub, setNodeSearchBySub] = useState<Record<string, string>>({});

  // Add subscription drawer state
  const [addOpen, setAddOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [newSubUrl, setNewSubUrl] = useState('');
  const [newSubName, setNewSubName] = useState('');
  const [newSubKind, setNewSubKind] = useState<SubscriptionKind>('airport');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewNodes, setPreviewNodes] = useState<CachedNode[] | null>(null);
  const previewProxies = useMemo(() => previewNodes && usableNodes(previewNodes), [previewNodes]);
  const [previewUserInfo, setPreviewUserInfo] = useState<SubscriptionUserInfo | undefined>(undefined);
  const [savingSub, setSavingSub] = useState(false);

  // RuleSet catalog panel state
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({});

  const mountedRef = useRef(true);
  const projectRef = useRef(project);
  projectRef.current = project;
  const newSubUrlRef = useRef(newSubUrl);
  newSubUrlRef.current = newSubUrl;
  const previewSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
    };
  }, []);

  const toggleSubExpand = (subId: string) => {
    setExpandedSubIds((prev) => ({ ...prev, [subId]: !prev[subId] }));
  };

  const resetAddForm = () => {
    previewSeqRef.current += 1;
    setNewSubUrl('');
    setNewSubName('');
    setNewSubKind('airport');
    setPreviewError(null);
    setPreviewNodes(null);
    setPreviewUserInfo(undefined);
    setPreviewLoading(false);
  };

  // Reset pending drawer state when switching to a different project
  useEffect(() => {
    resetAddForm();
    setAddOpen(false);
    setLibraryOpen(false);
    setCatalogOpen(false);
  }, [project.id]);

  const openLibrary = () => {
    setLibraryOpen(true);
    setCatalogOpen(true);
    setAddOpen(false);
  };
  const openAdd = () => {
    setAddOpen(true);
    setCatalogOpen(false);
  };
  // Run after project reset so a request that mounts the sidebar isn't lost.
  useEffect(() => {
    if (libraryRequest > 0) openLibrary();
  }, [libraryRequest]);
  useEffect(() => {
    if (addRequest > 0) openAdd();
  }, [addRequest]);

  const handlePreviewFetch = async () => {
    const trimmed = newSubUrl.trim();
    if (!trimmed) {
      setPreviewError('请先粘贴订阅链接');
      return;
    }
    const reqSeq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await fetchText({ url: trimmed, userAgent: 'clash.meta' });
      if (
        !mountedRef.current ||
        reqSeq !== previewSeqRef.current ||
        newSubUrlRef.current.trim() !== trimmed
      ) {
        return;
      }
      const nodes = parseFetchedSubscription(res.text);
      const userInfo = res.subscriptionUserinfo
        ? parseSubscriptionUserinfo(res.subscriptionUserinfo)
        : undefined;
      setPreviewNodes(nodes);
      setPreviewUserInfo(userInfo);
      setNewSubName((prev) => (prev.trim() ? prev : inferSubNameFromUrl(trimmed, newSubKind)));
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== previewSeqRef.current ||
        newSubUrlRef.current.trim() !== trimmed
      ) {
        return;
      }
      const tauriErr = toTauriCommandError(err, 'SUB_FETCH_FAILED');
      const safeErr = stripUrlsFromError(tauriErr.message) || '无法连接订阅服务器';
      setPreviewError(`下载失败，请检查链接和网络。${safeErr}`);
    } finally {
      if (mountedRef.current && reqSeq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const handleConfirmAddSub = async () => {
    if (savingSub) return;
    const trimmed = newSubUrl.trim();
    if (!trimmed) {
      setPreviewError('请输入订阅链接');
      return;
    }
    const startedProjectId = projectRef.current.id;
    setSavingSub(true);
    setPreviewError(null);
    try {
      let nodes = previewNodes;
      let userInfo = previewUserInfo;
      let cacheError: string | undefined;

      if (nodes === null) {
        try {
          const res = await fetchText({ url: trimmed, userAgent: 'clash.meta' });
          nodes = parseFetchedSubscription(res.text);
          userInfo = res.subscriptionUserinfo
            ? parseSubscriptionUserinfo(res.subscriptionUserinfo)
            : undefined;
        } catch (err) {
          const tauriErr = toTauriCommandError(err, 'SUB_FETCH_FAILED');
          const safeErr = stripUrlsFromError(tauriErr.message) || '无法连接订阅服务器';
          nodes = [];
          // Never persist subscription URLs into `.rsproj.json` (`sub.cache.error`).
          cacheError = `获取节点失败：${safeErr}`;
        }
      }

      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      const subId = generateUuid();
      const secretRef = `sec-sub-${subId}`;
      await onSetSecret(secretRef, trimmed);
      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      const name = newSubName.trim() || inferSubNameFromUrl(trimmed, newSubKind);
      const nextSecrets = { ...secrets, [secretRef]: trimmed };
      let reconcileRes: AutoReconcileResult | null = null;
      onChangeProject((prev) => {
        if (prev.id !== startedProjectId) return prev;
        const withSub = addSubscription(prev, {
          id: subId,
          name,
          kind: newSubKind,
          urlSecretRef: secretRef,
          cache: cacheError ? failedCache(undefined, cacheError) : refreshedCache(nodes ?? [], userInfo),
        });
        reconcileRes = reconcilePlaceholdersWithExistingSubscription(withSub, subId, nextSecrets);
        return reconcileRes.project;
      });

      const appliedReconcile = reconcileRes as AutoReconcileResult | null;
      onSelect({ kind: 'subscription', id: subId });
      if (appliedReconcile && appliedReconcile.totalMatched > 0) {
        const removedNote =
          appliedReconcile.removedPlaceholderNames.length > 0
            ? `，已移除临时订阅「${appliedReconcile.removedPlaceholderNames.join('、')}」`
            : '';
        showToast({
          message: `${subscriptionAddedMessage(name, nodes)}，已匹配原配置中的 ${appliedReconcile.totalMatched} 个节点${removedNote}`,
          variant: 'success',
          durationMs: 6000,
        });
      } else {
        showToast({
          message: subscriptionAddedMessage(name, nodes),
          variant: 'success',
        });
      }
      resetAddForm();
      setAddOpen(false);
    } catch (err) {
      if (!mountedRef.current) return;
      const tauriErr = toTauriCommandError(err, 'SUB_SAVE_FAILED');
      setPreviewError(tauriErr.message);
    } finally {
      if (mountedRef.current) {
        setSavingSub(false);
      }
    }
  };

  const groupedCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    const groups = new Map<string, CatalogRuleSet[]>();
    for (const item of GITHUB_RULESET_CATALOG) {
      if (
        q &&
        !item.name.toLowerCase().includes(q) &&
        !item.description.toLowerCase().includes(q) &&
        !item.category.toLowerCase().includes(q)
      ) {
        continue;
      }
      const list = groups.get(item.category) ?? [];
      list.push(item);
      groups.set(item.category, list);
    }
    return [...groups.entries()];
  }, [catalogQuery]);

  const handleOpenCatalogInBrowser = (item: CatalogRuleSet) => {
    const entry = catalogItemToRuleSetEntry(item);
    onChangeProject((prev) => {
      if (prev.settings.ruleSets.some((r) => r.id === entry.id)) return prev;
      return upsertRuleSetEntry(prev, entry);
    });
    onOpenRuleSetBrowser(entry.id);
  };

  if (!libraryOpen && !addOpen) {
    return <LineSidebar
      project={project}
      selected={selected}
      refreshingSubIds={refreshingSubIds}
      onSelect={onSelect}
      onCreateLine={onCreateLine}
      onChangeDefault={onChangeDefault}
      onCreateChainFromNode={onCreateChainFromNode}
      onLibrary={openLibrary}
      onAddSubscription={openAdd}
    />;
  }

  return (
    <aside
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
      }}
      aria-label="订阅管理和规则集库"
      className="flex h-full w-[260px] shrink-0 flex-col border-r"
    >
      <button type="button" className="mx-2 mt-2 flex items-center gap-2 rounded-lg p-2 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]"
        onClick={() => { resetAddForm(); setAddOpen(false); setLibraryOpen(false); setCatalogOpen(false); }}>
        <ArrowLeft size={14} />返回线路
      </button>
      {/* Subscriptions Section */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div
          style={{ borderColor: 'var(--border-subtle)' }}
          className="flex shrink-0 items-center justify-between border-b px-2.5 py-2"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <span>订阅</span>
            <span
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-muted)',
              }}
              className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
            >
              {project.subscriptions.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              if (addOpen) {
                resetAddForm();
                setAddOpen(false);
              } else {
                setAddOpen(true);
              }
            }}
            style={{ color: addOpen ? 'var(--text-primary)' : 'var(--text-muted)' }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            {addOpen ? <X className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
            {addOpen ? '取消' : '添加'}
          </button>
        </div>

        {/* Inline Add Subscription Drawer */}
        {addOpen && (
          <div
            style={{
              backgroundColor: 'var(--bg-app)',
              borderColor: 'var(--border-subtle)',
            }}
            className="min-h-0 shrink space-y-2.5 overflow-auto border-b p-3"
          >
            <div className="flex items-center gap-1.5">
              {(
                [
                  { id: 'airport', label: '机场节点' },
                  { id: 'landing', label: '落地节点' },
                ] as const
              ).map((opt) => {
                const active = newSubKind === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setNewSubKind(opt.id)}
                    style={{
                      backgroundColor: active ? 'var(--accent)' : 'var(--bg-surface)',
                      color: active ? '#ffffff' : 'var(--text-muted)',
                      borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                    }}
                    className="flex-1 rounded-md border py-1 text-[11px] font-medium transition-colors"
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-snug text-[var(--text-muted)]">
              {newSubKind === 'airport'
                ? '用于直接上网或中转。'
                : '用于设置最终出口。'}
            </p>

            <div>
              <input
                type="url"
                value={newSubUrl}
                onChange={(e) => {
                  setNewSubUrl(e.target.value);
                  setPreviewNodes(null);
                  setPreviewError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handlePreviewFetch();
                }}
                placeholder="粘贴订阅链接"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="w-full rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="flex items-center gap-1.5">
              <input
                value={newSubName}
                onChange={(e) => setNewSubName(e.target.value)}
                placeholder="订阅名称（可选）"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="min-w-0 flex-1 rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                disabled={previewLoading || !newSubUrl.trim()}
                onClick={() => void handlePreviewFetch()}
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1.5 text-[11px] font-medium hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {previewLoading ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                预览
              </button>
            </div>

            {previewError && (
              <div
                style={{
                  backgroundColor: 'rgba(220, 38, 38, 0.08)',
                  color: 'var(--danger)',
                }}
                className="flex items-start justify-between gap-2 rounded-md p-2 text-[11px]"
              >
                <span className="min-w-0 break-all">{previewError}</span>
                <button
                  type="button"
                  onClick={() => void handlePreviewFetch()}
                  className="shrink-0 font-medium underline"
                >
                  重试
                </button>
              </div>
            )}

            {previewProxies && (
              <div
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="rounded-md border p-2 text-[11px]"
              >
                <div className="font-medium text-[var(--success)]">
                  找到 {previewProxies.length} 个节点
                </div>
                {previewProxies.length > 0 && (
                  <div
                    className="mt-1 max-h-20 space-y-0.5 overflow-y-auto"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {previewProxies.slice(0, 8).map((n) => (
                      <div key={n.name} className="truncate">
                        {n.name}{' '}
                        <span className="font-mono text-[10px] opacity-75">[{n.type}]</span>
                      </div>
                    ))}
                    {previewProxies.length > 8 && (
                      <div>… 共 {previewProxies.length} 个节点</div>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={savingSub || !newSubUrl.trim()}
              onClick={() => void handleConfirmAddSub()}
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              className="flex w-full items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {savingSub && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              保存链接并添加订阅
            </button>
          </div>
        )}

        {/* Subscription List */}
        <div className="flex-1 space-y-1.5 overflow-y-auto p-2">
          {project.subscriptions.length === 0 ? (
            <div
              style={{
                backgroundColor: 'var(--bg-app)',
                borderColor: 'var(--border-subtle)',
              }}
              className="flex flex-col items-center rounded-lg border border-dashed px-3 py-6 text-center"
            >
              <Link2 className="mb-2 h-6 w-6" style={{ color: 'var(--text-muted)' }} />
              <div className="text-xs font-medium">还没有订阅</div>
              <p className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                可添加机场或落地订阅。
              </p>
              <button
                type="button"
                onClick={() => setAddOpen(true)}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="mt-3 inline-flex items-center gap-1 rounded-md px-3 py-1 text-xs font-medium"
              >
                <Plus className="h-3.5 w-3.5" />
                添加订阅
              </button>
            </div>
          ) : (
            project.subscriptions.map((sub) => {
              const mergeCandidates = findPlaceholderMergeCandidates(project, sub.id, secrets);
              const topCandidate = mergeCandidates[0];
              return (
                <SubscriptionCard
                  key={sub.id}
                  sub={sub}
                  hasSecret={Boolean(secrets[sub.urlSecretRef]?.trim())}
                  isSelected={selected?.kind === 'subscription' && selected.id === sub.id}
                  expanded={Boolean(expandedSubIds[sub.id])}
                  refreshing={refreshingSubIds.has(sub.id)}
                  searchQuery={nodeSearchBySub[sub.id] ?? ''}
                  topMergeCandidate={topCandidate}
                  onQuickMerge={
                    topCandidate
                      ? () => {
                          let beforeSnapshot: Project | null = null;
                          let matchedCount = 0;
                          let removed = false;
                          const committed = onChangeProject((p) => {
                            beforeSnapshot = p;
                            const res = mergePlaceholderIntoSubscription(
                              p,
                              sub.id,
                              topCandidate.subscriptionId,
                              { allowRegexOnly: true },
                            );
                            matchedCount = res.matchedNames.length;
                            removed = res.placeholderRemoved;
                            return res.project;
                          });
                          const afterSnapshot = committed ?? null;
                          onSelect({ kind: 'subscription', id: topCandidate.subscriptionId });
                          const msg = removed
                            ? `已将临时订阅「${sub.name}」合并到「${topCandidate.subscriptionName}」`
                            : `已将 ${matchedCount} 个同名节点移到「${topCandidate.subscriptionName}」`;
                          showUndoToast(msg, () => {
                            let blocked = false;
                            onChangeProject((cur) => {
                              if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
                              if (afterSnapshot && cur !== afterSnapshot) {
                                blocked = true;
                                return cur;
                              }
                              return beforeSnapshot;
                            });
                            if (blocked) {
                              showToast({
                                message: undoChangedMessage(),
                                variant: 'info',
                              });
                            }
                          });
                        }
                      : undefined
                  }
                  onSearchChange={(q) =>
                    setNodeSearchBySub((prev) => ({ ...prev, [sub.id]: q }))
                  }
                  onSelect={() => onSelect({ kind: 'subscription', id: sub.id })}
                  onToggleExpand={() => toggleSubExpand(sub.id)}
                  onRefresh={() => void onRefreshSubscription(sub.id)}
                  onCreateChain={(nodeName) => onCreateChainFromNode(sub.id, nodeName)}
                  onOpenLandingSetup={
                    sub.kind === 'landing' && onOpenLandingSetup
                      ? () => {
                          const firstReal = (sub.cache?.nodes ?? []).find(
                            (n) => !isInfoNodeName(n.name),
                          );
                          onOpenLandingSetup(
                            firstReal
                              ? { kind: 'sub', subscriptionId: sub.id, nodeName: firstReal.name }
                              : null,
                          );
                        }
                      : undefined
                  }
                />
              );
            })
          )}
        </div>
      </div>

      {/* Collapsible RuleSet Catalog Panel (Section 13.4) */}
      <div
        style={{ borderColor: 'var(--border-subtle)' }}
        className={`flex flex-col border-t ${catalogOpen ? 'h-[42%] min-h-[180px]' : 'shrink-0'}`}
      >
        <button
          type="button"
          onClick={() => setCatalogOpen((v) => !v)}
          style={{ borderColor: 'var(--border-subtle)' }}
          className="flex shrink-0 items-center justify-between px-3 py-2 text-xs font-semibold hover:bg-[var(--bg-subtle)]"
        >
          <span className="flex items-center gap-1.5">
            {catalogOpen ? (
              <ChevronDown className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
            )}
            规则集库
          </span>
          <span className="text-[10px] font-normal" style={{ color: 'var(--text-muted)' }}>
            {GITHUB_RULESET_CATALOG.length} 项
          </span>
        </button>

        {catalogOpen && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0 px-2.5 pb-2">
              <div
                style={{
                  backgroundColor: 'var(--bg-app)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="flex items-center gap-1.5 rounded-md border px-2 py-1"
              >
                <Search className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  value={catalogQuery}
                  onChange={(e) => setCatalogQuery(e.target.value)}
                  placeholder="搜索规则集（OpenAI、Netflix...）"
                  className="min-w-0 flex-1 bg-transparent text-[11px] outline-none"
                />
                {catalogQuery && (
                  <button
                    type="button"
                    onClick={() => setCatalogQuery('')}
                    style={{ color: 'var(--text-muted)' }}
                    aria-label="清空搜索"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 space-y-1.5 overflow-y-auto px-2.5 pb-2.5">
              {catalogQuery.trim() && onSearchPublic && (
                <button type="button" onClick={() => onSearchPublic(catalogQuery.trim())}
                  className="w-full rounded-md bg-[var(--accent-soft)] py-1.5 text-xs text-[var(--accent)]">
                  联网查找
                </button>
              )}
              {groupedCatalog.length === 0 ? (
                <div
                  className="py-6 text-center text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  未找到匹配的规则集
                </div>
              ) : (
                groupedCatalog.map(([category, items]) => {
                  const collapsed = Boolean(collapsedCategories[category]) && !catalogQuery;
                  return (
                    <div key={category}>
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedCategories((prev) => ({
                            ...prev,
                            [category]: !prev[category],
                          }))
                        }
                        style={{ color: 'var(--text-muted)' }}
                        className="flex w-full items-center justify-between rounded px-1.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-subtle)]"
                      >
                        <span className="flex items-center gap-1">
                          {collapsed ? (
                            <ChevronRight className="h-3 w-3" />
                          ) : (
                            <ChevronDown className="h-3 w-3" />
                          )}
                          {category}
                        </span>
                        <span className="text-[10px]">{items.length}</span>
                      </button>

                      {!collapsed && (
                        <div className="mt-0.5 space-y-0.5 pl-1">
                          {items.map((item) => {
                            const shortName = deriveRuleSetShortName(item.name);
                            return (
                              <div
                                key={item.id}
                                draggable
                                onDragStart={(e) => {
                                  e.dataTransfer.setData(
                                    'application/x-rocket-ruleset',
                                    JSON.stringify({ id: item.id }),
                                  );
                                }}
                                title={item.description}
                                className="group flex items-center justify-between gap-1 rounded-md px-2 py-1 text-xs transition-colors hover:bg-[var(--bg-subtle)]"
                              >
                                <span className="min-w-0 flex-1 truncate text-[11px]">
                                  {shortName}
                                </span>
                                <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                                  <button
                                    type="button"
                                    onClick={() => onAddCatalogRuleSetToRoute(item)}
                                    title="添加为新分流"
                                    style={{ color: 'var(--text-muted)' }}
                                    className="rounded p-1 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                                  >
                                    <Plus className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenCatalogInBrowser(item)}
                                    title="在规则集浏览器中查看"
                                    style={{ color: 'var(--text-muted)' }}
                                    className="rounded p-1 hover:bg-[var(--bg-app)] hover:text-[var(--text-primary)]"
                                  >
                                    <ExternalLink className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};

interface SubscriptionCardProps {
  sub: Subscription;
  hasSecret: boolean;
  isSelected: boolean;
  expanded: boolean;
  refreshing: boolean;
  searchQuery: string;
  topMergeCandidate?: PlaceholderMergeCandidate;
  onQuickMerge?: () => void;
  onSearchChange: (q: string) => void;
  onSelect: () => void;
  onToggleExpand: () => void;
  onRefresh: () => void;
  onCreateChain: (nodeName: string) => void;
  onOpenLandingSetup?: () => void;
}

const SubscriptionCard: React.FC<SubscriptionCardProps> = ({
  sub,
  hasSecret,
  isSelected,
  expanded,
  refreshing,
  searchQuery,
  topMergeCandidate,
  onQuickMerge,
  onSearchChange,
  onSelect,
  onToggleExpand,
  onRefresh,
  onCreateChain,
  onOpenLandingSetup,
}) => {
  const { unread } = useCredentialStorage();
  const notice = subscriptionNotice(sub.cache?.nodes);
  const nodes = useMemo(() => usableNodes(sub.cache?.nodes), [sub.cache?.nodes]);
  const userInfo = sub.cache?.userInfo;
  const usedBytes = (userInfo?.upload ?? 0) + (userInfo?.download ?? 0);
  const totalBytes = userInfo?.total ?? 0;
  const usagePct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : null;
  const expireInfo = formatExpireInfo(userInfo?.expire);

  const groupedNodes = useMemo(() => {
    if (!expanded) return [];
    const q = searchQuery.trim().toLowerCase();
    const groups = new Map<string, CachedNode[]>();
    for (const n of nodes) {
      const region = n.region || inferRegionFromNodeName(n.name);
      if (
        q &&
        !n.name.toLowerCase().includes(q) &&
        !n.type.toLowerCase().includes(q) &&
        !region.toLowerCase().includes(q) &&
        !(REGION_LABELS[region] ?? '').includes(q)
      ) {
        continue;
      }
      const list = groups.get(region) ?? [];
      list.push(n);
      groups.set(region, list);
    }
    return [...groups.entries()];
  }, [expanded, nodes, searchQuery]);

  return (
    <div
      style={{
        backgroundColor: isSelected ? 'var(--bg-subtle)' : 'transparent',
        borderColor: isSelected ? 'var(--accent)' : 'var(--border-subtle)',
      }}
      className="rounded-lg border transition-colors"
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect();
          }
        }}
        className="cursor-pointer p-2"
      >
        <div className="flex items-start justify-between gap-1.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-xs font-semibold">{sub.name}</span>
              <span
                style={{ color: 'var(--text-muted)' }}
                className="shrink-0 text-[10px]"
              >
                {sub.kind === 'landing' ? '落地' : '机场'}
              </span>
            </div>
            <div
              className="mt-1 flex items-center gap-2 text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>{nodes.length} 个节点</span>
              {!hasSecret && unread(sub.urlSecretRef) ? (
                <span className="text-[var(--warning)]">链接未读取</span>
              ) : !hasSecret ? (
                <span title="刷新节点和导出 Mihomo 配置需要订阅链接。">· 未填链接</span>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={refreshing || !hasSecret}
              onClick={(e) => {
                e.stopPropagation();
                onRefresh();
              }}
              title={hasSecret ? '刷新订阅' : '请先在右侧属性面板补全订阅链接'}
              aria-label={`刷新订阅 ${sub.name}`}
              style={{ color: 'var(--text-muted)' }}
              className="rounded p-1 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpand();
              }}
              title={expanded ? '收起节点' : '展开节点'}
              aria-label={expanded ? '收起节点' : '展开节点'}
              style={{ color: 'var(--text-muted)' }}
              className="rounded p-1 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* Traffic progress bar */}
        {notice && <div className="text-xs text-[var(--text-muted)]">{notice}</div>}
        {usagePct !== null && (
          <div className="mt-2">
            <div
              className="mb-1 flex justify-between text-[10px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>
                {formatBytes(usedBytes)} / {formatBytes(totalBytes)}
              </span>
              <span>{usagePct}%</span>
            </div>
            <div
              style={{ backgroundColor: 'var(--bg-subtle)' }}
              className="h-1.5 w-full overflow-hidden rounded-full"
            >
              <div
                style={{
                  width: `${usagePct}%`,
                  backgroundColor:
                    usagePct >= 90
                      ? 'var(--danger)'
                      : usagePct >= 75
                        ? 'var(--warning)'
                        : 'var(--accent)',
                }}
                className="h-full rounded-full transition-all"
              />
            </div>
          </div>
        )}

        {/* Expiry Date */}
        {expireInfo && (
          <div
            style={{
              color: expireInfo.expired
                ? 'var(--danger)'
                : expireInfo.urgent
                  ? 'var(--warning)'
                  : 'var(--text-muted)',
            }}
            className={`mt-1.5 text-[10px] ${expireInfo.urgent ? 'font-semibold' : ''}`}
          >
            {expireInfo.label}
          </div>
        )}

        {/* One-click merge banner when a matching real subscription already exists */}
        {topMergeCandidate && onQuickMerge && (
          <div
            style={{
              backgroundColor: 'var(--accent-soft)',
              borderColor: 'var(--accent)',
            }}
            className="mt-2 flex items-center justify-between gap-1.5 rounded-md border border-dashed px-2 py-1.5 text-[10px]"
          >
            <span className="min-w-0 truncate text-[var(--text-primary)]">
              {topMergeCandidate.totalReferencedCount > 0
                ? `匹配「${topMergeCandidate.subscriptionName}」(${topMergeCandidate.matchedCount}/${topMergeCandidate.totalReferencedCount})`
                : `可合并到「${topMergeCandidate.subscriptionName}」`}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onQuickMerge();
              }}
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium hover:opacity-90"
            >
              合并订阅
            </button>
          </div>
        )}

        {/* Error banner (URL redacted) */}
        {sub.cache?.error && (
          <div
            style={{
              backgroundColor: 'rgba(220, 38, 38, 0.08)',
              color: 'var(--danger)',
            }}
            className="mt-2 flex items-start justify-between gap-1.5 rounded px-2 py-1.5 text-[10px]"
          >
            <span className="flex min-w-0 items-start gap-1 break-all">
              <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
              {sub.cache.error}
            </span>
            {hasSecret && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRefresh();
                }}
                className="shrink-0 font-semibold underline"
              >
                重试
              </button>
            )}
          </div>
        )}
      </div>

      {/* Expanded region-grouped node list */}
      {expanded && (
        <div
          style={{ borderColor: 'var(--border-subtle)' }}
          className="border-t px-2.5 pb-2.5 pt-2"
        >
          <div
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
            className="mb-2 flex items-center gap-1 rounded border px-2 py-1"
          >
            <Search className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <input
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="筛选节点..."
              className="min-w-0 flex-1 bg-transparent text-[11px] outline-none"
            />
          </div>

          {groupedNodes.length === 0 ? (
            <div className="py-2 text-center text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {nodes.length === 0 ? '暂无节点，请先刷新订阅' : '无匹配节点'}
            </div>
          ) : (
            <div className="max-h-56 space-y-2 overflow-y-auto pr-0.5">
              {groupedNodes.map(([region, list]) => (
                <div key={region}>
                  <div
                    className="mb-0.5 flex items-center justify-between text-[10px] font-medium"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span>{REGION_LABELS[region] ?? region}</span>
                    <span>{list.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {list.map((node) => (
                      <div
                        key={node.name}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData(
                            'application/x-rocket-node',
                            JSON.stringify({
                              kind: 'sub',
                              subscriptionId: sub.id,
                              nodeName: node.name,
                            }),
                          );
                        }}
                        className="group flex items-center justify-between gap-1 rounded px-1.5 py-1 text-[11px] hover:bg-[var(--bg-surface)]"
                      >
                        <span className="min-w-0 flex-1 truncate">{node.name}</span>
                        {node.type && node.type !== 'unknown' && (
                          <span
                            style={{ color: 'var(--text-muted)' }}
                            className="font-mono shrink-0 text-[9px] uppercase"
                          >
                            {node.type}
                          </span>
                        )}
                        {sub.kind === 'landing' && (
                          <button
                            type="button"
                            onClick={() => onCreateChain(node.name)}
                            title="选择直连此节点或通过机场中转"
                            style={{ color: 'var(--accent)' }}
                            className="hidden shrink-0 rounded px-1 text-[10px] font-medium hover:bg-[var(--accent-soft)] group-hover:inline"
                          >
                            配置线路
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
