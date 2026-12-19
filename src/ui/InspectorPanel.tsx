import { exitNameWarning } from '@shared/model/exitNames';
import { formatAppDate, undoChangedMessage } from '@/lib/display';
import { builtinLineLabels, displayLineName } from './displayLabels';
import { wouldChainCreateCycle } from '@shared/model/wireOps';
import { countFilterMatchedNodes } from '@shared/model/landingSetup';
import { hasProtocol, lastSuccessAt, usableNodeCount, usableNodes } from '@shared/subscription/cache';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  List,
  Eye,
  EyeOff,
  GitBranch,
  Globe,
  KeyRound,
  Link2,
  Plus,
  Route as RouteIcon,
  Search,
  Server,
  Shield,
  Split,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { ExitNameInput, ExitRoutesBinder, ProxyTakeoverToggle } from './ExitControls';
import { NoteField } from './Notes';
import { PolicyInspector } from './policy/PolicyInspector';
import { POLICY_TYPE_OPTIONS } from './policy/PolicyModeSection';
import { resolveNodeRefName } from '@shared/compile/names';
import { GITHUB_RULESET_CATALOG } from '@shared/github-catalog';
import {
  findPlaceholderMergeCandidates,
  isBareAppSubscription,
  mergePlaceholderIntoSubscription,
} from '@shared/import/reconcile';
import { deriveRuleSetShortName, generateUuid } from '@shared/model/defaults';
import {
  addPolicy,
  deleteRoute,
  deleteSubscription,
  detachRouteException,
  setRouteExits,
  updateChain,
  updateRoute,
  updateSubscription,
  upsertRuleSetEntry,
} from '@shared/model/ops';
import { parseRuleBatch, ruleFromValue, ruleSetFromUrl, ruleValueKey } from '@shared/model/ruleInput';
import { DEFAULT_INFO_EXCLUDE_KEYWORDS } from '@shared/shadowrocket-spec';
import type {
  BuiltinExitName,
  Chain,
  ExitRef,
  NodeFilter,
  NodeRef,
  PolicyType,
  Project,
  Route,
  RouteMatch,
  RuleSetEntry,
  RuleType,
  Subscription,
  SubscriptionKind,
} from '@shared/model/types';
import { RetryCredentials, StorageDetails } from './CredentialStorage';
import { showToast, showUndoToast, useCredentialStorage } from '@/lib/projectStore';
import { redactUrl } from '@/lib/tauri';
import { FilterSummary } from './FilterSummary';
import { ExitMultiDropdown, resolveRouteExits } from './RoutesView';
import type { RuleSetBrowserTarget, SelectedObject } from './types';

export interface InspectorPanelProps {
  project: Project;
  secrets: Record<string, string>;
  selected: SelectedObject;
  onSelect: (sel: SelectedObject) => void;
  onSetSecret: (key: string, value: string) => Promise<void>;
  onRefreshSubscription?: (subId: string, urlOverride?: string) => Promise<void>;
  onRefreshRuleSet?: (ruleSetId: string, force?: boolean) => Promise<void>;
  onCreateChainFromNode?: (subId: string, nodeName: string) => void;
  onOpenLandingSetup?: (initial?: NodeRef | null) => void;
  onAddRoute?: (exit?: ExitRef | null) => void;
  onSplitRoute?: (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => void;
  proxyTakeoverExit?: ExitRef | null;
  onSetProxyTakeover?: (exit: ExitRef | null) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  draftMain?: Project;
  onRequestDeleteChain: () => void;
  onUndo?: () => void;
  onOpenRuleSetBrowser?: (target: RuleSetBrowserTarget) => void;
}

const BUILTIN_DISPLAY: Record<BuiltinExitName, { label: string; desc: string }> = {
  PROXY: {
    label: builtinLineLabels.PROXY,
    desc: '跟随客户端选中的节点。',
  },
  DIRECT: {
    label: builtinLineLabels.DIRECT,
    desc: '使用本地网络连接。',
  },
  REJECT: {
    label: builtinLineLabels.REJECT,
    desc: '阻止连接。',
  },
};

const BuiltinExitInspector: React.FC<{
  project: Project;
  name: BuiltinExitName;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onOpenRuleSetBrowser?: (target: RuleSetBrowserTarget) => void;
  onAddRoute?: (exit?: ExitRef | null) => void;
  onSplitRoute?: (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => void;
}> = ({ project, name, onSelect, onChangeProject, onOpenRuleSetBrowser, onAddRoute, onSplitRoute }) => {
  const info = BUILTIN_DISPLAY[name];
  const exitRef: ExitRef = { kind: 'builtin', name };
  const Icon = name === 'DIRECT' ? Globe : name === 'REJECT' ? Shield : Server;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--text-muted)]">
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <span className="text-[11px] font-medium text-[var(--text-muted)]">内置线路</span>
          <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">{info.label}</h3>
        </div>
      </div>
      <p className="text-xs leading-relaxed text-[var(--text-muted)]">{info.desc}</p>
      <ExitRoutesBinder
        project={project}
        exitRef={exitRef}
        exitLabel={info.label}
        defaultOpenPicker
        onSelect={onSelect}
        onChangeProject={onChangeProject}
        onOpenRuleSetBrowser={onOpenRuleSetBrowser}
        onAddRoute={onAddRoute}
        onSplitRoute={onSplitRoute}
      />
    </div>
  );
};

function serializeNodeRef(ref: NodeRef): string {
  if (ref.kind === 'sub') return `sub:${ref.subscriptionId}:${ref.nodeName}`;
  return `manual:${ref.manualNodeId}`;
}

function parseNodeRef(val: string): NodeRef | null {
  if (val.startsWith('sub:')) {
    const rest = val.slice(4);
    const sep = rest.indexOf(':');
    if (sep <= 0) return null;
    return { kind: 'sub', subscriptionId: rest.slice(0, sep), nodeName: rest.slice(sep + 1) };
  }
  if (val.startsWith('manual:')) {
    return { kind: 'manual', manualNodeId: val.slice(7) };
  }
  return null;
}

function serializeExitRef(ref: ExitRef): string {
  if (ref.kind === 'builtin') return `builtin:${ref.name}`;
  if (ref.kind === 'policy') return `policy:${ref.policyId}`;
  if (ref.kind === 'chain') return `chain:${ref.chainId}`;
  return `node:${serializeNodeRef(ref.node)}`;
}

function parseExitRef(val: string): ExitRef | null {
  if (val.startsWith('builtin:')) {
    const name = val.slice(8);
    if (name === 'DIRECT' || name === 'REJECT' || name === 'PROXY') return { kind: 'builtin', name };
  }
  if (val.startsWith('policy:')) return { kind: 'policy', policyId: val.slice(7) };
  if (val.startsWith('chain:')) return { kind: 'chain', chainId: val.slice(6) };
  if (val.startsWith('node:')) {
    const node = parseNodeRef(val.slice(5));
    if (node) return { kind: 'node', node };
  }
  return null;
}

function createDefaultFilter(project: Project): NodeFilter {
  const airports = project.subscriptions.filter((s) => s.kind === 'airport');
  const firstSub = airports[0] ?? project.subscriptions[0];
  return {
    subscriptionIds: firstSub ? [firstSub.id] : [],
    keywordGroups: [[]],
    excludeKeywords: [...DEFAULT_INFO_EXCLUDE_KEYWORDS],
  };
}

