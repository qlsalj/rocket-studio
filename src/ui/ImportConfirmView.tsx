import { displayNotice } from './displayLabels';
import { failedCache, usableNodeCount, usableNodes } from '@shared/subscription/cache';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Code2,
  Info,
  KeyRound,
  Layers,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  cleanupEmptyPlaceholderSubscription,
  getPlaceholderReferencedNodeNames,
  reconcilePlaceholderSubscription,
  refreshReconciledSubscription,
  removeReconciledSubscription,
} from '@shared/import/reconcile';
import { generateUuid } from '@shared/model/defaults';
import { addChain, updateChain, updateSubscription } from '@shared/model/ops';
import { MergeGroupsError, mergeGroups } from '@shared/model/groupMerge';
import type {
  Chain,
  ExitRef,
  ImportFinding,
  ImportResult,
  NodeRef,
  Project,
  Subscription,
  SubscriptionKind,
} from '@shared/model/types';
import { parseFetchedSubscription } from '@shared/subscription/parse';
import { parseSubscriptionUserinfo } from '@shared/subscription/userinfo';
import { showToast } from '@/lib/projectStore';
import { fetchText, stripUrlsFromError, toTauriCommandError } from '@/lib/tauri';

export interface ImportConfirmViewProps {
  importResult: ImportResult;
  project: Project;
  secrets: Record<string, string>;
  onUpdateProject: (updater: (p: Project) => Project) => void;
  onSetSecret: (key: string, value: string) => Promise<void>;
  onDeleteSecret: (key: string) => Promise<void>;
  onFinish: () => void;
  onCancel: () => void;
}

function replacePolicyRefWithChain(ref: ExitRef, policyId: string, chainId: string): ExitRef {
  if (ref.kind === 'policy' && ref.policyId === policyId) {
    return { kind: 'chain', chainId };
  }
  return ref;
}

/**
 * Convert a single-node select policy (identified by possible-chain finding)
 * into a Chain with the same name and rewire all references cleanly.
 */
function convertPolicyToChain(
  project: Project,
  policyId: string,
  landingNode: NodeRef,
  via: ExitRef,
): Project {
  const policy = project.policies.find((p) => p.id === policyId);
  if (!policy) return project;

  const chainId = `chain-${policy.id}`;
  // First remove placeholder policy so Chain keeps the exact original name
  const withoutPolicy: Project = {
    ...project,
    policies: project.policies
      .filter((p) => p.id !== policyId)
      .map((p) => ({
        ...p,
        members: p.members.map((m) =>
          m.kind === 'policy' && m.policyId === policyId
            ? { kind: 'chain' as const, chainId }
            : m,
        ),
      })),
    chains: project.chains.map((c) => ({
      ...c,
      via: replacePolicyRefWithChain(c.via, policyId, chainId),
    })),
    routes: project.routes.map((r) => ({
      ...r,
      target: replacePolicyRefWithChain(r.target, policyId, chainId),
    })),
    final: replacePolicyRefWithChain(project.final, policyId, chainId),
  };

  return addChain(withoutPolicy, {
    id: chainId,
    name: policy.name,
    landing: landingNode,
    via,
  });
}

interface AddedSubRecord {
  id: string;
  name: string;
  kind: SubscriptionKind;
  totalNodes: number;
  matchedCount: number;
  fetchWarning?: string;
}

function inferSubNameFromUrl(rawUrl: string, kind: SubscriptionKind): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^www\./, '');
    if (host) return host;
  } catch {
    // ignore
  }
  return kind === 'landing' ? '自建落地' : '我的机场';
}

