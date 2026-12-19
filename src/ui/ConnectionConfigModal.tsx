import { shortcut } from '@/lib/display';
import { displayLineName, builtinLineLabels } from './displayLabels';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  Eye,
  EyeOff,
  GitBranch,
  Info,
  Laptop,
  Layers,
  Repeat2,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  buildFrontFilterForRegions,
  countFilterMatchedNodes,
  getAvailableFrontRegions,
  suggestFrontPolicyName,
  suggestLandingExitName,
} from '@shared/model/landingSetup';
import type { Chain, ExitRef, NodeFilter, PolicyType, Project } from '@shared/model/types';
import {
  findChainsForLandingSub,
  findMatchingFrontPolicies,
  getPolicyChainMembers,
  parseCustomKeywordsInput,
  STRATEGY_MECHANISM_DOCS,
  type MultiChainFallbackOptions,
} from '@shared/model/wireOps';
import { isInfoNodeName } from '@shared/shadowrocket-spec';

export type PendingWireConnection =
  | { kind: 'sub-to-landing'; sourceSubId: string; targetSubId: string }
  | { kind: 'policy-to-landing'; sourcePolicyId: string; targetSubId: string }
  | { kind: 'local-to-landing'; targetSubId: string }
  | { kind: 'sub-to-chain'; sourceSubId: string; targetChainId: string }
  | { kind: 'sub-to-policy'; sourceSubId: string; targetPolicyId: string }
  | { kind: 'landing-to-policy'; sourceSubId: string; targetPolicyId: string }
  | { kind: 'chain-to-policy-fallback'; sourceChainId: string; targetPolicyId: string };

export interface ConnectionConfigResult {
  landingNodeName?: string;
  frontRegions: string[];
  frontStrategy: PolicyType;
  frontPolicyName?: string;
  chainName?: string;
  customKeywords?: string;
  /** Reused existing front Policy ID when the selected filter matches an existing front group (avoids duplicates). */
  reuseFrontPolicyId?: string;
  /** Selected existing landing Chain ID when wiring a landing subscription to a policy (avoids bypassing relay). */
  useChainId?: string;
  /** Optional upstream `via` ExitRef when creating a new Chain during landing-to-policy (defaults to DIRECT). */
  chainVia?: ExitRef;
  /** Multi-chain failover configuration when wiring a second/additional Chain into a policy group. */
  multiChainFallback?: MultiChainFallbackOptions;
}

export interface ConnectionConfigModalProps {
  open: boolean;
  pending: PendingWireConnection | null;
  project: Project;
  onClose: () => void;
  onConfirm: (result: ConnectionConfigResult) => void;
}

const SELECTABLE_STRATEGIES: readonly PolicyType[] = [
  'fallback',
  'url-test',
  'select',
  'load-balance',
];

function serializeVia(ref: ExitRef): string {
  if (ref.kind === 'builtin') return `builtin:${ref.name}`;
  if (ref.kind === 'policy') return `policy:${ref.policyId}`;
  if (ref.kind === 'chain') return `chain:${ref.chainId}`;
  return ref.node.kind === 'sub'
    ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
    : `node:manual:${ref.node.manualNodeId}`;
}

function parseVia(raw: string): ExitRef {
  if (raw.startsWith('policy:')) {
    return { kind: 'policy', policyId: raw.slice('policy:'.length) };
  }
  if (raw.startsWith('chain:')) {
    return { kind: 'chain', chainId: raw.slice('chain:'.length) };
  }
  if (raw === 'builtin:PROXY') return { kind: 'builtin', name: 'PROXY' };
  return { kind: 'builtin', name: 'DIRECT' };
}

function chainLandingLabel(project: Project, chain: Chain): string {
  if (chain.landing.kind === 'sub') return chain.landing.nodeName;
  const manualId = chain.landing.manualNodeId;
  return project.manualNodes.find((m) => m.id === manualId)?.name ?? chain.name;
}