// ---------- Chain Inspector ----------

const ChainInspector: React.FC<{
  project: Project;
  chain: Chain;
  protectDelete?: boolean;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onRequestDeleteChain: () => void;
  onOpenRuleSetBrowser?: (target: RuleSetBrowserTarget) => void;
  onAddRoute?: (exit?: ExitRef | null) => void;
  onSplitRoute?: (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => void;
  proxyTakeoverExit?: ExitRef | null;
  onSetProxyTakeover?: (exit: ExitRef | null) => void;
}> = ({
  project,
  chain,
  protectDelete,
  onSelect,
  onChangeProject,
  onRequestDeleteChain,
  onOpenRuleSetBrowser,
  onAddRoute,
  onSplitRoute,
  proxyTakeoverExit,
  onSetProxyTakeover,
}) => {
  const [creatingVia, setCreatingVia] = useState(false);
  const [newViaName, setNewViaName] = useState(() => {
    const stem = chain.name.replace(/出口$/, '').trim() || '新线路';
    return `${stem} 前置`;
  });
  const [newViaType, setNewViaType] = useState<PolicyType>('fallback');
  const [newViaFilter, setNewViaFilter] = useState<NodeFilter>(() => createDefaultFilter(project));

  useEffect(() => {
    setCreatingVia(false);
    const stem = chain.name.replace(/出口$/, '').trim() || '新线路';
    setNewViaName(`${stem} 前置`);
  }, [chain.id]);

  const landingSubs = useMemo(
    () => project.subscriptions.filter((s) => s.kind === 'landing'),
    [project.subscriptions],
  );
  const otherSubs = useMemo(
    () => project.subscriptions.filter((s) => s.kind !== 'landing'),
    [project.subscriptions],
  );

  const landingName = resolveNodeRefName(project, chain.landing) ?? '未选择';
  const viaName = displayLineName(project, chain.via) ?? '未选择';
  const unfilteredCount = useMemo(() => {
    const via = chain.via;
    if (via.kind !== 'policy') return null;
    const members = project.policies.find((p) => p.id === via.policyId)?.members;
    if (members?.length !== 1 || members[0].kind !== 'filter') return null;
    const filter = members[0].filter;
    if (filter.includeRegex?.trim() || filter.excludeRegex?.trim() ||
        filter.keywordGroups.some((group) => group.some((word) => word.trim())) ||
        filter.excludeKeywords.some((word) => !DEFAULT_INFO_EXCLUDE_KEYWORDS.includes(word))) return null;
    return countFilterMatchedNodes(project, filter);
  }, [project, chain.via]);
  const landingInOptions = useMemo(() => {
    const landing = chain.landing;
    if (landing.kind === 'manual') {
      return project.manualNodes.some((m) => m.id === landing.manualNodeId);
    }
    return project.subscriptions.some(
      (s) =>
        s.id === landing.subscriptionId &&
        (s.cache?.nodes ?? []).some((n) => n.name === landing.nodeName),
    );
  }, [chain.landing, project.manualNodes, project.subscriptions]);

  const otherChains = useMemo(
    () => project.chains.filter((c) => c.id !== chain.id),
    [project.chains, chain.id],
  );

  const viaInOptions = useMemo(() => {
    const via = chain.via;
    if (via.kind === 'builtin') {
      return via.name === 'DIRECT' || via.name === 'PROXY';
    }
    if (via.kind === 'policy') {
      return project.policies.some((p) => p.id === via.policyId);
    }
    if (via.kind === 'chain') {
      return otherChains.some((c) => c.id === via.chainId);
    }
    const node = via.node;
    if (node.kind === 'manual') {
      return project.manualNodes.some((m) => m.id === node.manualNodeId);
    }
    return project.subscriptions.some(
      (s) =>
        s.id === node.subscriptionId &&
        (s.cache?.nodes ?? []).some((n) => n.name === node.nodeName),
    );
  }, [chain.via, project.policies, otherChains, project.manualNodes, project.subscriptions]);

  const viaOption = (ref: ExitRef, label: string) => {
    const value = serializeExitRef(ref);
    const blocked = wouldChainCreateCycle(project, chain.id, chain.landing, ref);
    return <option key={value} value={value} disabled={blocked}>
      {label}{blocked ? '（会形成循环）' : ''}
    </option>;
  };

  const handleCreateVia = () => {
    const newId = generateUuid();
    const policyName = newViaName.trim() || `${chain.name} 前置`;
    const warning = exitNameWarning(policyName);
    if (warning) {
      showToast({ variant: 'warning', message: warning });
      return;
    }
    const withPolicy = (p: Project) => addPolicy(p, {
      id: newId,
      name: policyName,
      type: newViaType,
      role: 'front',
      members: [{ kind: 'filter', filter: newViaFilter }],
    });
    const via = { kind: 'policy' as const, policyId: newId };
    if (wouldChainCreateCycle(withPolicy(project), chain.id, chain.landing, via)) {
      showToast({ variant: 'warning', message: '前置包含当前落地节点，会形成循环。请调整筛选范围。' });
      return;
    }
    onChangeProject(p => updateChain(withPolicy(p), chain.id, { via }));
    setCreatingVia(false);
    showToast({ variant: 'success', message: `已使用新前置「${policyName}」` });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--text-muted)]">
            <GitBranch className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <span className="text-[11px] font-medium text-[var(--text-muted)]">中转线路</span>
            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
              {chain.name}
            </h3>
          </div>
        </div>
        <button
          type="button"
          onClick={onRequestDeleteChain}
          className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
          disabled={protectDelete}
          title={protectDelete ? '仅可在主配置中删除' : '删除线路'}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <NoteField objectId={chain.id} text={chain.note} onChange={value =>
        onChangeProject(p => updateChain(p, chain.id, { note: value || undefined }))} />

      {/* Sandbox PROXY takeover toggle */}
      <ProxyTakeoverToggle
        exitRef={{ kind: 'chain', chainId: chain.id }}
        exitLabel={chain.name}
        proxyTakeoverExit={proxyTakeoverExit}
        onSetProxyTakeover={onSetProxyTakeover}
      />

      {/* Path preview (left-to-right network order) */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-2.5 py-2 text-[11px] text-[var(--text-primary)]">
        <span className="text-[var(--text-muted)]">前置 </span>
        <span className="font-medium">{viaName}</span>
        <span className="mx-1.5 text-[var(--text-muted)]">→ 落地</span>
        <span className="font-medium">{landingName}</span>
        <span className="mx-1.5 text-[var(--text-muted)]">→</span>
        <span className="font-medium text-[var(--accent)]">{chain.name}</span>
      </div>

      {/* Via selector + inline 新建前置 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-[var(--text-muted)]">前置（先连接的节点或组）</label>
          <button
            type="button"
            onClick={() => setCreatingVia((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:opacity-90"
          >
            <Plus className="h-3 w-3" />
            {creatingVia ? '取消新建' : '新建前置'}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="前置"
            data-chain-via={chain.id}
            value={serializeExitRef(chain.via)}
            onChange={(e) => {
              const value = e.currentTarget.value;
              if (!value || value === serializeExitRef(chain.via)) return;
              const ref = parseExitRef(value);
              if (!ref || wouldChainCreateCycle(project, chain.id, chain.landing, ref)) return;
              onChangeProject((p) => updateChain(p, chain.id, { via: ref }));
            }}
            className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {!viaInOptions && (
              <option value={serializeExitRef(chain.via)}>
                {viaName}（当前选择）
              </option>
            )}
            <optgroup label="组合线路（推荐）">
              {project.policies.map(pol => viaOption({ kind: 'policy', policyId: pol.id },
                `${pol.name}（${POLICY_TYPE_LABEL[pol.type]}）`))}
            </optgroup>
            {otherChains.length > 0 && (
              <optgroup label="其他中转线路">
                {otherChains.map(c => viaOption({ kind: 'chain', chainId: c.id }, c.name))}
              </optgroup>
            )}
            {project.subscriptions.some((s) => usableNodeCount(s.cache?.nodes) > 0) && (
              <optgroup label="单个节点">
                {project.subscriptions.flatMap((sub) =>
                  usableNodes(sub.cache?.nodes).map((n) => viaOption(
                    { kind: 'node', node: { kind: 'sub', subscriptionId: sub.id, nodeName: n.name } },
                    sub.name + ' / ' + n.name,
                  )),
                )}
              </optgroup>
            )}
            {project.manualNodes.length > 0 && (
              <optgroup label="手动节点">
                {project.manualNodes.map(m => viaOption({ kind: 'node', node: { kind: 'manual', manualNodeId: m.id } }, m.name))}
              </optgroup>
            )}
            <optgroup label="内置">
              <option value="builtin:DIRECT">直连（DIRECT）</option>
              {viaOption({ kind: 'builtin', name: 'PROXY' }, builtinLineLabels.PROXY)}
            </optgroup>
          </select>

          {chain.via.kind === 'policy' && (
            <button
              type="button"
              onClick={() =>
                chain.via.kind === 'policy' &&
                onSelect({ kind: 'policy', id: chain.via.policyId })
              }
              className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              title="编辑前置线路"
            >
              编辑
            </button>
          )}
        </div>

        {unfilteredCount !== null && (
          <p className="text-[11px] text-[var(--text-muted)]">
            前置包含 {unfilteredCount} 个节点，未按地区筛选
          </p>
        )}

        {/* Inline 新建前置 card */}
        {creatingVia && (
          <div className="space-y-3 rounded-lg border border-[var(--accent)]/40 bg-[var(--bg-app)] p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--text-primary)]">新建前置线路</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">前置名称</label>
                <input
                  type="text"
                  value={newViaName}
                  onChange={(e) => setNewViaName(e.target.value)}
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">选择方式</label>
                <select
                  value={newViaType}
                  onChange={(e) => setNewViaType(e.target.value as PolicyType)}
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  {POLICY_TYPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.value}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <FilterSummary
              project={project}
              filter={newViaFilter}
              onSave={setNewViaFilter}
            />

            <div className="flex justify-end gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => setCreatingVia(false)}
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleCreateVia}
                disabled={newViaFilter.subscriptionIds.length === 0}
                className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45"
              >
                创建并设为前置
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Assign routes directly to this chain exit */}
      <ExitRoutesBinder
        project={project}
        exitRef={{ kind: 'chain', chainId: chain.id }}
        exitLabel={chain.name}
        defaultOpenPicker
        onSelect={onSelect}
        onChangeProject={onChangeProject}
        onOpenRuleSetBrowser={onOpenRuleSetBrowser}
        onAddRoute={onAddRoute}
        onSplitRoute={onSplitRoute}
      />

      {/* Exit Name */}
      <div>
        <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
          线路名称
        </label>
        <ExitNameInput key={chain.id}
          name={chain.name}
          rename={name => onChangeProject(p => updateChain(p, chain.id, { name }))}
          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
        />
      </div>

      {/* Landing node picker */}
      <div>
        <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
          落地节点
        </label>
        <select
          value={serializeNodeRef(chain.landing)}
          onChange={(e) => {
            const ref = parseNodeRef(e.target.value);
            if (!ref) return;
            if (wouldChainCreateCycle(project, chain.id, ref, chain.via)) {
              showToast({ variant: 'warning', message: '该落地节点已在前置中，会形成循环。' });
              return;
            }
            onChangeProject((p) => updateChain(p, chain.id, { landing: ref }));
          }}
          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
        >
          {/* Preserve current value even if missing from cache */}
          {!landingInOptions && (
            <option value={serializeNodeRef(chain.landing)}>
              {landingName}（当前节点列表中未找到）
            </option>
          )}

          {landingSubs.map((sub) => (
            <optgroup key={sub.id} label={`落地订阅 · ${sub.name}`}>
              {usableNodes(sub.cache?.nodes).map((n) => (
                <option
                  key={`${sub.id}:${n.name}`}
                  value={serializeNodeRef({ kind: 'sub', subscriptionId: sub.id, nodeName: n.name })}
                >
                  {n.name} [{hasProtocol(n) ? n.type : '协议待获取'}]
                </option>
              ))}
            </optgroup>
          ))}

          {project.manualNodes.length > 0 && (
            <optgroup label="手动节点">
              {project.manualNodes.map((m) => (
                <option
                  key={m.id}
                  value={serializeNodeRef({ kind: 'manual', manualNodeId: m.id })}
                >
                  {m.name} [{m.meta.type}]
                </option>
              ))}
            </optgroup>
          )}

          {otherSubs.length > 0 && (
            <optgroup label="其他订阅">
              {otherSubs.flatMap((sub) =>
                usableNodes(sub.cache?.nodes).map((n) => (
                  <option
                    key={`${sub.id}:${n.name}`}
                    value={serializeNodeRef({
                      kind: 'sub',
                      subscriptionId: sub.id,
                      nodeName: n.name,
                    })}
                  >
                    {sub.name} / {n.name} [{hasProtocol(n) ? n.type : '协议待获取'}]
                  </option>
                )),
              )}
            </optgroup>
          )}
        </select>
      </div>

    </div>
  );
};