export const ImportConfirmView: React.FC<ImportConfirmViewProps> = ({
  importResult,
  project,
  secrets,
  onUpdateProject,
  onSetSecret,
  onDeleteSecret,
  onFinish,
  onCancel,
}) => {
  const [resolvedIds, setResolvedIds] = useState<Record<string, string>>({});
  const [urlInputs, setUrlInputs] = useState<Record<string, string>>({});
  const [nameInputs, setNameInputs] = useState<Record<string, string>>({});
  const [kindInputs, setKindInputs] = useState<Record<string, SubscriptionKind>>({});
  const [addedSubsByFinding, setAddedSubsByFinding] = useState<Record<string, AddedSubRecord[]>>({});
  const [showAddMoreByFinding, setShowAddMoreByFinding] = useState<Record<string, boolean>>({});
  const [fetchingFindingId, setFetchingFindingId] = useState<string | null>(null);
  const [busySubKey, setBusySubKey] = useState<string | null>(null);
  const [errorByFindingId, setErrorByFindingId] = useState<Record<string, string>>({});
  const [selectedViaByFindingId, setSelectedViaByFindingId] = useState<Record<string, string>>({});
  const [mergeNameByFindingId, setMergeNameByFindingId] = useState<Record<string, string>>({});
  const [selectedLandingByFindingId, setSelectedLandingByFindingId] = useState<
    Record<string, string>
  >({});

  const mountedRef = useRef(true);
  const projectRef = useRef(project);
  projectRef.current = project;
  const secretsRef = useRef(secrets);
  secretsRef.current = secrets;

  const originalPlaceholdersById = useMemo(() => {
    const map = new Map<string, Subscription>();
    for (const sub of importResult.project.subscriptions) {
      map.set(sub.id, sub);
    }
    return map;
  }, [importResult]);

  const isSubBusy = fetchingFindingId !== null || busySubKey !== null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const findings = importResult.findings;
  const resolvedCount = Object.keys(resolvedIds).length;

  const markResolved = (id: string, note: string) => {
    setResolvedIds((prev) => ({ ...prev, [id]: note }));
  };

  const syncMissingSubResolvedState = (
    findingId: string,
    nextAdded: AddedSubRecord[],
    remainingUnmatchedCount: number,
  ) => {
    const hasFailure = nextAdded.some((item) => Boolean(item.fetchWarning));
    if (nextAdded.length > 0 && remainingUnmatchedCount === 0 && !hasFailure) {
      setShowAddMoreByFinding((prev) => ({ ...prev, [findingId]: false }));
      const totalMatched = nextAdded.reduce((acc, item) => acc + item.matchedCount, 0);
      markResolved(
        findingId,
        totalMatched > 0
          ? `已添加 ${nextAdded.length} 个订阅，配置中的 ${totalMatched} 个节点均已匹配`
          : `已添加 ${nextAdded.length} 个订阅`,
      );
    } else {
      setResolvedIds((prev) => {
        if (!(findingId in prev)) return prev;
        const next = { ...prev };
        delete next[findingId];
        return next;
      });
    }
  };

  const handleFinishAll = () => {
    // Clean up any regex-only ghost placeholders that already have real subscriptions added
    const placeholdersToClean = findings
      .filter(
        (f) =>
          f.kind === 'missing-sub-url' &&
          f.ref?.kind === 'subscription' &&
          (addedSubsByFinding[f.id]?.length ?? 0) > 0,
      )
      .map((f) => f.ref!.id);

    if (placeholdersToClean.length > 0) {
      onUpdateProject((prev) => {
        let next = prev;
        for (const pid of placeholdersToClean) {
          next = cleanupEmptyPlaceholderSubscription(next, pid);
        }
        return next;
      });
    }
    onFinish();
  };

  const viaOptions = useMemo(() => {
    const opts: { key: string; label: string; ref: ExitRef }[] = [];
    for (const p of project.policies) {
      opts.push({
        key: `policy:${p.id}`,
        label: `线路：${p.name}（${POLICY_TYPE_LABEL[p.type]}）`,
        ref: { kind: 'policy', policyId: p.id },
      });
    }
    for (const sub of project.subscriptions) {
      for (const n of usableNodes(sub.cache?.nodes)) {
        opts.push({
          key: `node:${sub.id}:${n.name}`,
          label: `节点：${n.name} (${sub.name})`,
          ref: { kind: 'node', node: { kind: 'sub', subscriptionId: sub.id, nodeName: n.name } },
        });
      }
    }
    for (const mn of project.manualNodes) {
      opts.push({
        key: `manual:${mn.id}`,
        label: `手动节点：${mn.name}`,
        ref: { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } },
      });
    }
    return opts;
  }, [project.policies, project.subscriptions, project.manualNodes]);

  const handleSaveMissingSubUrl = async (finding: ImportFinding) => {
    if (isSubBusy) return;
    const placeholderId = finding.ref?.kind === 'subscription' ? finding.ref.id : undefined;
    if (!placeholderId) return;

    const rawUrl = (urlInputs[finding.id] ?? '').trim();
    if (!rawUrl) {
      setErrorByFindingId((prev) => ({ ...prev, [finding.id]: '请输入订阅链接' }));
      return;
    }

    const startedProjectId = projectRef.current.id;
    const kind: SubscriptionKind = kindInputs[finding.id] ?? 'airport';
    const desiredName =
      (nameInputs[finding.id] ?? '').trim() || inferSubNameFromUrl(rawUrl, kind);
    const prevAdded = addedSubsByFinding[finding.id] ?? [];
    const newSubId = generateUuid();

    setFetchingFindingId(finding.id);
    setErrorByFindingId((prev) => {
      const next = { ...prev };
      delete next[finding.id];
      return next;
    });

    try {
      const placeholder = projectRef.current.subscriptions.find((s) => s.id === placeholderId);
      const userAgent = placeholder?.userAgent || 'clash.meta';

      let fetchedNodes: ReturnType<typeof parseFetchedSubscription> = [];
      let userInfo: ReturnType<typeof parseSubscriptionUserinfo> | undefined;
      let fetchWarning: string | undefined;

      try {
        const res = await fetchText({ url: rawUrl, userAgent });
        fetchedNodes = parseFetchedSubscription(res.text);
        const parsedUi = res.subscriptionUserinfo
          ? parseSubscriptionUserinfo(res.subscriptionUserinfo)
          : undefined;
        if (parsedUi && Object.keys(parsedUi).length > 0) {
          userInfo = parsedUi;
        }
      } catch (fetchErr) {
        const tauriErr = toTauriCommandError(fetchErr, 'SUB_FETCH_FAILED');
        const safeErr = stripUrlsFromError(tauriErr.message) || '无法连接订阅服务器';
        fetchWarning = `获取节点失败：${safeErr}`;
      }

      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      const reconcileInput = {
        id: newSubId,
        name: desiredName,
        kind,
        userAgent,
        nodes: fetchedNodes,
        userInfo,
        error: fetchWarning,
      };
      // Always keep the placeholder ID distinct from real subscriptions so
      // retry, delete, and "continue adding" never alias a real subscription as placeholder.
      const reconcileOpts = { reusePlaceholderIfComplete: false };
      const preview = reconcilePlaceholderSubscription(
        projectRef.current,
        placeholderId,
        reconcileInput,
        reconcileOpts,
      );

      await onSetSecret(preview.savedSubscription.urlSecretRef, rawUrl);
      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      let reconciled = preview;
      onUpdateProject((prev) => {
        if (prev.id !== startedProjectId) return prev;
        reconciled = reconcilePlaceholderSubscription(
          prev,
          placeholderId,
          reconcileInput,
          reconcileOpts,
        );
        return reconciled.project;
      });

      const record: AddedSubRecord = {
        id: reconciled.savedSubscription.id,
        name: reconciled.savedSubscription.name,
        kind: reconciled.savedSubscription.kind,
        totalNodes: usableNodeCount(fetchedNodes),
        matchedCount: reconciled.matchedNames.length,
        fetchWarning,
      };
      const nextAdded = [...prevAdded, record];
      setAddedSubsByFinding((prev) => ({ ...prev, [finding.id]: nextAdded }));

      // Clear inputs for easy consecutive multi-subscription paste
      setUrlInputs((prev) => ({ ...prev, [finding.id]: '' }));
      setNameInputs((prev) => ({ ...prev, [finding.id]: '' }));

      syncMissingSubResolvedState(
        finding.id,
        nextAdded,
        reconciled.remainingUnmatchedNames.length,
      );

      if (reconciled.remainingUnmatchedNames.length === 0 && !fetchWarning) {
        if (nextAdded.some((item) => Boolean(item.fetchWarning))) {
          showToast({
            message: `已添加「${reconciled.savedSubscription.name}」，节点已匹配。`,
            variant: 'info',
          });
        }
      } else if (reconciled.matchedNames.length > 0) {
        showToast({
          message: `已添加「${reconciled.savedSubscription.name}」，自动匹配到 ${reconciled.matchedNames.length} 个节点（还剩 ${reconciled.remainingUnmatchedNames.length} 个未匹配）`,
          variant: 'success',
        });
      } else if (fetchWarning) {
        showToast({
          message: `已保存「${reconciled.savedSubscription.name}」的链接，但未能获取节点，请重试`,
          variant: 'warning',
        });
      } else {
        showToast({
          message: `已添加「${reconciled.savedSubscription.name}」的 ${usableNodeCount(fetchedNodes)} 个节点，名称与原配置不同`,
          variant: 'info',
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const tauriErr = toTauriCommandError(err, 'SECRET_SAVE_FAILED');
      setErrorByFindingId((prev) => ({ ...prev, [finding.id]: tauriErr.message }));
    } finally {
      if (mountedRef.current) {
        setFetchingFindingId(null);
      }
    }
  };

  const handleRetryAddedSub = async (finding: ImportFinding, rec: AddedSubRecord) => {
    if (isSubBusy) return;
    const placeholderId = finding.ref?.kind === 'subscription' ? finding.ref.id : undefined;
    if (!placeholderId) return;

    const existingSub = projectRef.current.subscriptions.find((s) => s.id === rec.id);
    if (!existingSub) return;

    const rawUrl = secretsRef.current[existingSub.urlSecretRef]?.trim();
    if (!rawUrl) {
      showToast({
        message: `未读取「${rec.name}」的订阅链接，请重试或重新粘贴`,
        variant: 'warning',
      });
      return;
    }

    const startedProjectId = projectRef.current.id;
    const userAgent = existingSub.userAgent || 'clash.meta';

    setBusySubKey(`retry:${rec.id}`);
    setErrorByFindingId((prev) => {
      const next = { ...prev };
      delete next[finding.id];
      return next;
    });

    try {
      let fetchedNodes: ReturnType<typeof parseFetchedSubscription> = [];
      let userInfo: ReturnType<typeof parseSubscriptionUserinfo> | undefined;
      let fetchWarning: string | undefined;
      let fetchErrorDetail: string | undefined;

      try {
        const res = await fetchText({ url: rawUrl, userAgent });
        fetchedNodes = parseFetchedSubscription(res.text);
        const parsedUi = res.subscriptionUserinfo
          ? parseSubscriptionUserinfo(res.subscriptionUserinfo)
          : undefined;
        if (parsedUi && Object.keys(parsedUi).length > 0) {
          userInfo = parsedUi;
        }
      } catch (fetchErr) {
        const tauriErr = toTauriCommandError(fetchErr, 'SUB_FETCH_FAILED');
        fetchErrorDetail = stripUrlsFromError(tauriErr.message) || '无法连接订阅服务器';
        fetchWarning = `获取节点失败：${fetchErrorDetail}`;
      }

      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      const prevAdded = addedSubsByFinding[finding.id] ?? [];

      if (fetchWarning) {
        onUpdateProject((prev) => {
          if (prev.id !== startedProjectId) return prev;
          const target = prev.subscriptions.find((s) => s.id === rec.id);
          if (!target) return prev;
          return updateSubscription(prev, rec.id, {
            cache: failedCache(target.cache, fetchWarning),
          });
        });
        const nextAdded = prevAdded.map((item) =>
          item.id === rec.id ? { ...item, fetchWarning } : item,
        );
        setAddedSubsByFinding((prev) => ({ ...prev, [finding.id]: nextAdded }));
        const remainingCount = projectRef.current.subscriptions.some((s) => s.id === placeholderId)
          ? getPlaceholderReferencedNodeNames(projectRef.current, placeholderId).length
          : 0;
        syncMissingSubResolvedState(finding.id, nextAdded, remainingCount);
        showToast({
          message: `刷新「${rec.name}」失败：${fetchErrorDetail}`,
          variant: 'warning',
        });
        return;
      }

      const refreshInput = { nodes: fetchedNodes, userInfo };
      let refreshed = refreshReconciledSubscription(
        projectRef.current,
        placeholderId,
        rec.id,
        refreshInput,
      );
      onUpdateProject((prev) => {
        if (prev.id !== startedProjectId) return prev;
        const nextRes = refreshReconciledSubscription(prev, placeholderId, rec.id, refreshInput);
        if (!nextRes) return prev;
        refreshed = nextRes;
        return nextRes.project;
      });
      if (!refreshed) return;

      const nextMatchedCount =
        rec.id === placeholderId
          ? refreshed.matchedNames.length
          : rec.matchedCount + refreshed.matchedNames.length;
      const nextAdded = prevAdded.map((item) =>
        item.id === rec.id
          ? {
              ...item,
              totalNodes: usableNodeCount(fetchedNodes),
              matchedCount: nextMatchedCount,
              fetchWarning: undefined,
            }
          : item,
      );
      setAddedSubsByFinding((prev) => ({ ...prev, [finding.id]: nextAdded }));
      syncMissingSubResolvedState(
        finding.id,
        nextAdded,
        refreshed.remainingUnmatchedNames.length,
      );

      if (refreshed.matchedNames.length > 0 && rec.id !== placeholderId) {
        showToast({
          message: `已刷新「${rec.name}」（${usableNodeCount(fetchedNodes)} 个节点），自动匹配到 ${refreshed.matchedNames.length} 个节点`,
          variant: 'success',
        });
      } else {
        showToast({
          message: `已刷新「${rec.name}」（${usableNodeCount(fetchedNodes)} 个节点）`,
          variant: 'success',
        });
      }
    } finally {
      if (mountedRef.current) {
        setBusySubKey(null);
      }
    }
  };

  const handleDeleteAddedSub = async (finding: ImportFinding, rec: AddedSubRecord) => {
    if (isSubBusy) return;
    const placeholderId = finding.ref?.kind === 'subscription' ? finding.ref.id : undefined;
    if (!placeholderId) return;

    const existingSub = projectRef.current.subscriptions.find((s) => s.id === rec.id);
    const startedProjectId = projectRef.current.id;

    setBusySubKey(`delete:${rec.id}`);
    setErrorByFindingId((prev) => {
      const next = { ...prev };
      delete next[finding.id];
      return next;
    });

    try {
      if (existingSub?.urlSecretRef) {
        try {
          await onDeleteSecret(existingSub.urlSecretRef);
        } catch {
          // Do not block removal from the import list if keyring cleanup fails
        }
      }

      if (!mountedRef.current || projectRef.current.id !== startedProjectId) return;

      const prevAdded = addedSubsByFinding[finding.id] ?? [];
      const nextAdded = prevAdded.filter((item) => item.id !== rec.id);
      const originalPlaceholder = originalPlaceholdersById.get(placeholderId);
      const removeOpts = { restorePlaceholderIfNoneLeft: nextAdded.length === 0 };

      let removed = removeReconciledSubscription(
        projectRef.current,
        placeholderId,
        rec.id,
        originalPlaceholder,
        removeOpts,
      );
      onUpdateProject((prev) => {
        if (prev.id !== startedProjectId) return prev;
        removed = removeReconciledSubscription(
          prev,
          placeholderId,
          rec.id,
          originalPlaceholder,
          removeOpts,
        );
        return removed.project;
      });

      setAddedSubsByFinding((prev) => ({ ...prev, [finding.id]: nextAdded }));
      syncMissingSubResolvedState(finding.id, nextAdded, removed.remainingUnmatchedNames.length);

      showToast({
        message:
          removed.restoredNodeNames.length > 0
            ? `已删除「${rec.name}」，${removed.restoredNodeNames.length} 个节点需要重新匹配订阅`
            : `已删除「${rec.name}」`,
        variant: 'info',
      });
    } finally {
      if (mountedRef.current) {
        setBusySubKey(null);
      }
    }
  };

  const handleConfirmChain = (finding: ImportFinding) => {
    const policyId =
      (finding.details?.policyId as string | undefined) ??
      (finding.ref?.kind === 'policy' ? finding.ref.id : undefined);
    const landingNode = finding.details?.landingNode as NodeRef | undefined;
    if (!policyId || !landingNode) return;

    const candidateOptions = viaOptions.filter((o) => o.key !== `policy:${policyId}`);
    const chosenKey = selectedViaByFindingId[finding.id] ?? candidateOptions[0]?.key;
    const chosen = candidateOptions.find((o) => o.key === chosenKey);
    if (!chosen) {
      showToast({ message: '请选择前置线路或节点', variant: 'warning' });
      return;
    }

    onUpdateProject((prev) => convertPolicyToChain(prev, policyId, landingNode, chosen.ref));
    markResolved(finding.id, `已确认为中转线路（前置：${chosen.label}）`);
  };

  const handleResolveAmbiguousLanding = (finding: ImportFinding) => {
    const chainId = finding.ref?.kind === 'chain' ? finding.ref.id : undefined;
    const chain: Chain | undefined = chainId
      ? project.chains.find((c) => c.id === chainId)
      : undefined;
    if (!chain || chain.landing.kind !== 'sub') return;
    const subscriptionId = chain.landing.subscriptionId;
    const sub = project.subscriptions.find((s) => s.id === subscriptionId);
    const defaultNodeName = usableNodes(sub?.cache?.nodes)[0]?.name;

    const nodeName = selectedLandingByFindingId[finding.id] ?? defaultNodeName;
    if (!nodeName) return;

    onUpdateProject((prev) =>
      updateChain(prev, chain.id, {
        landing: { kind: 'sub', subscriptionId, nodeName },
      }),
    );
    markResolved(finding.id, `已指定落地节点「${nodeName}」`);
  };

  return (
    <div
      style={{ backgroundColor: 'var(--bg-app)', color: 'var(--text-primary)' }}
      className="flex h-full w-full flex-col overflow-hidden"
    >
      {/* Header */}
      <header
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
        className="flex shrink-0 items-center justify-between border-b px-6 py-4"
      >
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-base font-semibold">导入确认：{project.name}</h1>
            <span
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
              className="rounded-full px-2 py-0.5 text-[11px] font-medium"
            >
              {importResult.source === 'shadowrocket' ? 'Shadowrocket .conf' : 'Mihomo YAML'}
            </span>
          </div>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            已还原 {project.subscriptions.length} 个订阅、{project.policies.length} 条组合线路、
            {project.chains.length} 条中转线路、{project.routes.length} 条分流。{resolvedCount < findings.length && `${findings.length - resolvedCount} 项待确认。`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
            className="rounded-md px-3 py-1.5 text-xs font-medium"
          >
            取消导入
          </button>
          <button
            type="button"
            onClick={handleFinishAll}
            style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            className="inline-flex items-center gap-1.5 rounded-md px-4 py-1.5 text-xs font-semibold"
          >
            导入并开始编辑
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Findings List */}
      <main className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-3xl space-y-3">
          {findings.map((finding) => {
            const resolvedNote = resolvedIds[finding.id];
            const isResolved = Boolean(resolvedNote);
            const errorMsg = errorByFindingId[finding.id];

            if (finding.kind === 'missing-sub-url') {
              const subId = finding.ref?.kind === 'subscription' ? finding.ref.id : undefined;
              const sub = subId ? project.subscriptions.find((s) => s.id === subId) : undefined;
              const alreadyHasSecret = sub ? Boolean(secrets[sub.urlSecretRef]?.trim()) : false;
              const addedSubs = addedSubsByFinding[finding.id] ?? [];
              const unmatchedNames = subId
                ? getPlaceholderReferencedNodeNames(project, subId)
                : [];
              const previewSample = unmatchedNames.slice(0, 6);
              const showForm = !isResolved || Boolean(showAddMoreByFinding[finding.id]);
              const currentKind: SubscriptionKind = kindInputs[finding.id] ?? 'airport';

              return (
                <div
                  key={finding.id}
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: isResolved ? 'var(--success)' : 'var(--border-subtle)',
                  }}
                  className="rounded-xl border p-4 shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <KeyRound
                        className="mt-0.5 h-4 w-4 shrink-0"
                        style={{ color: isResolved ? 'var(--success)' : 'var(--warning)' }}
                      />
                      <div>
                        <div className="text-xs font-semibold">
                          补充订阅链接（可跳过）
                        </div>
                        <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                          配置里缺少部分订阅链接。
                          {unmatchedNames.length > 0
                            ? '可依次添加订阅，软件会按名称匹配节点。'
                            : '可依次添加机场或落地订阅。'}
                          只想编辑规则，可以直接点「导入并开始编辑」。
                        </p>
                      </div>
                    </div>
                    {isResolved && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--success)]">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        已完成
                      </span>
                    )}
                  </div>

                  {/* Added subscriptions summary */}
                  {addedSubs.length > 0 && (
                    <div className="mt-3 space-y-1.5 pl-6">
                      {addedSubs.map((rec) => {
                        const isRetrying = busySubKey === `retry:${rec.id}`;
                        const isDeleting = busySubKey === `delete:${rec.id}`;
                        return (
                          <div
                            key={rec.id}
                            style={{
                              backgroundColor: 'var(--bg-app)',
                              borderColor: rec.fetchWarning
                                ? 'var(--warning)'
                                : 'var(--border-subtle)',
                            }}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              {rec.fetchWarning ? (
                                <AlertTriangle
                                  className="h-3.5 w-3.5 shrink-0"
                                  style={{ color: 'var(--warning)' }}
                                />
                              ) : (
                                <CheckCircle2
                                  className="h-3.5 w-3.5 shrink-0"
                                  style={{ color: 'var(--success)' }}
                                />
                              )}
                              <span className="truncate font-medium">{rec.name}</span>
                              <span
                                style={{
                                  backgroundColor: 'var(--bg-subtle)',
                                  color: 'var(--text-muted)',
                                }}
                                className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                              >
                                {rec.kind === 'landing' ? '落地' : '机场'}
                              </span>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                              <span
                                className="text-[11px]"
                                style={{
                                  color: rec.fetchWarning
                                    ? 'var(--warning)'
                                    : 'var(--text-muted)',
                                }}
                              >
                                {rec.fetchWarning
                                  ? rec.fetchWarning
                                  : rec.matchedCount > 0
                                    ? `已获取 ${rec.totalNodes} 个节点 · 自动匹配 ${rec.matchedCount} 个`
                                    : `已获取 ${rec.totalNodes} 个节点`}
                              </span>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isSubBusy}
                                  onClick={() => void handleRetryAddedSub(finding, rec)}
                                  title="使用已保存链接刷新该订阅"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    borderColor: 'var(--border-subtle)',
                                    color: 'var(--text-primary)',
                                  }}
                                  className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                                >
                                  <RefreshCw
                                    className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`}
                                  />
                                  {isRetrying ? '刷新中' : '刷新'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isSubBusy}
                                  onClick={() => void handleDeleteAddedSub(finding, rec)}
                                  title="删除该订阅并清除已保存的链接"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    borderColor: 'var(--border-subtle)',
                                    color: 'var(--text-muted)',
                                  }}
                                  className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors hover:border-[var(--danger)] hover:text-[var(--danger)] disabled:opacity-50"
                                >
                                  {isDeleting ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Trash2 className="h-3 w-3" />
                                  )}
                                  {isDeleting ? '删除中' : '删除'}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Remaining unmatched node names preview */}
                  {!isResolved && unmatchedNames.length > 0 && (
                    <div
                      style={{
                        backgroundColor: 'var(--bg-app)',
                        borderColor: 'var(--border-subtle)',
                      }}
                      className="mt-3 ml-6 rounded-lg border px-3 py-2 text-[11px]"
                    >
                      <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {addedSubs.length > 0
                          ? `还有 ${unmatchedNames.length} 个节点未匹配，可继续添加订阅。`
                          : `请根据以下 ${unmatchedNames.length} 个节点的名称选择订阅。`}
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {previewSample.map((nodeName) => (
                          <span
                            key={nodeName}
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              borderColor: 'var(--border-subtle)',
                              color: 'var(--text-muted)',
                            }}
                            className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
                          >
                            {nodeName}
                          </span>
                        ))}
                        {unmatchedNames.length > previewSample.length && (
                          <span
                            className="self-center text-[10px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            等共 {unmatchedNames.length} 个节点
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {isResolved && (
                    <div className="mt-2.5 flex items-center justify-between gap-2 pl-6">
                      <span className="text-[11px] text-[var(--success)]">{resolvedNote}</span>
                      {!showForm && (
                        <button
                          type="button"
                          onClick={() =>
                            setShowAddMoreByFinding((prev) => ({ ...prev, [finding.id]: true }))
                          }
                          style={{ color: 'var(--accent)' }}
                          className="inline-flex items-center gap-1 text-[11px] font-medium hover:underline"
                        >
                          <Plus className="h-3 w-3" />
                          继续添加其他订阅
                        </button>
                      )}
                    </div>
                  )}

                  {showForm && (
                    <div className="mt-3 space-y-2 pl-6">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="url"
                          value={urlInputs[finding.id] ?? ''}
                          onChange={(e) =>
                            setUrlInputs((prev) => ({ ...prev, [finding.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleSaveMissingSubUrl(finding);
                          }}
                          placeholder={
                            addedSubs.length > 0
                              ? '粘贴下一个订阅链接'
                              : alreadyHasSecret
                                ? '粘贴新链接以替换已保存的链接'
                                : '粘贴机场或 VPS 的订阅链接'
                          }
                          style={{
                            backgroundColor: 'var(--bg-app)',
                            borderColor: 'var(--border-subtle)',
                          }}
                          className="min-w-[240px] flex-1 rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                        />
                        <input
                          type="text"
                          value={nameInputs[finding.id] ?? ''}
                          onChange={(e) =>
                            setNameInputs((prev) => ({ ...prev, [finding.id]: e.target.value }))
                          }
                          placeholder="订阅名称（可选）"
                          style={{
                            backgroundColor: 'var(--bg-app)',
                            borderColor: 'var(--border-subtle)',
                          }}
                          className="w-36 rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                        />
                        <select
                          value={currentKind}
                          onChange={(e) =>
                            setKindInputs((prev) => ({
                              ...prev,
                              [finding.id]: e.target.value as SubscriptionKind,
                            }))
                          }
                          style={{
                            backgroundColor: 'var(--bg-app)',
                            borderColor: 'var(--border-subtle)',
                          }}
                          className="rounded-md border px-2 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                        >
                          <option value="airport">机场节点</option>
                          <option value="landing">落地节点</option>
                        </select>
                        <button
                          type="button"
                          disabled={isSubBusy}
                          onClick={() => void handleSaveMissingSubUrl(finding)}
                          style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          {fetchingFindingId === finding.id && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          )}
                          {unmatchedNames.length > 0 ? '获取并匹配节点' : '保存并刷新'}
                        </button>
                      </div>
                      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Shadowrocket 使用首页订阅，Mihomo 配置可能包含订阅链接。
                      </p>
                    </div>
                  )}

                  {errorMsg && (
                    <div
                      style={{ color: 'var(--danger)' }}
                      className="mt-2 flex items-center gap-1 pl-6 text-[11px]"
                    >
                      <AlertCircle className="h-3.5 w-3.5" />
                      {errorMsg}
                    </div>
                  )}
                </div>
              );
            }

            if (finding.kind === 'identical-groups') {
              const ids = (finding.details?.policyIds as string[] | undefined) ?? [];
              const names = (finding.details?.names as string[] | undefined) ?? [];
              const mergeName = mergeNameByFindingId[finding.id] ?? '节点选择';
              const handleMerge = () => {
                try {
                  // check first, so a bad name shows here instead of failing inside the update
                  mergeGroups(project, ids, mergeName);
                } catch (err) {
                  if (err instanceof MergeGroupsError) {
                    showToast({ message: err.message, variant: 'warning' });
                    return;
                  }
                  throw err;
                }
                onUpdateProject((prev) => mergeGroups(prev, ids, mergeName));
                markResolved(finding.id, `已合并成一个组「${mergeName.trim()}」，原来走这些组的分流都改走它`);
              };
              return (
                <div
                  key={finding.id}
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: isResolved ? 'var(--success)' : 'var(--border-subtle)',
                  }}
                  className="rounded-xl border p-4 shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <Layers
                        className="mt-0.5 h-4 w-4 shrink-0"
                        style={{ color: isResolved ? 'var(--success)' : 'var(--accent)' }}
                      />
                      <div>
                        <div className="text-xs font-semibold">这些组可以合并（可选）</div>
                        <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                          {displayNotice(finding.message)}。
                          合并后，这些应用会一起切换节点。
                          如果想让 Netflix 走日本、Google 走美国，请选「保持分开」。
                        </p>
                        {!isResolved && names.length > 6 && (
                          <p className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            全部：{names.join('、')}
                          </p>
                        )}
                      </div>
                    </div>
                    {isResolved && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--success)]">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        已处理
                      </span>
                    )}
                  </div>
                  {isResolved ? (
                    <div className="mt-2 pl-6 text-[11px] text-[var(--success)]">{resolvedNote}</div>
                  ) : (
                    <div className="mt-3 flex flex-wrap items-center gap-2 pl-6">
                      <label className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        合并后的组名
                      </label>
                      <input
                        value={mergeName}
                        onChange={(e) =>
                          setMergeNameByFindingId((prev) => ({ ...prev, [finding.id]: e.target.value }))
                        }
                        style={{ backgroundColor: 'var(--bg-app)', borderColor: 'var(--border-subtle)' }}
                        className="w-40 rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        onClick={handleMerge}
                        style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                        className="inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium"
                      >
                        合并成一个组
                      </button>
                      <button
                        type="button"
                        onClick={() => markResolved(finding.id, '保持分开')}
                        style={{ borderColor: 'var(--border-subtle)' }}
                        className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-subtle)]"
                      >
                        保持分开
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            if (finding.kind === 'possible-chain') {
              const policyId =
                (finding.details?.policyId as string | undefined) ??
                (finding.ref?.kind === 'policy' ? finding.ref.id : undefined);
              const candidateOptions = viaOptions.filter((o) => o.key !== `policy:${policyId}`);
              const selectedKey =
                selectedViaByFindingId[finding.id] ?? candidateOptions[0]?.key ?? '';

              return (
                <div
                  key={finding.id}
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: isResolved ? 'var(--success)' : 'var(--border-subtle)',
                  }}
                  className="rounded-xl border p-4 shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <Link2
                        className="mt-0.5 h-4 w-4 shrink-0"
                        style={{ color: isResolved ? 'var(--success)' : 'var(--accent)' }}
                      />
                      <div>
                        <div className="text-xs font-semibold">这条线路需要中转吗？</div>
                        <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                          {displayNotice(finding.message)}
                        </p>
                      </div>
                    </div>
                    {isResolved && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--success)]">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        已处理
                      </span>
                    )}
                  </div>

                  {isResolved ? (
                    <div className="mt-2 pl-6 text-[11px] text-[var(--success)]">
                      {resolvedNote}
                    </div>
                  ) : (
                    <div className="mt-3 flex flex-wrap items-center gap-2 pl-6">
                      <select
                        value={selectedKey}
                        onChange={(e) =>
                          setSelectedViaByFindingId((prev) => ({
                            ...prev,
                            [finding.id]: e.target.value,
                          }))
                        }
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="min-w-[220px] flex-1 rounded-md border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                      >
                        {candidateOptions.length === 0 ? (
                          <option value="">暂无可用的中转节点或线路</option>
                        ) : (
                          candidateOptions.map((o) => (
                            <option key={o.key} value={o.key}>
                              {o.label}
                            </option>
                          ))
                        )}
                      </select>
                      <button
                        type="button"
                        disabled={candidateOptions.length === 0}
                        onClick={() => handleConfirmChain(finding)}
                        style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                        className="inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                        确认为中转线路
                      </button>
                      <button
                        type="button"
                        onClick={() => markResolved(finding.id, '保留为组合线路')}
                        style={{
                          backgroundColor: 'var(--bg-subtle)',
                          color: 'var(--text-primary)',
                        }}
                        className="rounded-md px-3 py-1.5 text-xs font-medium"
                      >
                        无需中转
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            if (finding.kind === 'ambiguous-chain-landing') {
              const chainId = finding.ref?.kind === 'chain' ? finding.ref.id : undefined;
              const chain = chainId ? project.chains.find((c) => c.id === chainId) : undefined;
              const landingSubId =
                chain?.landing.kind === 'sub' ? chain.landing.subscriptionId : undefined;
              const sub = landingSubId
                ? project.subscriptions.find((s) => s.id === landingSubId)
                : undefined;
              const nodes = usableNodes(sub?.cache?.nodes);

              return (
                <div
                  key={finding.id}
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: isResolved ? 'var(--success)' : 'var(--border-subtle)',
                  }}
                  className="rounded-xl border p-4 shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0"
                        style={{ color: isResolved ? 'var(--success)' : 'var(--warning)' }}
                      />
                      <div>
                        <div className="text-xs font-semibold">选择落地节点</div>
                        <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                          {displayNotice(finding.message)}
                        </p>
                      </div>
                    </div>
                  </div>
                  {isResolved ? (
                    <div className="mt-2 pl-6 text-[11px] text-[var(--success)]">
                      {resolvedNote}
                    </div>
                  ) : (
                    <div className="mt-3 flex flex-wrap items-center gap-2 pl-6">
                      {nodes.length > 0 ? (
                        <>
                          <select
                            value={selectedLandingByFindingId[finding.id] ?? nodes[0]?.name ?? ''}
                            onChange={(e) =>
                              setSelectedLandingByFindingId((prev) => ({
                                ...prev,
                                [finding.id]: e.target.value,
                              }))
                            }
                            style={{
                              backgroundColor: 'var(--bg-app)',
                              borderColor: 'var(--border-subtle)',
                            }}
                            className="min-w-[200px] flex-1 rounded-md border px-2.5 py-1.5 text-xs"
                          >
                            {nodes.map((n) => (
                              <option key={n.name} value={n.name}>
                                {n.name} ({n.type})
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => handleResolveAmbiguousLanding(finding)}
                            style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                            className="rounded-md px-3 py-1.5 text-xs font-medium"
                          >
                            确认节点
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => markResolved(finding.id, '刷新订阅后可在线路属性中选择节点')}
                          style={{
                            backgroundColor: 'var(--bg-subtle)',
                            color: 'var(--text-primary)',
                          }}
                          className="rounded-md px-3 py-1.5 text-xs font-medium"
                        >
                          稍后在编辑器指定
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            }

            if (finding.kind === 'raw-rule') {
              const targetLabel =
                finding.details?.target === 'mihomo' ? 'Mihomo' : 'Shadowrocket';
              const rawLine = String(finding.details?.line ?? '');

              return (
                <div
                  key={finding.id}
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                  className="rounded-xl border p-4 shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <Code2
                        className="mt-0.5 h-4 w-4 shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold">暂不支持在界面中编辑的规则</span>
                          <span
                            style={{
                              backgroundColor: 'var(--bg-subtle)',
                              color: 'var(--text-muted)',
                            }}
                            className="rounded px-1.5 py-0.5 text-[10px]"
                          >
                            导出 {targetLabel} 配置时会原样保留
                          </span>
                        </div>
                        {rawLine && (
                          <code
                            style={{
                              backgroundColor: 'var(--bg-app)',
                              borderColor: 'var(--border-subtle)',
                            }}
                            className="mt-1.5 block break-all rounded border px-2 py-1 text-[11px]"
                          >
                            {rawLine}
                          </code>
                        )}
                      </div>
                    </div>
                    {!isResolved && (
                      <button
                        type="button"
                        onClick={() => markResolved(finding.id, '已确认保留')}
                        style={{
                          backgroundColor: 'var(--bg-subtle)',
                          color: 'var(--text-primary)',
                        }}
                        className="shrink-0 rounded px-2.5 py-1 text-[11px] font-medium"
                      >
                        知道了
                      </button>
                    )}
                  </div>
                </div>
              );
            }

            // meta-modified, unsupported-provider, deprecated-relay
            return (
              <div
                key={finding.id}
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="rounded-xl border p-4 shadow-2xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5">
                    <Info
                      className="mt-0.5 h-4 w-4 shrink-0"
                      style={{ color: 'var(--accent)' }}
                    />
                    <div>
                      <div className="text-xs font-semibold">
                        {finding.kind === 'meta-modified'
                          ? '外部修改提示'
                          : finding.kind === 'deprecated-relay'
                            ? '已废弃的 relay 组已转换'
                            : '导入提示'}
                      </div>
                      <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                        {displayNotice(finding.message)}
                      </p>
                    </div>
                  </div>
                  {!isResolved && (
                    <button
                      type="button"
                      onClick={() => markResolved(finding.id, '已查看')}
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        color: 'var(--text-primary)',
                      }}
                      className="shrink-0 rounded px-2.5 py-1 text-[11px] font-medium"
                    >
                      知道了
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </main>
    </div>
  );
};