export const ConnectionConfigModal: React.FC<ConnectionConfigModalProps> = ({
  open,
  pending,
  project,
  onClose,
  onConfirm,
}) => {
  // Resolve effective mode: dragging a landing VPS subscription into a policy always triggers
  // the relay-guard "landing-to-policy" mode instead of blindly dumping raw landing nodes.
  const effectiveMode = useMemo(() => {
    if (!pending) return null;
    if (pending.kind === 'sub-to-policy') {
      const sub = project.subscriptions.find((s) => s.id === pending.sourceSubId);
      if (sub?.kind === 'landing') {
        return 'landing-to-policy' as const;
      }
    }
    return pending.kind;
  }, [pending, project.subscriptions]);

  const sourceSubId = useMemo(() => {
    if (!pending) return null;
    if (
      pending.kind === 'sub-to-landing' ||
      pending.kind === 'sub-to-chain' ||
      pending.kind === 'sub-to-policy' ||
      pending.kind === 'landing-to-policy'
    ) {
      return pending.sourceSubId;
    }
    return null;
  }, [pending]);

  const landingSubId = useMemo(() => {
    if (!pending) return null;
    if (
      pending.kind === 'sub-to-landing' ||
      pending.kind === 'policy-to-landing' ||
      pending.kind === 'local-to-landing'
    ) {
      return pending.targetSubId;
    }
    if (effectiveMode === 'landing-to-policy' && sourceSubId) {
      return sourceSubId;
    }
    return null;
  }, [pending, effectiveMode, sourceSubId]);

  const sourceSub = useMemo(
    () => (sourceSubId ? project.subscriptions.find((s) => s.id === sourceSubId) ?? null : null),
    [project.subscriptions, sourceSubId],
  );
  const landingSub = useMemo(
    () => (landingSubId ? project.subscriptions.find((s) => s.id === landingSubId) ?? null : null),
    [project.subscriptions, landingSubId],
  );
  const sourcePolicy = useMemo(
    () =>
      pending?.kind === 'policy-to-landing'
        ? project.policies.find((p) => p.id === pending.sourcePolicyId) ?? null
        : null,
    [pending, project.policies],
  );
  const sourceChain = useMemo(
    () =>
      pending?.kind === 'chain-to-policy-fallback'
        ? project.chains.find((c) => c.id === pending.sourceChainId) ?? null
        : null,
    [pending, project.chains],
  );
  const targetChain = useMemo(
    () =>
      pending?.kind === 'sub-to-chain'
        ? project.chains.find((c) => c.id === pending.targetChainId) ?? null
        : null,
    [pending, project.chains],
  );
  const targetPolicy = useMemo(
    () =>
      pending &&
      (pending.kind === 'sub-to-policy' ||
        pending.kind === 'landing-to-policy' ||
        pending.kind === 'chain-to-policy-fallback')
        ? project.policies.find((p) => p.id === pending.targetPolicyId) ?? null
        : null,
    [pending, project.policies],
  );

  // Existing chains belonging to this landing subscription (for landing-to-policy relay guard)
  const existingLandingChains = useMemo(
    () => (landingSubId ? findChainsForLandingSub(project, landingSubId) : []),
    [project, landingSubId],
  );

  // Existing policies usable as optional `via` when creating a new chain inside landing-to-policy
  const availableViaPolicies = useMemo(
    () =>
      project.policies.filter(
        (p) => !p.autoForRouteId && (!targetPolicy || p.id !== targetPolicy.id),
      ),
    [project.policies, targetPolicy],
  );

  // Landing node candidates from landingSub (with info node filtering)
  const allLandingNodes = useMemo(() => {
    const raw = landingSub?.cache?.nodes ?? [];
    const seen = new Set<string>();
    const out: { name: string; type: string; isInfo: boolean }[] = [];
    for (const n of raw) {
      if (seen.has(n.name)) continue;
      seen.add(n.name);
      out.push({ name: n.name, type: n.type, isInfo: isInfoNodeName(n.name) });
    }
    return out;
  }, [landingSub]);

  const hiddenInfoCount = useMemo(
    () => allLandingNodes.filter((n) => n.isInfo).length,
    [allLandingNodes],
  );

  // Form states
  const [selectedLandingNode, setSelectedLandingNode] = useState('');
  const [manualLandingNode, setManualLandingNode] = useState('');
  const [showHiddenInfo, setShowHiddenInfo] = useState(false);

  const [selectedRegions, setSelectedRegions] = useState<string[]>([]);
  const [customKeywords, setCustomKeywords] = useState('');
  const [frontStrategy, setFrontStrategy] = useState<PolicyType>('fallback');
  const [frontPolicyName, setFrontPolicyName] = useState('机场前置');
  const [frontNameTouched, setFrontNameTouched] = useState(false);
  const [chainName, setChainName] = useState('');
  const [chainNameTouched, setChainNameTouched] = useState(false);

  // Front policy auto-reuse toggle (for sub-to-landing & sub-to-chain)
  const [reuseFrontEnabled, setReuseFrontEnabled] = useState(true);
  const [selectedReuseFrontId, setSelectedReuseFrontId] = useState('');

  // Landing-to-policy guard sub-mode: pick existing chain vs create new chain
  const [landingGuardMode, setLandingGuardMode] = useState<'existing-chain' | 'create-chain'>(
    'existing-chain',
  );
  const [selectedChainId, setSelectedChainId] = useState('');
  const [newChainViaKey, setNewChainViaKey] = useState('builtin:DIRECT');

  // Multi-chain fallback mode state (for chain-to-policy-fallback)
  const [orderedChainIds, setOrderedChainIds] = useState<string[]>([]);
  const [fallbackActionMode, setFallbackActionMode] =
    useState<MultiChainFallbackOptions['mode']>('switch-to-fallback');
  const [fallbackGroupName, setFallbackGroupName] = useState('落地故障转移');

  // Reset form state whenever modal opens or pending target changes
  useEffect(() => {
    if (!open || !pending || !effectiveMode) return;

    const firstRealLanding =
      allLandingNodes.find((n) => !n.isInfo) ?? allLandingNodes[0] ?? null;
    setSelectedLandingNode(firstRealLanding?.name ?? '');
    setManualLandingNode('');
    setShowHiddenInfo(Boolean(firstRealLanding?.isInfo));

    setSelectedRegions([]);
    setCustomKeywords('');
    setFrontStrategy(
      effectiveMode === 'sub-to-policy' && targetPolicy ? targetPolicy.type : 'fallback',
    );
    setFrontPolicyName(sourceSub ? `${sourceSub.name}前置` : '机场前置');
    setFrontNameTouched(false);
    setChainName(
      firstRealLanding
        ? suggestLandingExitName(firstRealLanding.name)
        : landingSub
          ? suggestLandingExitName(landingSub.name)
          : '',
    );
    setChainNameTouched(false);

    setReuseFrontEnabled(true);
    setSelectedReuseFrontId('');

    if (effectiveMode === 'landing-to-policy') {
      if (existingLandingChains.length > 0) {
        setLandingGuardMode('existing-chain');
        // Only one line to pick: pick it. Several: let the user choose rather than guess
        setSelectedChainId(existingLandingChains.length === 1 ? existingLandingChains[0].id : '');
      } else {
        setLandingGuardMode('create-chain');
        setSelectedChainId('');
      }
      const frontPol = availableViaPolicies.find((p) => p.role === 'front');
      setNewChainViaKey(
        frontPol ? serializeVia({ kind: 'policy', policyId: frontPol.id }) : 'builtin:DIRECT',
      );
    }

    if (pending.kind === 'chain-to-policy-fallback') {
      const existingChains = getPolicyChainMembers(project, pending.targetPolicyId);
      const ids = existingChains.map((c) => c.id);
      if (!ids.includes(pending.sourceChainId)) {
        ids.push(pending.sourceChainId);
      }
      setOrderedChainIds(ids);
      setFallbackActionMode('switch-to-fallback');
      const pol = project.policies.find((p) => p.id === pending.targetPolicyId);
      setFallbackGroupName(pol ? `${pol.name}落地主备` : '落地故障转移');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pending]);

  // Escape to close
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const visibleLandingNodes = useMemo(() => {
    if (showHiddenInfo) return allLandingNodes;
    const filtered = allLandingNodes.filter(
      (n) => !n.isInfo || n.name === selectedLandingNode,
    );
    return filtered.length > 0 ? filtered : allLandingNodes;
  }, [allLandingNodes, showHiddenInfo, selectedLandingNode]);

  // Airport region & keyword filter live preview
  const needsAirportFilter =
    effectiveMode === 'sub-to-landing' ||
    effectiveMode === 'sub-to-chain' ||
    effectiveMode === 'sub-to-policy';

  const supportsFrontReuse =
    effectiveMode === 'sub-to-landing' || effectiveMode === 'sub-to-chain';

  const needsLandingNodePicker =
    effectiveMode === 'sub-to-landing' ||
    effectiveMode === 'policy-to-landing' ||
    effectiveMode === 'local-to-landing' ||
    (effectiveMode === 'landing-to-policy' && landingGuardMode === 'create-chain');

  const availableRegions = useMemo(
    () => (needsAirportFilter && sourceSubId ? getAvailableFrontRegions(project, [sourceSubId]) : []),
    [needsAirportFilter, project, sourceSubId],
  );

  const liveFrontFilter = useMemo<NodeFilter | null>(() => {
    if (!needsAirportFilter || !sourceSubId) return null;
    const base = buildFrontFilterForRegions([sourceSubId], selectedRegions, true);
    const extraGroups = parseCustomKeywordsInput(customKeywords);
    return {
      subscriptionIds: [sourceSubId],
      keywordGroups: [...base.keywordGroups, ...extraGroups].slice(0, 3),
      excludeKeywords: [...base.excludeKeywords],
    };
  }, [needsAirportFilter, sourceSubId, selectedRegions, customKeywords]);

  // Live check for existing front policies matching the exact selected filter
  const matchingFrontPolicies = useMemo(
    () =>
      supportsFrontReuse && liveFrontFilter
        ? findMatchingFrontPolicies(project, liveFrontFilter)
        : [],
    [supportsFrontReuse, liveFrontFilter, project],
  );

  // Keep selectedReuseFrontId synced with matchingFrontPolicies
  useEffect(() => {
    if (matchingFrontPolicies.length === 0) {
      setSelectedReuseFrontId('');
      return;
    }
    setSelectedReuseFrontId((prev) =>
      matchingFrontPolicies.some((p) => p.id === prev) ? prev : matchingFrontPolicies[0].id,
    );
  }, [matchingFrontPolicies]);

  const activeReuseFrontPolicy = useMemo(() => {
    if (!supportsFrontReuse || !reuseFrontEnabled || matchingFrontPolicies.length === 0) {
      return null;
    }
    return (
      matchingFrontPolicies.find((p) => p.id === selectedReuseFrontId) ??
      matchingFrontPolicies[0] ??
      null
    );
  }, [supportsFrontReuse, reuseFrontEnabled, matchingFrontPolicies, selectedReuseFrontId]);

  const needsStrategySelector =
    (effectiveMode === 'sub-to-landing' ||
      effectiveMode === 'sub-to-chain' ||
      effectiveMode === 'sub-to-policy') &&
    !activeReuseFrontPolicy;

  const needsFrontPolicyName =
    (effectiveMode === 'sub-to-landing' || effectiveMode === 'sub-to-chain') &&
    !activeReuseFrontPolicy;

  const needsChainName =
    effectiveMode === 'sub-to-landing' ||
    effectiveMode === 'policy-to-landing' ||
    effectiveMode === 'local-to-landing' ||
    (effectiveMode === 'landing-to-policy' && landingGuardMode === 'create-chain');

  const matchedFrontCount = useMemo(
    () => (liveFrontFilter ? countFilterMatchedNodes(project, liveFrontFilter) : 0),
    [project, liveFrontFilter],
  );

  const totalRealAirportCount = useMemo(
    () =>
      needsAirportFilter && sourceSubId
        ? countFilterMatchedNodes(project, buildFrontFilterForRegions([sourceSubId], [], true))
        : 0,
    [needsAirportFilter, project, sourceSubId],
  );

  const effectiveLandingNodeName =
    allLandingNodes.length > 0 ? selectedLandingNode.trim() : manualLandingNode.trim();

  const resolvedOrderedChains = useMemo(() => {
    const byId = new Map(project.chains.map((c) => [c.id, c]));
    return orderedChainIds
      .map((id) => byId.get(id))
      .filter((c): c is Chain => Boolean(c));
  }, [project.chains, orderedChainIds]);

  const handleToggleRegion = (code: string) => {
    setSelectedRegions((prev) => {
      const next = prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code];
      if (!frontNameTouched) {
        setFrontPolicyName(
          next.length > 0
            ? suggestFrontPolicyName(next)
            : sourceSub
              ? `${sourceSub.name}前置`
              : '机场前置',
        );
      }
      return next;
    });
  };

  const handleClearRegions = () => {
    setSelectedRegions([]);
    if (!frontNameTouched) {
      setFrontPolicyName(sourceSub ? `${sourceSub.name}前置` : '机场前置');
    }
  };

  const handlePickLandingNode = (name: string) => {
    setSelectedLandingNode(name);
    if (!chainNameTouched) {
      setChainName(suggestLandingExitName(name));
    }
  };

  const handleMoveChain = (idx: number, delta: -1 | 1) => {
    setOrderedChainIds((prev) => {
      const targetIdx = idx + delta;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(targetIdx, 0, item);
      return next;
    });
  };

  // Header metadata
  const headerInfo = useMemo(() => {
    if (!effectiveMode) {
      return { sourceLabel: '', targetLabel: '', badge: '', subtitle: '' };
    }
    switch (effectiveMode) {
      case 'sub-to-landing':
        return {
          sourceLabel: sourceSub?.name ?? '机场订阅',
          targetLabel: landingSub?.name ?? '落地 VPS',
          badge: '经机场中转',
          subtitle: '先选落地节点，再选中转节点。',
        };
      case 'policy-to-landing':
        return {
          sourceLabel: sourcePolicy?.name ?? '前置线路',
          targetLabel: landingSub?.name ?? '落地 VPS',
          badge: '使用已有前置组',
          subtitle: '先连接前置线路，再通过 VPS 上网。',
        };
      case 'local-to-landing':
        return {
          sourceLabel: '本机流量入口',
          targetLabel: landingSub?.name ?? '落地 VPS',
          badge: '直连落地',
          subtitle: '本机直接连接 VPS，不经过机场中转。',
        };
      case 'sub-to-chain':
        return {
          sourceLabel: sourceSub?.name ?? '机场订阅',
          targetLabel: targetChain?.name ?? '落地线路',
          badge: '配置前置中转',
          subtitle: '可复用筛选条件相同的前置线路。',
        };
      case 'sub-to-policy':
        return {
          sourceLabel: sourceSub?.name ?? '机场订阅',
          targetLabel: targetPolicy?.name ?? '组合线路',
          badge: '筛选并添加节点',
          subtitle: '按地区或关键词筛选节点。',
        };
      case 'landing-to-policy':
        return {
          sourceLabel: sourceSub?.name ?? '落地 VPS',
          targetLabel: targetPolicy?.name ?? '组合线路',
          badge: '选一条线路',
          subtitle: `所选线路将排在「${targetPolicy?.name ?? '组合线路'}」首位。`,
        };
      case 'chain-to-policy-fallback':
        return {
          sourceLabel: sourceChain?.name ?? '落地线路',
          targetLabel: targetPolicy?.name ?? '组合线路',
          badge: '主备线路',
          subtitle: `为「${targetPolicy?.name ?? '组合线路'}」排列主备顺序。`,
        };
    }
  }, [effectiveMode, sourceSub, landingSub, sourcePolicy, sourceChain, targetChain, targetPolicy]);

  // Validation
  const validationError = useMemo(() => {
    if (!effectiveMode) return '无效的连线请求';
    if (effectiveMode === 'chain-to-policy-fallback') {
      if (resolvedOrderedChains.length === 0) return '没有可用的落地线路';
      return null;
    }
    if (effectiveMode === 'landing-to-policy' && landingGuardMode === 'existing-chain') {
      if (!selectedChainId) return '先在上面选一条线路';
      return null;
    }
    if (needsLandingNodePicker && !effectiveLandingNodeName) {
      return allLandingNodes.length > 0
        ? '请选择一个落地节点'
        : '暂无节点列表。请刷新落地订阅，或手动输入准确的节点名。';
    }
    if (
      needsAirportFilter &&
      !activeReuseFrontPolicy &&
      matchedFrontCount === 0 &&
      totalRealAirportCount > 0
    ) {
      return '没有符合条件的节点，请更换地区、调整关键词或选「全部节点」。';
    }
    return null;
  }, [
    effectiveMode,
    resolvedOrderedChains.length,
    landingGuardMode,
    selectedChainId,
    needsLandingNodePicker,
    effectiveLandingNodeName,
    allLandingNodes.length,
    needsAirportFilter,
    activeReuseFrontPolicy,
    matchedFrontCount,
    totalRealAirportCount,
  ]);

  const handleSubmit = () => {
    if (validationError || !effectiveMode) return;

    if (effectiveMode === 'chain-to-policy-fallback') {
      onConfirm({
        frontRegions: [],
        frontStrategy: 'fallback',
        multiChainFallback: {
          mode: fallbackActionMode,
          orderedChainIds: resolvedOrderedChains.map((c) => c.id),
          ...(fallbackActionMode === 'create-fallback-group'
            ? { fallbackGroupName: fallbackGroupName.trim() || '落地故障转移' }
            : {}),
        },
      });
      onClose();
      return;
    }

    if (effectiveMode === 'landing-to-policy') {
      if (landingGuardMode === 'existing-chain') {
        onConfirm({
          frontRegions: [],
          frontStrategy: 'fallback',
          useChainId: selectedChainId,
        });
        onClose();
        return;
      }
      onConfirm({
        landingNodeName: effectiveLandingNodeName,
        frontRegions: [],
        frontStrategy: 'fallback',
        chainName: chainName.trim() || suggestLandingExitName(effectiveLandingNodeName),
        chainVia: parseVia(newChainViaKey),
      });
      onClose();
      return;
    }

    const trimmedKw = customKeywords.trim();
    onConfirm({
      ...(needsLandingNodePicker ? { landingNodeName: effectiveLandingNodeName } : {}),
      frontRegions: needsAirportFilter ? [...selectedRegions] : [],
      frontStrategy: activeReuseFrontPolicy ? activeReuseFrontPolicy.type : frontStrategy,
      ...(activeReuseFrontPolicy ? { reuseFrontPolicyId: activeReuseFrontPolicy.id } : {}),
      ...(needsFrontPolicyName
        ? { frontPolicyName: frontPolicyName.trim() || suggestFrontPolicyName(selectedRegions) }
        : {}),
      ...(needsChainName
        ? { chainName: chainName.trim() || suggestLandingExitName(effectiveLandingNodeName) }
        : {}),
      ...(needsAirportFilter && trimmedKw ? { customKeywords: trimmedKw } : {}),
    });
    onClose();
  };

  if (!open || !pending || !effectiveMode) return null;

  const confirmButtonLabel = (() => {
    switch (effectiveMode) {
      case 'local-to-landing':
        return '新建直连线路';
      case 'sub-to-landing':
        return activeReuseFrontPolicy ? '使用已有前置' : '建立中转线路';
      case 'policy-to-landing':
        return '建立落地线路';
      case 'sub-to-chain':
        return activeReuseFrontPolicy ? '使用已有前置' : '新建并使用前置';
      case 'sub-to-policy':
        return '加入组合线路';
      case 'landing-to-policy':
        return landingGuardMode === 'existing-chain'
          ? `加进「${targetPolicy?.name ?? '组合线路'}」`
          : '新建并加入组合线路';
      case 'chain-to-policy-fallback':
        if (fallbackActionMode === 'switch-to-fallback') {
          return targetPolicy?.type === 'fallback'
            ? '更新主备顺序'
            : '设为故障转移';
        }
        if (fallbackActionMode === 'create-fallback-group') {
          return '创建并加入主备线路';
        }
        return '加入候选列表';
    }
  })();

  const selectedExistingChain = existingLandingChains.find((c) => c.id === selectedChainId) ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="配置连线"
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <div
              className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                effectiveMode === 'landing-to-policy'
                  ? 'bg-[var(--warning)]/15 text-[var(--warning)]'
                  : 'bg-[var(--accent-soft)] text-[var(--accent)]'
              }`}
            >
              {effectiveMode === 'local-to-landing' ? (
                <Laptop className="h-4 w-4" />
              ) : effectiveMode === 'landing-to-policy' ? (
                <ShieldAlert className="h-4 w-4" />
              ) : effectiveMode === 'chain-to-policy-fallback' ? (
                <Repeat2 className="h-4 w-4" />
              ) : (
                <GitBranch className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <span className="truncate">{headerInfo.sourceLabel}</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span className="truncate">{headerInfo.targetLabel}</span>
                {headerInfo.badge && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      effectiveMode === 'landing-to-policy'
                        ? 'bg-[var(--warning)]/15 text-[var(--warning)]'
                        : 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    }`}
                  >
                    {headerInfo.badge}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">{headerInfo.subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Multi-chain fallback mode (chain-to-policy-fallback) */}
          {effectiveMode === 'chain-to-policy-fallback' && (
            <>
              <div className="flex items-start gap-2 rounded-lg border border-[var(--accent)]/25 bg-[var(--accent-soft)] px-3 py-2.5 text-[11px] leading-relaxed text-[var(--text-primary)]">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <div>
                  启用<strong>故障转移</strong>后，首项主用，失败时按顺序切换。
                </div>
              </div>

              {/* Reorderable Primary / Backup chain list */}
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <GitBranch className="h-3.5 w-3.5 text-[var(--accent)]" />
                    调整主用 / 备用顺序（上方优先）
                  </div>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    共 {resolvedOrderedChains.length} 条落地线路
                  </span>
                </div>

                <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                  {resolvedOrderedChains.map((ch, idx) => {
                    const isPrimary = idx === 0;
                    const isIncoming =
                      pending.kind === 'chain-to-policy-fallback' &&
                      ch.id === pending.sourceChainId;
                    const viaLabel = displayLineName(project, ch.via) ?? builtinLineLabels.DIRECT;
                    return (
                      <div
                        key={ch.id}
                        className={`flex items-center justify-between gap-2.5 px-3 py-2 ${
                          isPrimary ? 'bg-[var(--accent-soft)]/70' : ''
                        }`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              isPrimary
                                ? 'bg-[var(--accent)] text-white'
                                : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
                            }`}
                          >
                            {isPrimary ? '主用' : `备用 ${idx}`}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                              <span className="truncate">{ch.name}</span>
                              {isIncoming && (
                                <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                                  新接入
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
                              落地：{chainLandingLabel(project, ch)} · 前置：
                              {viaLabel}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => handleMoveChain(idx, -1)}
                            aria-label={`上移 ${ch.name}`}
                            title="上移（提高优先级）"
                            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-35"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === resolvedOrderedChains.length - 1}
                            onClick={() => handleMoveChain(idx, 1)}
                            aria-label={`下移 ${ch.name}`}
                            title="下移（降低优先级）"
                            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-35"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* 3 Radio Choices */}
              <section className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                  选择方式
                </div>

                <div className="space-y-2">
                  {/* Option 1: switch-to-fallback */}
                  <button
                    type="button"
                    onClick={() => setFallbackActionMode('switch-to-fallback')}
                    className={`flex w-full items-start justify-between gap-2 rounded-lg border p-2.5 text-left transition-colors ${
                      fallbackActionMode === 'switch-to-fallback'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <span>
                          {targetPolicy?.type === 'fallback'
                            ? `更新「${targetPolicy.name}」的主备顺序`
                            : `将「${targetPolicy?.name ?? '目标组'}」改为按上方顺序自动切换`}
                        </span>
                        <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-medium text-white">
                          推荐
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        首项主用，保留其余成员。
                      </p>
                    </div>
                    {fallbackActionMode === 'switch-to-fallback' && (
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                    )}
                  </button>

                  {/* Option 2: create-fallback-group */}
                  <div
                    className={`rounded-lg border transition-colors ${
                      fallbackActionMode === 'create-fallback-group'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setFallbackActionMode('create-fallback-group')}
                      className="flex w-full items-start justify-between gap-2 p-2.5 text-left"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          新建主备线路并加入「{targetPolicy?.name ?? '目标组'}」
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          仅所选线路自动切换，不影响其他成员。
                        </p>
                      </div>
                      {fallbackActionMode === 'create-fallback-group' && (
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                      )}
                    </button>
                    {fallbackActionMode === 'create-fallback-group' && (
                      <div className="border-t border-[var(--border-subtle)]/70 px-2.5 py-2">
                        <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                          主备线路名称
                        </label>
                        <input
                          type="text"
                          value={fallbackGroupName}
                          onChange={(e) => setFallbackGroupName(e.target.value)}
                          placeholder="落地故障转移"
                          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                    )}
                  </div>

                  {/* Option 3: append */}
                  <button
                    type="button"
                    onClick={() => setFallbackActionMode('append')}
                    className={`flex w-full items-start justify-between gap-2 rounded-lg border p-2.5 text-left transition-colors ${
                      fallbackActionMode === 'append'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        只添加线路，保留原选择方式
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        保持「{targetPolicy?.name ?? '目标组'}」当前的{' '}
                        {targetPolicy
                          ? STRATEGY_MECHANISM_DOCS[targetPolicy.type].label
                          : '原策略'}
                        ，仅按上方顺序更新候选线路。
                      </p>
                    </div>
                    {fallbackActionMode === 'append' && (
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                    )}
                  </button>
                </div>
              </section>
            </>
          )}

          {/* Direct local-to-landing callout */}
          {effectiveMode === 'local-to-landing' && (
            <div className="flex items-start gap-2 rounded-lg border border-[var(--accent)]/25 bg-[var(--accent-soft)] px-3 py-2.5 text-[11px] leading-relaxed text-[var(--text-primary)]">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <div>
                本机会<strong>直接连接 VPS</strong>（
                <code className="rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[10px]">
                  直连（DIRECT）
                </code>
                ）。如需通过机场中转，请按以下顺序连线。
                本机 → 机场订阅 → 落地 VPS。
              </div>
            </div>
          )}

          {/* Relay-bypass guard for landing-to-policy */}
          {effectiveMode === 'landing-to-policy' && (
            <div className="space-y-3">
              <p className="text-[12px] leading-relaxed text-[var(--text-muted)]">
                {existingLandingChains.length > 0
                  ? `请选择「${sourceSub?.name}」中的线路。`
                  : `「${sourceSub?.name}」还没有建好的线路。选一个节点建一条，建好会自动加进「${targetPolicy?.name}」。`}
              </p>

              {existingLandingChains.length > 0 && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setLandingGuardMode('existing-chain')}
                    className={`rounded-lg border p-2.5 text-left transition-colors ${
                      landingGuardMode === 'existing-chain'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                      <span>用已经建好的线路</span>
                      {landingGuardMode === 'existing-chain' && (
                        <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                      前置和落地都不变，直接加进「{targetPolicy?.name}」。
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setLandingGuardMode('create-chain')}
                    className={`rounded-lg border p-2.5 text-left transition-colors ${
                      landingGuardMode === 'create-chain'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                      <span>新建一条线路</span>
                      {landingGuardMode === 'create-chain' && (
                        <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                      新线路将自动加入。
                    </p>
                  </button>
                </div>
              )}

              {landingGuardMode === 'existing-chain' && existingLandingChains.length > 0 && (
                <section className="space-y-2">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    加进「{targetPolicy?.name}」的是哪条？
                  </div>
                  <div className="space-y-1.5">
                    {existingLandingChains.map((ch) => {
                      const active = ch.id === selectedChainId;
                      const viaLabel = displayLineName(project, ch.via) ?? builtinLineLabels.DIRECT;
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => setSelectedChainId(ch.id)}
                          className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${
                            active
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                              <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                              <span className="truncate">{ch.name}</span>
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                              落地：{chainLandingLabel(project, ch)} · 前置：
                              {viaLabel}
                            </div>
                          </div>
                          {active && <Check className="h-4 w-4 shrink-0 text-[var(--accent)]" />}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}

          {/* Landing Node Picker */}
          {needsLandingNodePicker && (
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Server className="h-3.5 w-3.5 text-[var(--accent)]" />
                  选择落地节点
                </div>
                {hiddenInfoCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowHiddenInfo((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    {showHiddenInfo ? (
                      <>
                        <EyeOff className="h-3 w-3" />
                        隐藏 {hiddenInfoCount} 条流量/到期信息行
                      </>
                    ) : (
                      <>
                        <Eye className="h-3 w-3" />
                        已过滤 {hiddenInfoCount} 条信息行
                      </>
                    )}
                  </button>
                )}
              </div>

              {visibleLandingNodes.length > 0 ? (
                <div className="grid max-h-44 grid-cols-1 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-2">
                  {visibleLandingNodes.map((n) => {
                    const active = n.name === selectedLandingNode;
                    return (
                      <button
                        key={n.name}
                        type="button"
                        onClick={() => handlePickLandingNode(n.name)}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            {n.name}
                          </div>
                          <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
                            {landingSub?.name} · {n.type}
                          </div>
                        </div>
                        {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-1.5 rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    请刷新「{landingSub?.name ?? '落地订阅'}」或输入完整节点名。
                  </div>
                  <input
                    type="text"
                    value={manualLandingNode}
                    onChange={(e) => {
                      const val = e.target.value;
                      setManualLandingNode(val);
                      if (!chainNameTouched && val.trim()) {
                        setChainName(suggestLandingExitName(val.trim()));
                      }
                    }}
                    placeholder="输入落地节点名，如 US-Residential-01"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              )}

              {/* Optional via picker when creating a new chain inside landing-to-policy */}
              {effectiveMode === 'landing-to-policy' && landingGuardMode === 'create-chain' && (
                <div className="pt-1">
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                    如何连接 VPS？
                  </label>
                  <select
                    value={newChainViaKey}
                    onChange={(e) => setNewChainViaKey(e.target.value)}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  >
                    <option value="builtin:DIRECT">直连（DIRECT）</option>
                    {availableViaPolicies.length > 0 && (
                      <optgroup label="使用已有线路中转">
                        {availableViaPolicies.map((pol) => (
                          <option
                            key={pol.id}
                            value={serializeVia({ kind: 'policy', policyId: pol.id })}
                          >
                            {pol.name}（{POLICY_TYPE_LABEL[pol.type]}）
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              )}
            </section>
          )}

          {/* Airport Node Region & Keyword Filter */}
          {needsAirportFilter && (
            <section className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent)]" />
                  节点分组筛选
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    matchedFrontCount === 0 && totalRealAirportCount > 0
                      ? 'bg-[var(--danger)]/15 text-[var(--danger)]'
                      : 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  }`}
                >
                  {totalRealAirportCount > 0
                    ? `匹配 ${matchedFrontCount} / ${totalRealAirportCount} 个节点`
                    : '暂无节点列表，保存后会按条件筛选'}
                </span>
              </div>

              {/* Region quick pills */}
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={handleClearRegions}
                  className={`rounded-md border px-2.5 py-1 text-[11px] transition-colors ${
                    selectedRegions.length === 0
                      ? 'border-[var(--accent)] bg-[var(--accent)] font-medium text-white'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent)]'
                  }`}
                >
                  全部节点{totalRealAirportCount > 0 ? ` (${totalRealAirportCount})` : ''}
                </button>
                {availableRegions.map((reg) => {
                  const active = selectedRegions.includes(reg.code);
                  return (
                    <button
                      key={reg.code}
                      type="button"
                      onClick={() => handleToggleRegion(reg.code)}
                      className={`rounded-md border px-2.5 py-1 text-[11px] transition-colors ${
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent)] font-medium text-white'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent)]'
                      }`}
                    >
                      {reg.label} ({reg.count})
                    </button>
                  );
                })}
              </div>

              {/* Optional custom keyword filter */}
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  附加关键词筛选（可选，逗号或空格分隔，例如{' '}
                  <code className="font-mono">IEPL, IPLC, 专线</code>）
                </label>
                <input
                  type="text"
                  value={customKeywords}
                  onChange={(e) => setCustomKeywords(e.target.value)}
                  placeholder="包含任一关键词即可，留空只按地区筛选"
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              {/* Auto-reuse existing matching front policy banner */}
              {supportsFrontReuse && matchingFrontPolicies.length > 0 && (
                <div className="rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] p-2.5">
                  <label className="flex cursor-pointer items-start gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={reuseFrontEnabled}
                      onChange={(e) => setReuseFrontEnabled(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                        <span>
                          使用已有前置组「
                          {(
                            matchingFrontPolicies.find((p) => p.id === selectedReuseFrontId) ??
                            matchingFrontPolicies[0]
                          ).name}
                          」
                        </span>
                        <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-medium text-white">
                          推荐 · 防重复
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        已有前置组使用相同的筛选条件（
                        {
                          STRATEGY_MECHANISM_DOCS[
                            (
                              matchingFrontPolicies.find((p) => p.id === selectedReuseFrontId) ??
                              matchingFrontPolicies[0]
                            ).type
                          ].label
                        }
                        ）。取消勾选会新建一个独立的前置组。
                      </p>
                    </div>
                  </label>
                  {reuseFrontEnabled && matchingFrontPolicies.length > 1 && (
                    <div className="mt-2 pl-5">
                      <select
                        aria-label="选择已有前置组"
                        value={selectedReuseFrontId}
                        onChange={(e) => setSelectedReuseFrontId(e.target.value)}
                        className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      >
                        {matchingFrontPolicies.map((pol) => (
                          <option key={pol.id} value={pol.id}>
                            {pol.name}（{STRATEGY_MECHANISM_DOCS[pol.type].label}）
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Strategy Mechanism Selector */}
          {needsStrategySelector && (
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                  如何选择节点？
                </div>
                {effectiveMode === 'sub-to-policy' && targetPolicy && (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    目标线路「{targetPolicy.name}」当前：
                    {STRATEGY_MECHANISM_DOCS[targetPolicy.type].label}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {SELECTABLE_STRATEGIES.map((st) => {
                  const doc = STRATEGY_MECHANISM_DOCS[st];
                  const active = frontStrategy === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setFrontStrategy(st)}
                      className={`flex flex-col justify-between rounded-lg border p-2.5 text-left transition-colors ${
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {doc.label}
                            </span>
                            {doc.recommendedForFront && (
                              <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-medium text-white">
                                推荐
                              </span>
                            )}
                            {st === 'load-balance' && (
                              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                仅 Mihomo
                              </span>
                            )}
                          </div>
                          {active && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                          )}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                          {doc.short}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Editable Names */}
          {(needsFrontPolicyName || needsChainName) && (
            <section className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {needsFrontPolicyName && (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                    前置线路名称
                  </label>
                  <input
                    type="text"
                    value={frontPolicyName}
                    onChange={(e) => {
                      setFrontPolicyName(e.target.value);
                      setFrontNameTouched(true);
                    }}
                    placeholder="如 香港前置"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              )}
              {needsChainName && (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                    落地线路名称
                  </label>
                  <input
                    type="text"
                    value={chainName}
                    onChange={(e) => {
                      setChainName(e.target.value);
                      setChainNameTouched(true);
                    }}
                    placeholder="如 美国住宅线路"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              )}
            </section>
          )}

          {/* Live Topology Path Preview */}
          <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-primary)]">
              {effectiveMode === 'sub-to-landing' && (
                <>
                  <span className="font-medium">{sourceSub?.name}</span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-medium text-[var(--accent)]">
                    {activeReuseFrontPolicy
                      ? `使用「${activeReuseFrontPolicy.name}」· ${POLICY_TYPE_LABEL[activeReuseFrontPolicy.type]}`
                      : `${frontPolicyName.trim() || suggestFrontPolicyName(selectedRegions)} · ${frontStrategy}`}
                  </span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-medium">
                    落地「{effectiveLandingNodeName || '未选节点'}」
                  </span>
                  <span className="text-[var(--text-muted)]">
                    → 生成线路「
                    {chainName.trim() ||
                      suggestLandingExitName(effectiveLandingNodeName || 'VPS 落地')}
                    」
                  </span>
                </>
              )}
              {effectiveMode === 'policy-to-landing' && (
                <>
                  <span className="font-medium text-[var(--accent)]">{sourcePolicy?.name}</span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-medium">
                    落地「{effectiveLandingNodeName || '未选节点'}」
                  </span>
                  <span className="text-[var(--text-muted)]">
                    → 生成线路「
                    {chainName.trim() ||
                      suggestLandingExitName(effectiveLandingNodeName || 'VPS 落地')}
                    」
                  </span>
                </>
              )}
              {effectiveMode === 'local-to-landing' && (
                <>
                  <span className="font-medium">本机</span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    直连（DIRECT）
                  </span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-medium text-[var(--accent)]">
                    {chainName.trim() ||
                      suggestLandingExitName(effectiveLandingNodeName || 'VPS 落地')}
                  </span>
                  <span className="text-[var(--text-muted)]">
                    （落地：{effectiveLandingNodeName || '未选节点'}）
                  </span>
                </>
              )}
              {effectiveMode === 'sub-to-chain' && (
                <>
                  <span className="font-medium">{sourceSub?.name}</span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-medium text-[var(--accent)]">
                    {activeReuseFrontPolicy
                      ? `使用「${activeReuseFrontPolicy.name}」· ${POLICY_TYPE_LABEL[activeReuseFrontPolicy.type]}`
                      : `${frontPolicyName.trim() || suggestFrontPolicyName(selectedRegions)} · ${frontStrategy}`}
                  </span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-medium">线路「{targetChain?.name}」</span>
                </>
              )}
              {effectiveMode === 'sub-to-policy' && (
                <>
                  <span className="font-medium">{sourceSub?.name}</span>
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-medium text-[var(--accent)]">
                    组合线路「{targetPolicy?.name}」（{STRATEGY_MECHANISM_DOCS[frontStrategy].label}）
                  </span>
                </>
              )}
              {effectiveMode === 'landing-to-policy' &&
                (landingGuardMode === 'existing-chain' ? (
                  <>
                    <span className="font-medium text-[var(--accent)]">
                      线路「{selectedExistingChain?.name ?? '未选择'}」
                    </span>
                    <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                    <span className="font-medium">组合线路「{targetPolicy?.name}」</span>
                  </>
                ) : (
                  <>
                    <span className="font-medium">
                      {displayLineName(project, parseVia(newChainViaKey)) ?? builtinLineLabels.DIRECT}
                    </span>
                    <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                    <span className="font-medium text-[var(--accent)]">
                      新线路「
                      {chainName.trim() ||
                        suggestLandingExitName(effectiveLandingNodeName || 'VPS 落地')}
                      」
                    </span>
                    <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                    <span className="font-medium">组合线路「{targetPolicy?.name}」</span>
                  </>
                ))}
              {effectiveMode === 'chain-to-policy-fallback' && (
                <>
                  {resolvedOrderedChains.map((ch, idx) => (
                    <React.Fragment key={ch.id}>
                      {idx > 0 && <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />}
                      <span
                        className={
                          idx === 0
                            ? 'rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-semibold text-[var(--accent)]'
                            : 'font-medium text-[var(--text-primary)]'
                        }
                      >
                        {idx === 0 ? `主用「${ch.name}」` : `备用${idx}「${ch.name}」`}
                      </span>
                    </React.Fragment>
                  ))}
                  <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                  {fallbackActionMode === 'create-fallback-group' ? (
                    <>
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-medium text-[var(--accent)]">
                        {fallbackGroupName.trim() || '落地故障转移'} · fallback
                      </span>
                      <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                    </>
                  ) : null}
                  <span className="font-medium">
                    组合线路「{targetPolicy?.name}」
                    {fallbackActionMode === 'switch-to-fallback' ? '（fallback）' : ''}
                  </span>
                </>
              )}
            </div>
            {(effectiveMode === 'sub-to-landing' ||
              effectiveMode === 'policy-to-landing' ||
              effectiveMode === 'local-to-landing') && (
              <div className="text-[10px] text-[var(--text-muted)]">
                请从新线路连线，直接连接落地订阅会绕过中转。
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] px-5 py-3">
          <div className="min-w-0 flex-1 text-[11px]">
            {validationError ? (
              <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                {validationError}
              </span>
            ) : (
              <span className="text-[var(--text-muted)]">{shortcut('Z')} 撤销连线</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={Boolean(validationError)}
              onClick={handleSubmit}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
            >
              <Check className="h-3.5 w-3.5" />
              {confirmButtonLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