// ---------- Subscription Inspector ----------

const SubscriptionInspector: React.FC<{
  project: Project;
  subscription: Subscription;
  secrets: Record<string, string>;
  onSelect: (sel: SelectedObject) => void;
  onSetSecret: (key: string, value: string) => Promise<void>;
  onRefreshSubscription?: (subId: string, urlOverride?: string) => Promise<void>;
  onCreateChainFromNode?: (subId: string, nodeName: string) => void;
  onOpenLandingSetup?: (initial?: NodeRef | null) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
}> = ({
  project,
  subscription,
  secrets,
  onSelect,
  onSetSecret,
  onRefreshSubscription,
  onCreateChainFromNode,
  onOpenLandingSetup,
  onChangeProject,
}) => {
  const existingSecret = secrets[subscription.urlSecretRef];
  const { status: storage, unread } = useCredentialStorage();
  const linkUnread = !existingSecret && unread(subscription.urlSecretRef);
  const successAt = lastSuccessAt(subscription.cache);
  const displayNodes = usableNodes(subscription.cache?.nodes);
  const missingProtocols = displayNodes.filter(n => !hasProtocol(n)).length;
  const landingChains = project.chains.filter(
    (c) => c.landing.kind === 'sub' && c.landing.subscriptionId === subscription.id,
  );
  const bareNodes = isBareAppSubscription(subscription, secrets);
  const [urlDraft, setUrlDraft] = useState('');
  const [showDraft, setShowDraft] = useState(false);
  const [savingSecret, setSavingSecret] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);

  const mergeCandidates = useMemo(
    () => findPlaceholderMergeCandidates(project, subscription.id, secrets),
    [project, subscription.id, secrets],
  );

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setUrlDraft('');
    setSecretError(null);
  }, [subscription.id]);

  const handleSaveSecret = async () => {
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    if (!/^https?:\/\//i.test(trimmed)) {
      setSecretError('请输入有效的 http:// 或 https:// 订阅链接');
      return;
    }
    setSavingSecret(true);
    setSecretError(null);
    try {
      await onSetSecret(subscription.urlSecretRef, trimmed);
      if (!mountedRef.current) return;
      setUrlDraft('');
      if (onRefreshSubscription) {
        showToast({ variant: 'info', message: `已保存「${subscription.name}」的订阅链接，正在更新节点列表…` });
        void onRefreshSubscription(subscription.id, trimmed);
      } else {
        showToast({ variant: 'success', message: `已更新「${subscription.name}」的订阅链接` });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setSecretError(err instanceof Error ? err.message : '保存订阅链接失败');
    } finally {
      if (mountedRef.current) {
        setSavingSecret(false);
      }
    }
  };

  const handleMergeInto = (targetSubId: string, targetName: string) => {
    let beforeSnapshot: Project | null = null;
    let matchedCount = 0;
    let removed = false;
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      const res = mergePlaceholderIntoSubscription(p, subscription.id, targetSubId, {
        allowRegexOnly: true,
      });
      matchedCount = res.matchedNames.length;
      removed = res.placeholderRemoved;
      return res.project;
    });
    const afterSnapshot = committed ?? null;
    onSelect({ kind: 'subscription', id: targetSubId });
    const msg = removed
      ? `已将临时订阅「${subscription.name}」合并到「${targetName}」`
      : `已将 ${matchedCount} 个同名节点移到「${targetName}」`;
    showUndoToast(msg, () => {
      let restored = false;
      let blocked = false;
      onChangeProject((cur) => {
        if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
        if (afterSnapshot && cur !== afterSnapshot) {
          blocked = true;
          return cur;
        }
        restored = true;
        return beforeSnapshot;
      });
      if (restored) {
        onSelect({ kind: 'subscription', id: subscription.id });
      } else if (blocked) {
        showToast({ message: undoChangedMessage(), variant: 'info' });
      }
    });
  };

  const handleDelete = () => {
    let beforeSnapshot: Project | null = null;
    let warnings: string[] = [];
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      const res = deleteSubscription(p, subscription.id);
      warnings = res.warnings;
      return res.project;
    });
    const afterSnapshot = committed ?? null;
    onSelect(null);
    const warnSuffix = warnings.length > 0 ? `（${warnings[0]}）` : '';
    showUndoToast(`已删除订阅「${subscription.name}」${warnSuffix}`, () => {
      let restored = false;
      let blocked = false;
      onChangeProject((cur) => {
        if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
        if (afterSnapshot && cur !== afterSnapshot) {
          blocked = true;
          return cur;
        }
        restored = true;
        return beforeSnapshot;
      });
      if (restored) {
        onSelect({ kind: 'subscription', id: subscription.id });
      } else if (blocked) {
        showToast({ message: undoChangedMessage(), variant: 'info' });
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--text-muted)]">
            <Server className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <span className="text-[11px] font-medium text-[var(--text-muted)]">
              {subscription.kind === 'landing' ? '落地订阅' : '机场订阅'}
            </span>
            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
              {subscription.name}
            </h3>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDelete}
          className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
          title="删除订阅"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {mergeCandidates.length > 0 && (
        <div className="rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] p-3 text-xs space-y-2">
          <div>
            <div className="font-semibold text-[var(--text-primary)]">
              在其他订阅中找到了匹配的节点
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
              合并后改用所选订阅，保留规则和连线。
            </p>
          </div>
          <div className="space-y-1.5">
            {mergeCandidates.map((cand) => (
              <button
                key={cand.subscriptionId}
                type="button"
                onClick={() => handleMergeInto(cand.subscriptionId, cand.subscriptionName)}
                className="flex w-full items-center justify-between gap-2 rounded-md bg-[var(--accent)] px-2.5 py-1.5 text-left text-xs font-medium text-white hover:opacity-90"
              >
                <span className="truncate">
                  {cand.isCompleteMatch ? '合并到' : '移动匹配节点到'}「{cand.subscriptionName}」
                </span>
                <span className="shrink-0 rounded bg-white/20 px-1.5 py-0.5 text-[10px]">
                  {cand.totalReferencedCount > 0
                    ? `${cand.matchedCount}/${cand.totalReferencedCount}`
                    : '按条件筛选'}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {subscription.kind === 'landing' && displayNodes.length > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs">
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-primary)]">落地节点</div>
            <div className="text-[11px] text-[var(--text-muted)]">
              {displayNodes.length} 个节点 · {landingChains.length} 条线路
            </div>
          </div>
          {onOpenLandingSetup ? (
            <button
              type="button"
              onClick={() => onOpenLandingSetup({
                kind: 'sub', subscriptionId: subscription.id, nodeName: displayNodes[0].name,
              })}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
            >
              <Plus className="h-3 w-3" />
              配置线路
            </button>
          ) : onCreateChainFromNode ? (
            <button
              type="button"
              onClick={() => onCreateChainFromNode(subscription.id, displayNodes[0].name)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
            >
              <Plus className="h-3 w-3" />
              创建线路
            </button>
          ) : null}
        </div>
      )}

      {/* Basic fields */}
      <div className="space-y-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
            订阅名称
          </label>
          <input
            type="text"
            title="导出 Mihomo 配置时，也会用这个名称标识订阅（proxy-providers）"
            value={subscription.name}
            onChange={(e) =>
              onChangeProject((p) => updateSubscription(p, subscription.id, { name: e.target.value }))
            }
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">订阅用途</label>
          <div className="grid grid-cols-2 gap-1.5">
            {(
              [
                { value: 'airport', label: '机场节点', hint: '直接上网或中转' },
                { value: 'landing', label: '落地节点', hint: 'VPS 等' },
              ] as { value: SubscriptionKind; label: string; hint: string }[]
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() =>
                  onChangeProject((p) =>
                    updateSubscription(p, subscription.id, { kind: opt.value }),
                  )
                }
                className={`rounded-md border px-2 py-1.5 text-xs transition-colors ${
                  subscription.kind === opt.value
                    ? 'border-[var(--text-muted)]/50 bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {opt.label}
                <span className="mt-0.5 block text-[11px] font-normal text-[var(--text-muted)]">
                  {opt.hint}
                </span>
              </button>
            ))}
          </div>
        </div>

        <p className="text-xs leading-5 text-[var(--text-muted)]">
          {bareNodes ? 'Shadowrocket 按原节点名匹配，请在首页保留这些节点。'
            : 'Shadowrocket 使用首页同名订阅，请保持两处名称一致。'}
        </p>

        {/* UA & Refresh interval */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
              客户端标识（UA）
            </label>
            <input
              type="text"
              value={subscription.userAgent ?? ''}
              title="获取订阅时使用的 User-Agent。服务商没有指定时，保留默认值即可。"
              placeholder="clash.meta"
              onChange={(e) =>
                onChangeProject((p) =>
                  updateSubscription(p, subscription.id, {
                    userAgent: e.target.value || undefined,
                  }),
                )
              }
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
              更新间隔（小时）
            </label>
            <input
              type="number"
              min={1}
              value={subscription.updateIntervalHours}
              onChange={(e) =>
                onChangeProject((p) =>
                  updateSubscription(p, subscription.id, {
                    updateIntervalHours: Math.max(1, Number(e.target.value) || 24),
                  }),
                )
              }
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
        </div>

        {/* Secret URL section */}
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-primary)]">
              <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              订阅链接
            </span>
            {existingSecret ? (
              <span className="rounded-full bg-[var(--success)]/10 px-2 py-0.5 text-[10px] font-medium text-[var(--success)]">
                已保存
              </span>
            ) : linkUnread ? (
              <span className="text-xs text-[var(--warning)]">链接未读取</span>
            ) : (
              <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                可选
              </span>
            )}
          </div>

          {linkUnread && <>
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <span>请解锁钥匙串后重试，或重新输入链接。</span>
              <RetryCredentials />
            </div>
            <StorageDetails status={storage} />
          </>}
          {existingSecret && (
            <div className="rounded bg-[var(--bg-subtle)] px-2 py-1 font-mono text-[10px] text-[var(--text-muted)] break-all">
              {redactUrl(existingSecret)}
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <input
                type={showDraft ? 'text' : 'password'}
                value={urlDraft}
                onChange={(e) => {
                  setUrlDraft(e.target.value);
                  setSecretError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSaveSecret();
                }}
                placeholder={existingSecret ? '粘贴新链接' : '粘贴订阅链接'}
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1.5 pl-2 pr-7 font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowDraft((v) => !v)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                title={showDraft ? '隐藏链接' : '显示链接'}
              >
                {showDraft ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
            <button
              type="button"
              disabled={!urlDraft.trim() || savingSecret}
              onClick={() => void handleSaveSecret()}
              className="shrink-0 rounded-md bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45"
            >
              {savingSecret
                ? '保存中…'
                : onRefreshSubscription
                  ? existingSecret
                    ? '替换并刷新'
                    : '保存并刷新'
                  : existingSecret
                    ? '替换'
                    : '保存'}
            </button>
          </div>
          {secretError && (
            <p className="text-[11px] text-[var(--danger)]">{secretError}</p>
          )}
          <p className="text-[11px] text-[var(--text-muted)]">
            {existingSecret ? '用于刷新节点和导出 Mihomo 配置。' : '仅导出 Shadowrocket 时可留空。刷新节点和导出 Mihomo 需要链接。'}
          </p>
          <p className="text-[10px] text-[var(--text-muted)]">
            {storage?.mode === 'local' ? '本机加密存储' : storage?.mode === 'unavailable' ? '暂时无法读取' : '系统钥匙串'} · 项目文件不含链接
          </p>
        </div>

        {/* Cache metadata */}
        {subscription.cache && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-2.5 py-2 text-[11px] text-[var(--text-muted)]">
            <p>缓存节点 {displayNodes.length} 个</p>
            <p>上次成功 {successAt ? formatAppDate(successAt, { time: true }) : '暂无成功记录'}</p>
            {subscription.cache.error && subscription.cache.lastSuccessAt !== undefined && (
              <p>最近失败 {formatAppDate(subscription.cache.fetchedAt, { time: true })}</p>
            )}
            {missingProtocols > 0 && <p>{missingProtocols} 个节点缺少协议数据，请检查订阅链接后刷新。</p>}
          </div>
        )}
      </div>
    </div>
  );
};

// ---------- Route Inspector ----------

const EDITABLE_RULE_TYPES: RuleType[] = [
  'DOMAIN-SUFFIX',
  'DOMAIN',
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
];

const NO_RESOLVE_RULE_TYPES = new Set<RuleType>(['IP-CIDR', 'IP-CIDR6', 'IP-ASN', 'GEOIP']);

function routeMatchDedupKey(m: RouteMatch): string {
  if (m.kind === 'ruleset') return `ruleset:${m.ruleSetId}`;
  if (m.kind === 'preset') return `preset:${m.preset}`;
  if (m.kind === 'rule') return `rule:${m.type}:${ruleValueKey(m.type, m.value)}`;
  return `raw:${m.target}:${m.line.trim()}`;
}

const RouteInspector: React.FC<{
  project: Project;
  route: Route;
  protectDelete?: boolean;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onUndo?: () => void;
  onOpenRuleSetBrowser?: (target: RuleSetBrowserTarget) => void;
  onRefreshRuleSet?: (ruleSetId: string, force?: boolean) => Promise<void>;
  onSplitRoute?: (target: { parentRouteId?: string | null; exitRef?: ExitRef | null }) => void;
}> = ({
  project,
  route,
  protectDelete,
  onSelect,
  onChangeProject,
  onUndo,
  onOpenRuleSetBrowser,
  onRefreshRuleSet,
  onSplitRoute,
}) => {
  const exitName = displayLineName(project, route.target) ?? '未知线路';
  const parentRoute = route.exceptionOf
    ? project.routes.find((r) => r.id === route.exceptionOf)
    : undefined;

  const [matchQuery, setMatchQuery] = useState('');
  const [matchOpen, setMatchOpen] = useState(false);
  const [matchActiveIdx, setMatchActiveIdx] = useState(0);
  const [matchError, setMatchError] = useState<string | null>(null);
  const composerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!matchOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setMatchOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [matchOpen]);

  type MatchCandidate = {
    id: string;
    label: string;
    badge: string;
    matches: RouteMatch[];
    ensureRuleSet?: RuleSetEntry;
  };

  const matchCandidates = useMemo<MatchCandidate[]>(() => {
    const list: MatchCandidate[] = [];
    const raw = matchQuery.trim();
    const q = raw.toLowerCase();

    if (raw) {
      const fromUrl = ruleSetFromUrl(raw);
      if (fromUrl) {
        list.push({
          id: `url:${fromUrl.entry.id}`,
          label: fromUrl.entry.name,
          badge: fromUrl.catalog ? '目录规则集' : '规则集链接',
          matches: [{ kind: 'ruleset', ruleSetId: fromUrl.entry.id }],
          ensureRuleSet: fromUrl.entry,
        });
      } else {
        const batch = parseRuleBatch(raw);
        if (batch.rules.length > 1) {
          list.push({
            id: '__batch__',
            label: `批量添加 ${batch.rules.length} 条规则（${batch.rules
              .slice(0, 2)
              .map((r) => r.value)
              .join('、')}${batch.rules.length > 2 ? '…' : ''}）`,
            badge: '批量规则',
            matches: batch.rules,
          });
        } else if (batch.rules.length === 1) {
          const r = batch.rules[0];
          list.push({
            id: '__single__',
            label: `${r.type}, ${r.value}`,
            badge: '添加规则',
            matches: [r],
          });
        } else {
          const single = ruleFromValue(raw);
          if (single && (single.type !== 'DOMAIN-SUFFIX' || single.value.includes('.'))) {
            list.push({
              id: '__value__',
              label: `${single.type}, ${single.value}`,
              badge: '添加规则',
              matches: [single],
            });
          }
        }
      }
    }

    if (!q || '局域网 lan'.includes(q)) {
      list.push({
        id: 'preset:lan',
        label: '局域网直连（LAN）',
        badge: '预设',
        matches: [{ kind: 'preset', preset: 'lan' }],
      });
    }
    if (!q || '国内 中国 cn'.includes(q)) {
      list.push({
        id: 'preset:cn',
        label: '国内流量（CN）',
        badge: '预设',
        matches: [{ kind: 'preset', preset: 'cn' }],
      });
    }

    const seenRs = new Set<string>();
    for (const rs of project.settings.ruleSets) {
      if (
        !q ||
        rs.name.toLowerCase().includes(q) ||
        rs.id.toLowerCase().includes(q) ||
        (rs.category && rs.category.toLowerCase().includes(q))
      ) {
        seenRs.add(rs.id);
        list.push({
          id: `rs:${rs.id}`,
          label: rs.name,
          badge: '已有规则集',
          matches: [{ kind: 'ruleset', ruleSetId: rs.id }],
        });
      }
    }

    for (const cat of GITHUB_RULESET_CATALOG) {
      if (seenRs.has(cat.id)) continue;
      if (
        !q ||
        cat.name.toLowerCase().includes(q) ||
        cat.id.toLowerCase().includes(q) ||
        cat.category.toLowerCase().includes(q) ||
        cat.description.toLowerCase().includes(q)
      ) {
        list.push({
          id: `cat:${cat.id}`,
          label: cat.name,
          badge: cat.category,
          matches: [{ kind: 'ruleset', ruleSetId: cat.id }],
          ensureRuleSet: {
            id: cat.id,
            name: deriveRuleSetShortName(cat.name),
            category: cat.category,
            shadowrocketUrl: cat.url,
            ...(cat.mihomo ? { mihomo: { ...cat.mihomo } } : {}),
          },
        });
      }
    }

    return list.slice(0, 10);
  }, [matchQuery, project.settings.ruleSets]);

  useEffect(() => {
    setMatchActiveIdx(0);
  }, [matchQuery, matchOpen]);

  const applyAddCandidate = (cand: MatchCandidate) => {
    let addedCount = 0;
    let addedRuleSetId: string | null = null;
    onChangeProject((p) => {
      const liveRoute = p.routes.find((r) => r.id === route.id);
      if (!liveRoute) return p;
      const existingKeys = new Set(liveRoute.matches.map(routeMatchDedupKey));
      const fresh = cand.matches.filter((m) => !existingKeys.has(routeMatchDedupKey(m)));
      addedCount = fresh.length;
      if (fresh.length === 0) return p;
      let next = p;
      if (cand.ensureRuleSet && !next.settings.ruleSets.some((r) => r.id === cand.ensureRuleSet!.id)) {
        next = upsertRuleSetEntry(next, cand.ensureRuleSet);
        addedRuleSetId = cand.ensureRuleSet.id;
      }
      return updateRoute(next, route.id, { matches: [...liveRoute.matches, ...fresh] });
    });

    if (addedRuleSetId && onRefreshRuleSet) {
      void onRefreshRuleSet(addedRuleSetId);
    }
    if (addedCount === 0) {
      showToast({ message: '该匹配条件已存在', variant: 'info', durationMs: 2000 });
    }
    setMatchQuery('');
    setMatchError(null);
    setMatchOpen(false);
  };

  const handleSubmitMatchInput = () => {
    const raw = matchQuery.trim();
    if (!raw) {
      setMatchOpen(true);
      return;
    }
    const chosen = matchCandidates[matchActiveIdx] ?? matchCandidates[0];
    if (chosen) {
      applyAddCandidate(chosen);
      return;
    }
    setMatchError('请输入域名（如 example.com）、IP/CIDR、TYPE,VALUE（如 DOMAIN-KEYWORD,github）或规则集链接');
  };

  const handleRemoveMatch = (matchIdx: number) => {
    onChangeProject((p) => {
      const liveRoute = p.routes.find((r) => r.id === route.id);
      if (!liveRoute) return p;
      return updateRoute(p, route.id, {
        matches: liveRoute.matches.filter((_, idx) => idx !== matchIdx),
      });
    });
  };

  const handleUpdateMatch = (matchIdx: number, updater: (m: RouteMatch) => RouteMatch) => {
    onChangeProject((p) => {
      const liveRoute = p.routes.find((r) => r.id === route.id);
      if (!liveRoute || matchIdx < 0 || matchIdx >= liveRoute.matches.length) return p;
      return updateRoute(p, route.id, {
        matches: liveRoute.matches.map((item, idx) => (idx === matchIdx ? updater(item) : item)),
      });
    });
  };

  const handleDelete = () => {
    let beforeSnapshot: Project | null = null;
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      return deleteRoute(p, route.id, true).project;
    });
    const afterSnapshot = committed ?? null;
    onSelect(null);
    showUndoToast(`已删除分流「${route.name}」`, () => {
      if (onUndo) {
        onUndo();
        onSelect({ kind: 'route', id: route.id });
        return;
      }
      let restored = false;
      let blocked = false;
      onChangeProject((cur) => {
        if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
        if (afterSnapshot && cur !== afterSnapshot) {
          blocked = true;
          return cur;
        }
        restored = true;
        return beforeSnapshot;
      });
      if (restored) {
        onSelect({ kind: 'route', id: route.id });
      } else if (blocked) {
        showToast({ message: undoChangedMessage(), variant: 'info' });
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--text-muted)]">
            <RouteIcon className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                {route.exceptionOf ? '例外' : '分流'}
              </span>
              {!route.enabled && (
                <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                  已停用
                </span>
              )}
            </div>
            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
              {route.name}
            </h3>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onSplitRoute && (
            <button
              type="button"
              onClick={() => onSplitRoute({ parentRouteId: route.id, exitRef: route.target })}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90"
              title="为部分规则另选线路…"
            >
              <Split className="h-3 w-3" />
              拆分
            </button>
          )}
          <button
            type="button"
            onClick={handleDelete}
            className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
            disabled={protectDelete}
            title={protectDelete ? '仅可在主配置中删除' : '删除分流'}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Parent exception banner */}
      {route.exceptionOf && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--accent)]/30 bg-[var(--accent-soft)]/50 px-2.5 py-2 text-[11px]">
          <span className="text-[var(--text-primary)]">
            这条例外先于「{parentRoute?.name ?? '所属分流'}」匹配
          </span>
          <button
            type="button"
            onClick={() => onChangeProject((p) => detachRouteException(p, route.id))}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)]"
          >
            <Unlink className="h-3 w-3" />
            转为独立分流
          </button>
        </div>
      )}

      {/* Name, Enabled, Note */}
      <div className="space-y-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">分流名称</label>
          <input
            type="text"
            value={route.name}
            onChange={(e) => onChangeProject((p) => updateRoute(p, route.id, { name: e.target.value }))}
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        <label className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
          <span className="font-medium text-[var(--text-primary)]">启用该分流</span>
          <input
            type="checkbox"
            checked={route.enabled}
            onChange={(e) =>
              onChangeProject((p) => updateRoute(p, route.id, { enabled: e.target.checked }))
            }
            className="h-4 w-4 accent-[var(--accent)]"
          />
        </label>

        <NoteField objectId={route.id} text={route.note} onChange={value =>
          onChangeProject(p => updateRoute(p, route.id, { note: value || undefined }))} />
      </div>

      {/* Target exit: same searchable picker as the route list (groups, DIRECT / REJECT / PROXY, single nodes) */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <span>目标线路</span>
          <span>可选线路、节点、直连或拦截</span>
        </div>
        <div className="mb-1.5">
          <ExitMultiDropdown
            project={project}
            exits={resolveRouteExits(project, route.id, route.target).exits}
            allowMulti={!route.exceptionOf}
            onChangeExits={(nextExits) =>
              onChangeProject((p) => {
                const liveRoute = p.routes.find((r) => r.id === route.id);
                if (!liveRoute) return p;
                return setRouteExits(
                  p,
                  route.id,
                  nextExits,
                  resolveRouteExits(p, route.id, liveRoute.target).autoPolicy?.type,
                );
              })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-[var(--text-primary)]">{exitName}</span>
          {route.target.kind === 'policy' && (
            <button
              type="button"
              onClick={() =>
                route.target.kind === 'policy' &&
                onSelect({ kind: 'policy', id: route.target.policyId })
              }
              className="text-[11px] text-[var(--accent)] hover:underline"
            >
              查看线路
            </button>
          )}
          {route.target.kind === 'chain' && (
            <button
              type="button"
              onClick={() =>
                route.target.kind === 'chain' &&
                onSelect({ kind: 'chain', id: route.target.chainId })
              }
              className="text-[11px] text-[var(--accent)] hover:underline"
            >
              查看线路
            </button>
          )}
        </div>
      </div>

      {/* Editable matches */}
      <div>
        <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-[var(--text-primary)]">
          <span>匹配条件（{route.matches.length}）</span>
        </div>
        {route.matches.length === 0 ? (
          <p className="mb-2 text-xs text-[var(--text-muted)]">
            该分流暂无匹配条件，在下方输入域名、IP 或规则集即可添加。
          </p>
        ) : (
          <div className="mb-2 space-y-1.5">
            {route.matches.map((m, idx) => {
              if (m.kind === 'ruleset') {
                const rs = project.settings.ruleSets.find((r) => r.id === m.ruleSetId);
                return (
                  <div
                    key={`rs-${m.ruleSetId}-${idx}`}
                    className="flex items-center justify-between gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex flex-1 items-center gap-1.5">
                      <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                        规则集
                      </span>
                      {rs && onOpenRuleSetBrowser ? (
                        <button
                          type="button"
                          onClick={() => onOpenRuleSetBrowser({ ruleSetId: rs.id, routeId: route.id })}
                          title={`查看「${rs.name}」里的规则`}
                          className="truncate text-left text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                        >
                          {rs.name}
                        </button>
                      ) : (
                        <span className="truncate text-[var(--text-primary)]" title={rs?.name ?? m.ruleSetId}>
                          {rs?.name ?? m.ruleSetId}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          handleUpdateMatch(idx, (cur) =>
                            cur.kind === 'ruleset'
                              ? { ...cur, noResolve: !cur.noResolve || undefined }
                              : cur,
                          )
                        }
                        title="匹配时不额外查询 IP 地址"
                        className={`rounded px-1 py-0.5 text-[10px] transition-colors ${
                          m.noResolve
                            ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                            : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]'
                        }`}
                      >
                        跳过解析
                      </button>
                      {rs && onOpenRuleSetBrowser && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenRuleSetBrowser({ ruleSetId: rs.id, routeId: route.id })
                          }
                          title="浏览规则集：查看里面的每条规则"
                          className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                        >
                          <List className="h-3 w-3" />
                          查看
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveMatch(idx)}
                        title="移除该条件"
                        aria-label="移除该条件"
                        className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              }
              if (m.kind === 'rule') {
                const supportsNoResolve = NO_RESOLVE_RULE_TYPES.has(m.type);
                return (
                  <div
                    key={`rule-${m.type}-${m.value}-${idx}`}
                    className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px]"
                  >
                    <select
                      aria-label="规则类型"
                      value={m.type}
                      onChange={(e) => {
                        const nextType = e.target.value as RuleType;
                        handleUpdateMatch(idx, (cur) =>
                          cur.kind === 'rule'
                            ? {
                                ...cur,
                                type: nextType,
                                ...(NO_RESOLVE_RULE_TYPES.has(nextType)
                                  ? cur.noResolve
                                    ? { noResolve: true }
                                    : {}
                                  : { noResolve: undefined }),
                              }
                            : cur,
                        );
                      }}
                      className="max-w-[110px] shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[10px] text-[var(--text-muted)] focus:outline-none"
                    >
                      {EDITABLE_RULE_TYPES.map((rt) => (
                        <option key={rt} value={rt}>
                          {rt}
                        </option>
                      ))}
                    </select>
                    <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" title={m.value}>
                      {m.value}
                    </span>
                    {supportsNoResolve && (
                      <button
                        type="button"
                        onClick={() =>
                          handleUpdateMatch(idx, (cur) =>
                            cur.kind === 'rule'
                              ? { ...cur, noResolve: !cur.noResolve || undefined }
                              : cur,
                          )
                        }
                        title="匹配时不额外查询 IP 地址"
                        className={`shrink-0 rounded px-1 py-0.5 font-sans text-[10px] transition-colors ${
                          m.noResolve
                            ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                            : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]'
                        }`}
                      >
                        跳过解析
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveMatch(idx)}
                      title="移除该条件"
                      aria-label="移除该条件"
                      className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              }
              if (m.kind === 'preset') {
                return (
                  <div
                    key={`preset-${m.preset}-${idx}`}
                    className="flex items-center justify-between gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-[var(--success)]/10 px-1.5 py-0.5 text-[10px] font-medium text-[var(--success)]">
                        预设
                      </span>
                      <span className="text-[var(--text-primary)]">
                        {m.preset === 'lan' ? '局域网直连（LAN）' : '国内流量（CN）'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveMatch(idx)}
                      title="移除该条件"
                      aria-label="移除该条件"
                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              }
              return (
                <div
                  key={`raw-${idx}`}
                  className="flex items-center justify-between gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 font-mono text-[11px]"
                >
                  <div className="min-w-0 flex flex-1 items-center gap-1.5">
                    <span className="shrink-0 rounded bg-[var(--warning)]/10 px-1 py-0.5 text-[10px] text-[var(--warning)]">
                      仅 {m.target === 'shadowrocket' ? 'Shadowrocket' : 'Mihomo'}
                    </span>
                    <span className="truncate text-[var(--text-primary)]" title={m.line}>
                      {m.line}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemoveMatch(idx)}
                    title="移除该条件"
                    aria-label="移除该条件"
                    className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Inline Match Composer */}
        <div ref={composerRef} className="relative">
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={matchQuery}
                onFocus={() => setMatchOpen(true)}
                onChange={(e) => {
                  setMatchQuery(e.target.value);
                  setMatchError(null);
                  setMatchOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMatchOpen(false);
                  } else if (e.key === 'ArrowDown' && matchOpen && matchCandidates.length > 0) {
                    e.preventDefault();
                    setMatchActiveIdx((i) => (i + 1) % matchCandidates.length);
                  } else if (e.key === 'ArrowUp' && matchOpen && matchCandidates.length > 0) {
                    e.preventDefault();
                    setMatchActiveIdx((i) => (i - 1 + matchCandidates.length) % matchCandidates.length);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    handleSubmitMatchInput();
                  }
                }}
                placeholder="新增域名 / IP / 规则集链接，或搜规则集…"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-7 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={handleSubmitMatchInput}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <Plus className="h-3 w-3" />
              添加
            </button>
          </div>

          {matchOpen && matchCandidates.length > 0 && (
            <div className="absolute left-0 right-0 z-30 mt-1 max-h-52 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 shadow-lg">
              {matchCandidates.map((cand, i) => (
                <button
                  key={cand.id}
                  type="button"
                  onMouseEnter={() => setMatchActiveIdx(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyAddCandidate(cand);
                  }}
                  className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors ${
                    i === matchActiveIdx ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <span className="min-w-0 truncate text-[var(--text-primary)]">{cand.label}</span>
                  <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                    {cand.badge}
                  </span>
                </button>
              ))}
            </div>
          )}

          {matchError && <p className="mt-1 text-[11px] text-[var(--danger)]">{matchError}</p>}
          <p className="mt-1 text-[10px] text-[var(--text-muted)]">
            支持域名、IP、网段、规则集链接或完整规则。
          </p>
        </div>
      </div>

      {/* Accepted shadows */}
      {route.acceptedShadows && route.acceptedShadows.length > 0 && (
        <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
          <div className="text-xs font-medium text-[var(--text-muted)]">
            已忽略的重叠提醒（{route.acceptedShadows.length}）
          </div>
          {route.acceptedShadows.map((acc) => {
            const byRoute = project.routes.find((r) => r.id === acc.byRouteId);
            return (
              <div
                key={acc.byRouteId}
                className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-2.5 py-1.5 text-[11px]"
              >
                <span className="truncate text-[var(--text-primary)]">
                  先匹配「{byRoute?.name ?? acc.byRouteId}」
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onChangeProject((p) => {
                      const liveRoute = p.routes.find((r) => r.id === route.id);
                      if (!liveRoute) return p;
                      return updateRoute(p, route.id, {
                        acceptedShadows: (liveRoute.acceptedShadows ?? []).filter(
                          (x) => x.byRouteId !== acc.byRouteId,
                        ),
                      });
                    })
                  }
                  className="shrink-0 text-[var(--accent)] hover:underline"
                >
                  恢复提醒
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

// ---------- Main InspectorPanel ----------

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  project,
  secrets,
  selected,
  onSelect,
  onSetSecret,
  onRefreshSubscription,
  onRefreshRuleSet,
  onCreateChainFromNode,
  onOpenLandingSetup,
  onAddRoute,
  onSplitRoute,
  proxyTakeoverExit,
  onSetProxyTakeover,
  onChangeProject,
  onRequestDeleteChain,
  draftMain,
  onUndo,
  onOpenRuleSetBrowser,
}) => {
  if (!selected) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-[var(--text-muted)]">
          <Shield className="h-5 w-5" />
        </div>
        <p className="text-xs font-medium text-[var(--text-primary)]">未选中任何对象</p>
        <p className="mt-1 max-w-[220px] text-[11px] leading-relaxed text-[var(--text-muted)]">
          选择订阅、线路或分流以查看属性。
        </p>
      </div>
    );
  }

  if (selected.kind === 'policy') {
    const policy = project.policies.find((p) => p.id === selected.id);
    if (!policy) {
      return (
        <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
          <AlertTriangle className="h-4 w-4 text-[var(--warning)]" />
          找不到这条线路。
        </div>
      );
    }
    return (
      <div className="p-3.5">
        <PolicyInspector
          key={policy.id}
          project={project}
          policy={policy}
          protectDelete={draftMain?.policies.some(g => g.id === policy.id)}
          onSelect={onSelect}
          onChangeProject={onChangeProject}
          onUndo={onUndo}
          onOpenRuleSetBrowser={onOpenRuleSetBrowser}
          onAddRoute={onAddRoute}
          onSplitRoute={onSplitRoute}
          proxyTakeoverExit={proxyTakeoverExit}
          onSetProxyTakeover={onSetProxyTakeover}
        />
      </div>
    );
  }

  if (selected.kind === 'chain') {
    const chain = project.chains.find((c) => c.id === selected.id);
    if (!chain) {
      return (
        <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
          <AlertTriangle className="h-4 w-4 text-[var(--warning)]" />
          找不到这条线路。
        </div>
      );
    }
    return (
      <div className="p-3.5">
        <ChainInspector
          key={chain.id}
          project={project}
          chain={chain}
          protectDelete={draftMain?.chains.some(c => c.id === chain.id)}
          onSelect={onSelect}
          onChangeProject={onChangeProject}
          onRequestDeleteChain={onRequestDeleteChain}
          onOpenRuleSetBrowser={onOpenRuleSetBrowser}
          onAddRoute={onAddRoute}
          onSplitRoute={onSplitRoute}
          proxyTakeoverExit={proxyTakeoverExit}
          onSetProxyTakeover={onSetProxyTakeover}
        />
      </div>
    );
  }

  if (selected.kind === 'builtin') {
    return (
      <div className="p-3.5">
        <BuiltinExitInspector
          key={selected.name}
          project={project}
          name={selected.name}
          onSelect={onSelect}
          onChangeProject={onChangeProject}
          onOpenRuleSetBrowser={onOpenRuleSetBrowser}
          onAddRoute={onAddRoute}
          onSplitRoute={onSplitRoute}
        />
      </div>
    );
  }

  if (selected.kind === 'subscription') {
    const sub = project.subscriptions.find((s) => s.id === selected.id);
    if (!sub) {
      return (
        <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
          <AlertTriangle className="h-4 w-4 text-[var(--warning)]" />
          未找到该订阅，可能已被删除。
        </div>
      );
    }
    return (
      <div className="p-3.5">
        {draftMain && <p className="mb-3 text-xs text-[var(--warning)]">共享订阅 · 修改立即生效</p>}
        <SubscriptionInspector
          key={sub.id}
          project={project}
          subscription={sub}
          secrets={secrets}
          onSelect={onSelect}
          onSetSecret={onSetSecret}
          onRefreshSubscription={onRefreshSubscription}
          onCreateChainFromNode={onCreateChainFromNode}
          onOpenLandingSetup={onOpenLandingSetup}
          onChangeProject={onChangeProject}
        />
      </div>
    );
  }

  if (selected.kind === 'route') {
    const route = project.routes.find((r) => r.id === selected.id);
    if (!route) {
      return (
        <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
          <AlertTriangle className="h-4 w-4 text-[var(--warning)]" />
          未找到该分流，可能已被删除。
        </div>
      );
    }
    return (
      <div className="p-3.5">
        <RouteInspector
          key={route.id}
          project={project}
          route={route}
          protectDelete={draftMain?.routes.some(r => r.id === route.id)}
          onSelect={onSelect}
          onChangeProject={onChangeProject}
          onUndo={onUndo}
          onOpenRuleSetBrowser={onOpenRuleSetBrowser}
          onRefreshRuleSet={onRefreshRuleSet}
          onSplitRoute={onSplitRoute}
        />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
      <Link2 className="h-4 w-4" />
      不支持的对象类型
    </div>
  );
};
