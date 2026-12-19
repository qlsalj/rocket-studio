import { undoChangedMessage } from '@/lib/display';
import { builtinLineLabels, displayNotice } from './displayLabels';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  DragEndEvent,
  DragOverEvent,
  DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { diffOverview } from '../../shared/analysis/overviewChanges';
import { onAgentEdit } from '../lib/agentActivity';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  Eye,
  EyeOff,
  FileCode2,
  Globe,
  GripVertical,
  Info,
  Layers,
  Link2,
  Plus,
  Search,
  Server,
  Shield,
  Sparkles,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import {
  analyzeRoutes,
  isRuleTypeSupportedByTarget,
  sameExitRef,
  type AnalysisIssue,
  type AnalysisResult,
} from '../../shared/analysis/index';
import { catalogToRuleSetEntry } from '../../shared/compile/rulesets';
import { GITHUB_RULESET_CATALOG } from '../../shared/github-catalog';
import { defaultPolicyTypeForCategory } from '../../shared/model/defaults';
import {
  deleteRoute,
  detachRouteException,
  removeExceptionMatch,
  reorderRoutes,
  setRouteExits,
  updateRoute,
  upsertRuleSetEntry,
} from '../../shared/model/ops';
import type {
  CompileTarget,
  ExitRef,
  ModelIssue,
  Policy,
  PolicyMember,
  PolicyType,
  Project,
  Route,
  RouteMatch,
  RuleType,
} from '../../shared/model/types';
import {
  isValidDomain,
  isValidIpv4,
  isValidIpv4Cidr,
  isValidIpv6,
  isValidIpv6Cidr,
} from '../../shared/shadowrocket-spec';
import { showToast, showUndoToast } from '../lib/projectStore';
import type { SelectedObject } from './types';
import { isInfoNodeName } from '@shared/shadowrocket-spec';

export interface RoutesViewProps {
  project: Project;
  previewTarget: CompileTarget;
  analysis: AnalysisResult | null;
  modelIssues: ModelIssue[];
  selected: SelectedObject;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project, label?: string) => Project | null | void;
  onOpenAddRoute: () => void;
  onOpenRuleSetBrowser: (ruleSetId: string, routeId?: string) => void;
  onOpenConflictDetail: (routeId: string) => void;
}

// ---------- Mode metadata (Section 4.6 & 13.5) ----------

const MODE_OPTIONS: Array<{
  type: Exclude<PolicyType, 'random'>;
  label: string;
  desc: string;
}> = [
  {
    type: 'select',
    label: '手动选择',
    desc: '在客户端手动选择线路。',
  },
  {
    type: 'url-test',
    label: '自动测速',
    desc: '优先低延迟，差值不超过 50 毫秒时沿用当前线路。',
  },
  {
    type: 'fallback',
    label: '故障转移（按顺序）',
    desc: '首项主用，连接失败时按顺序切换。',
  },
  {
    type: 'load-balance',
    label: '负载均衡',
    desc: '将请求分散到多条线路。',
  },
];

function getCategoryModeExplanation(category?: string): string {
  const rec = defaultPolicyTypeForCategory(category);
  if (rec === 'fallback') {
    return '默认仅在连接失败时切换线路。';
  }
  if (rec === 'select') {
    return '流媒体默认手动选择，方便固定播放地区。';
  }
  return '延迟相差 50 毫秒以内时，尽量沿用当前线路。';
}

function inferRouteCategory(project: Project, route?: Route): string | undefined {
  if (!route) return undefined;
  for (const m of route.matches) {
    if (m.kind === 'ruleset') {
      const rs = project.settings.ruleSets.find((item) => item.id === m.ruleSetId);
      if (rs?.category) return rs.category;
    }
  }
  return undefined;
}

// ---------- ExitRef helpers ----------

type ExitOptionGroup = 'chains' | 'policies' | 'builtin' | 'nodes';

interface ExitOption {
  key: string;
  group: ExitOptionGroup;
  label: string;
  sublabel?: string;
  ref: ExitRef;
}

function exitRefKey(ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return `builtin:${ref.name}`;
    case 'policy':
      return `policy:${ref.policyId}`;
    case 'chain':
      return `chain:${ref.chainId}`;
    case 'node':
      return ref.node.kind === 'sub'
        ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
        : `node:manual:${ref.node.manualNodeId}`;
  }
}

function policyMemberToExitRef(member: PolicyMember): ExitRef | null {
  switch (member.kind) {
    case 'builtin':
      return { kind: 'builtin', name: member.name };
    case 'policy':
      return { kind: 'policy', policyId: member.policyId };
    case 'chain':
      return { kind: 'chain', chainId: member.chainId };
    case 'node':
      return { kind: 'node', node: member.node };
    case 'filter':
      return null;
  }
}

function formatExitRef(project: Project, ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return builtinLineLabels[ref.name];
    case 'chain': {
      const c = project.chains.find((item) => item.id === ref.chainId);
      return c ? c.name : '未知线路';
    }
    case 'policy': {
      const p = project.policies.find((item) => item.id === ref.policyId);
      return p ? p.name : '未知线路';
    }
    case 'node': {
      const node = ref.node;
      if (node.kind === 'sub') {
        return node.nodeName;
      }
      const m = project.manualNodes.find((item) => item.id === node.manualNodeId);
      return m ? m.name : '手动节点';
    }
  }
}

function formatExitRefShort(project: Project, ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return builtinLineLabels[ref.name];
    case 'chain':
      return project.chains.find((item) => item.id === ref.chainId)?.name ?? '未知线路';
    case 'policy':
      return project.policies.find((item) => item.id === ref.policyId)?.name ?? '未知线路';
    case 'node': {
      const node = ref.node;
      if (node.kind === 'sub') return node.nodeName;
      return project.manualNodes.find((item) => item.id === node.manualNodeId)?.name ?? '手动节点';
    }
  }
}

function buildExitOptions(project: Project, excludePolicyId?: string): ExitOption[] {
  const options: ExitOption[] = [];

  for (const c of project.chains) {
    const landing = c.landing;
    const landingLabel =
      landing.kind === 'sub'
        ? landing.nodeName
        : project.manualNodes.find((n) => n.id === landing.manualNodeId)?.name ?? '手动节点';
    const viaLabel = formatExitRefShort(project, c.via);
    options.push({
      key: `chain:${c.id}`,
      group: 'chains',
      label: c.name,
      sublabel: `${viaLabel} → ${landingLabel}`,
      ref: { kind: 'chain', chainId: c.id },
    });
  }

  for (const p of project.policies) {
    if (p.autoForRouteId) continue;
    if (excludePolicyId && p.id === excludePolicyId) continue;
    options.push({
      key: `policy:${p.id}`,
      group: 'policies',
      label: p.name,
      sublabel: `${POLICY_TYPE_LABEL[p.type]}（${p.type}）`,
      ref: { kind: 'policy', policyId: p.id },
    });
  }

  options.push(
    {
      key: 'builtin:DIRECT',
      group: 'builtin',
      label: builtinLineLabels.DIRECT,
      ref: { kind: 'builtin', name: 'DIRECT' },
    },
    {
      key: 'builtin:REJECT',
      group: 'builtin',
      label: builtinLineLabels.REJECT,
      ref: { kind: 'builtin', name: 'REJECT' },
    },
    {
      key: 'builtin:PROXY',
      group: 'builtin',
      label: builtinLineLabels.PROXY,
      ref: { kind: 'builtin', name: 'PROXY' },
    },
  );

  for (const sub of project.subscriptions) {
    const nodes = (sub.cache?.nodes ?? []).filter((n) => !isInfoNodeName(n.name));
    for (const node of nodes) {
      options.push({
        key: `node:sub:${sub.id}:${node.name}`,
        group: 'nodes',
        label: node.name,
        sublabel: sub.name,
        ref: { kind: 'node', node: { kind: 'sub', subscriptionId: sub.id, nodeName: node.name } },
      });
    }
  }

  for (const mn of project.manualNodes) {
    options.push({
      key: `node:manual:${mn.id}`,
      group: 'nodes',
      label: mn.name,
      sublabel: '手动节点',
      ref: { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } },
    });
  }

  return options;
}

export function resolveRouteExits(
  project: Project,
  routeId: string,
  target: ExitRef,
): { exits: ExitRef[]; autoPolicy?: Policy } {
  if (target.kind === 'policy') {
    const p = project.policies.find((item) => item.id === target.policyId);
    if (p && p.autoForRouteId === routeId) {
      const exits = p.members
        .map(policyMemberToExitRef)
        .filter((x): x is ExitRef => x !== null);
      if (exits.length >= 2) {
        return { exits, autoPolicy: p };
      }
    }
  }
  return { exits: [target] };
}

function ExitKindIcon({ kind, name }: { kind: ExitRef['kind']; name?: string }) {
  if (kind === 'chain') return <Link2 className="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />;
  if (kind === 'policy') return <Layers className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />;
  if (kind === 'builtin') {
    if (name === 'REJECT') return <Shield className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />;
    if (name === 'PROXY') return <Server className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />;
    return <Globe className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  return <Server className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />;
}

// ---------- Searchable Multi-Exit Dropdown (Keyboard accessible) ----------

interface ExitMultiDropdownProps {
  project: Project;
  exits: ExitRef[];
  allowMulti?: boolean;
  compact?: boolean;
  onChangeExits: (nextExits: ExitRef[]) => void;
}

const GROUP_LABELS: Record<ExitOptionGroup, string> = {
  chains: '中转线路',
  policies: '组合线路',
  builtin: '内置',
  nodes: '节点',
};

export const ExitMultiDropdown: React.FC<ExitMultiDropdownProps> = ({
  project,
  exits,
  allowMulti = true,
  compact = false,
  onChangeExits,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const allOptions = useMemo(() => buildExitOptions(project), [project]);

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allOptions;
    return allOptions.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.sublabel && opt.sublabel.toLowerCase().includes(q)) ||
        GROUP_LABELS[opt.group].includes(q),
    );
  }, [allOptions, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [open]);

  const isSelected = useCallback(
    (ref: ExitRef) => exits.some((e) => sameExitRef(e, ref)),
    [exits],
  );

  const toggleMulti = useCallback(
    (ref: ExitRef) => {
      const exists = exits.some((e) => sameExitRef(e, ref));
      if (exists) {
        if (exits.length <= 1) return;
        onChangeExits(exits.filter((e) => !sameExitRef(e, ref)));
      } else {
        onChangeExits([...exits, ref]);
      }
    },
    [exits, onChangeExits],
  );

  const selectSingle = useCallback(
    (ref: ExitRef) => {
      onChangeExits([ref]);
      setOpen(false);
    },
    [onChangeExits],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((prev) => (filteredOptions.length === 0 ? 0 : (prev + 1) % filteredOptions.length));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((prev) =>
        filteredOptions.length === 0
          ? 0
          : (prev - 1 + filteredOptions.length) % filteredOptions.length,
      );
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const opt = filteredOptions[activeIdx];
      if (!opt) return;
      if (allowMulti && (e.metaKey || e.ctrlKey || exits.length > 1)) {
        toggleMulti(opt.ref);
      } else {
        selectSingle(opt.ref);
      }
    }
  };

  const primary = exits[0];
  const triggerLabel =
    exits.length > 1
      ? `${formatExitRefShort(project, primary)} +${exits.length - 1}`
      : primary
        ? formatExitRefShort(project, primary)
        : '选择线路';

  const grouped = useMemo(() => {
    const order: ExitOptionGroup[] = ['chains', 'policies', 'builtin', 'nodes'];
    const map = new Map<ExitOptionGroup, Array<{ option: ExitOption; flatIndex: number }>>();
    filteredOptions.forEach((option, flatIndex) => {
      const list = map.get(option.group) ?? [];
      list.push({ option, flatIndex });
      map.set(option.group, list);
    });
    return order
      .map((group) => ({ group, items: map.get(group) ?? [] }))
      .filter((g) => g.items.length > 0);
  }, [filteredOptions]);

  return (
    <div
      ref={containerRef}
      className="relative"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--accent)] text-[var(--text-primary)] transition-colors ${
          compact ? 'px-2 py-0.5 text-xs' : 'px-2.5 py-1 text-xs font-medium'
        }`}
        title={exits.map((e) => formatExitRef(project, e)).join(' → ')}
      >
        {primary && (
          <ExitKindIcon
            kind={primary.kind}
            name={primary.kind === 'builtin' ? primary.name : undefined}
          />
        )}
        <span className="max-w-[160px] truncate">{triggerLabel}</span>
        <ChevronDown className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
      </button>

      {open && (
        <div
          className="absolute right-0 mt-1.5 w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xl z-40 overflow-hidden"
          onKeyDown={handleKeyDown}
        >
          <div className="p-2 border-b border-[var(--border-subtle)] flex items-center gap-1.5">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索线路或节点…"
              className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {allowMulti && (
            <div className="px-2.5 py-1 bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)] flex items-center justify-between">
              <span>点击名称单选，勾选方框多选</span>
              {exits.length > 1 && (
                <span className="text-[var(--accent)] font-medium">已选 {exits.length}</span>
              )}
            </div>
          )}

          <div className="max-h-64 overflow-y-auto py-1">
            {grouped.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-[var(--text-muted)]">
                没有匹配的线路
              </div>
            ) : (
              grouped.map(({ group, items }) => (
                <div key={group} className="mb-1 last:mb-0">
                  <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {GROUP_LABELS[group]}
                  </div>
                  {items.map(({ option, flatIndex }) => {
                    const checked = isSelected(option.ref);
                    const highlighted = flatIndex === activeIdx;
                    return (
                      <div
                        key={option.key}
                        onMouseEnter={() => setActiveIdx(flatIndex)}
                        className={`flex items-center gap-2 px-2.5 py-1.5 text-xs cursor-pointer transition-colors ${
                          highlighted ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'
                        }`}
                      >
                        {allowMulti && (
                          <button
                            type="button"
                            aria-label={`多选 ${option.label}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleMulti(option.ref);
                            }}
                            className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                              checked
                                ? 'bg-[var(--accent)] border-[var(--accent)] text-white'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)]'
                            }`}
                          >
                            {checked && <Check className="w-2.5 h-2.5" />}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (allowMulti && exits.length > 1) {
                              toggleMulti(option.ref);
                            } else {
                              selectSingle(option.ref);
                            }
                          }}
                          className="flex-1 min-w-0 flex items-center gap-1.5 text-left"
                        >
                          <ExitKindIcon
                            kind={option.ref.kind}
                            name={option.ref.kind === 'builtin' ? option.ref.name : undefined}
                          />
                          <span className="truncate text-[var(--text-primary)] font-medium">
                            {option.label}
                          </span>
                          {option.sublabel && (
                            <span className="truncate text-[11px] text-[var(--text-muted)] ml-auto">
                              {option.sublabel}
                            </span>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ---------- Multi-Exit Mode & Reorderable Chips Bar (Section 4.6) ----------

interface MultiExitBarProps {
  project: Project;
  route?: Route;
  routeId: string;
  exits: ExitRef[];
  autoPolicy: Policy;
  onChangeExits: (nextExits: ExitRef[], nextType?: PolicyType) => void;
}

const MultiExitBar: React.FC<MultiExitBarProps> = ({
  project,
  route,
  exits,
  autoPolicy,
  onChangeExits,
}) => {
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const category = useMemo(() => inferRouteCategory(project, route), [project, route]);
  const explanation = getCategoryModeExplanation(category);

  const currentType: Exclude<PolicyType, 'random'> =
    autoPolicy.type === 'random' ? 'load-balance' : autoPolicy.type;

  const moveChip = (from: number, to: number) => {
    if (to < 0 || to >= exits.length || from === to) return;
    const next = [...exits];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChangeExits(next, currentType);
  };

  const removeChip = (idx: number) => {
    if (exits.length <= 1) return;
    const next = exits.filter((_, i) => i !== idx);
    onChangeExits(next, next.length > 1 ? currentType : undefined);
  };

  const currentModeInfo = MODE_OPTIONS.find((m) => m.type === currentType);

  return (
    <div
      className="mt-2.5 pt-2.5 border-t border-[var(--border-subtle)] space-y-2"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-[var(--text-muted)] shrink-0">方式：</span>
        <select
          value={currentType}
          onChange={(e) => onChangeExits(exits, e.target.value as PolicyType)}
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
          title={currentModeInfo?.desc}
        >
          {MODE_OPTIONS.map((m) => (
            <option key={m.type} value={m.type}>
              {m.label}
            </option>
          ))}
        </select>
        <span className="text-[11px] text-[var(--text-muted)] leading-snug">
          {currentModeInfo?.desc ?? explanation}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {exits.map((ex, idx) => {
          const roleTag =
            currentType === 'fallback'
              ? idx === 0
                ? '主用'
                : `备用 ${idx}`
              : `#${idx + 1}`;
          return (
            <div
              key={`${exitRefKey(ex)}-${idx}`}
              draggable
              onDragStart={() => setDragIdx(idx)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (dragIdx !== null && dragIdx !== idx) {
                  moveChip(dragIdx, idx);
                }
                setDragIdx(null);
              }}
              onDragEnd={() => setDragIdx(null)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-xs cursor-grab active:cursor-grabbing"
              title="拖动或点击箭头调整顺序（故障转移按此顺序）"
            >
              <span className="text-[10px] font-medium text-[var(--text-muted)]">{roleTag}</span>
              <span className="font-medium text-[var(--text-primary)]">
                {formatExitRefShort(project, ex)}
              </span>
              {idx > 0 && (
                <button
                  type="button"
                  onClick={() => moveChip(idx, idx - 1)}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  title="前移"
                >
                  <ChevronLeft className="w-3 h-3" />
                </button>
              )}
              {idx < exits.length - 1 && (
                <button
                  type="button"
                  onClick={() => moveChip(idx, idx + 1)}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  title="后移"
                >
                  <ChevronRight className="w-3 h-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => removeChip(idx)}
                className="text-[var(--text-muted)] hover:text-[var(--danger)] ml-0.5"
                title="移除此线路"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
      </div>

      {category && (
        <div className="text-[11px] text-[var(--text-muted)] flex items-center gap-1">
          <Info className="w-3 h-3 shrink-0" />
          <span>{explanation}</span>
        </div>
      )}
    </div>
  );
};

// ---------- Inline "+ 添加" Match Popover ----------

function quickParseInputMatch(raw: string): RouteMatch | null {
  const v = raw.trim();
  if (!v) return null;
  const lower = v.toLowerCase();
  if (lower === 'preset:lan' || lower === 'lan' || v === '局域网') {
    return { kind: 'preset', preset: 'lan' };
  }
  if (lower === 'preset:cn' || lower === 'cn' || v === '国内') {
    return { kind: 'preset', preset: 'cn' };
  }
  if (v.includes(',')) {
    const parts = v.split(',').map((s) => s.trim());
    if (parts.length >= 2 && parts[0] && parts[1]) {
      const validTypes: Set<string> = new Set([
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
      const t = parts[0].toUpperCase();
      if (validTypes.has(t)) {
        return {
          kind: 'rule',
          type: t as RuleType,
          value: parts[1],
          noResolve: parts.slice(2).some((x) => x.toLowerCase() === 'no-resolve'),
        };
      }
    }
  }
  if (isValidIpv6Cidr(v)) return { kind: 'rule', type: 'IP-CIDR6', value: v, noResolve: true };
  if (isValidIpv6(v)) return { kind: 'rule', type: 'IP-CIDR6', value: `${v}/128`, noResolve: true };
  if (isValidIpv4Cidr(v)) return { kind: 'rule', type: 'IP-CIDR', value: v, noResolve: true };
  if (isValidIpv4(v)) return { kind: 'rule', type: 'IP-CIDR', value: `${v}/32`, noResolve: true };
  const stripped = v.replace(/^\*\./, '').replace(/^\./, '');
  if (isValidDomain(stripped)) {
    const labels = stripped.split('.');
    return {
      kind: 'rule',
      type: v.startsWith('.') || v.startsWith('*.') || labels.length <= 2 ? 'DOMAIN-SUFFIX' : 'DOMAIN',
      value: stripped.toLowerCase(),
    };
  }
  return null;
}

interface QuickAddMatchPopoverProps {
  project: Project;
  onAddMatch: (match: RouteMatch, ensureCatalogId?: string) => void;
}

const QuickAddMatchPopover: React.FC<QuickAddMatchPopoverProps> = ({ project, onAddMatch }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onOutside = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [open]);

  const candidates = useMemo(() => {
    const list: Array<{
      id: string;
      label: string;
      badge: string;
      match: RouteMatch;
      catalogId?: string;
    }> = [];
    const q = query.trim().toLowerCase();

    const parsed = quickParseInputMatch(query);
    if (parsed) {
      const label =
        parsed.kind === 'preset'
          ? parsed.preset === 'lan'
            ? '预设：局域网 (LAN)'
            : '预设：国内 (CN)'
          : parsed.kind === 'rule'
            ? `${parsed.type}, ${parsed.value}`
            : '';
      list.push({ id: '__custom__', label, badge: '添加规则', match: parsed });
    }

    if (!q || '局域网 lan'.includes(q)) {
      list.push({
        id: 'preset:lan',
        label: '局域网直连',
        badge: '预设',
        match: { kind: 'preset', preset: 'lan' },
      });
    }
    if (!q || '国内 中国 cn'.includes(q)) {
      list.push({
        id: 'preset:cn',
        label: '国内直连',
        badge: '预设',
        match: { kind: 'preset', preset: 'cn' },
      });
    }

    const seenIds = new Set<string>();
    for (const rs of project.settings.ruleSets) {
      if (
        !q ||
        rs.name.toLowerCase().includes(q) ||
        (rs.category && rs.category.toLowerCase().includes(q))
      ) {
        seenIds.add(rs.id);
        list.push({
          id: `rs:${rs.id}`,
          label: rs.name,
          badge: '已添加',
          match: { kind: 'ruleset', ruleSetId: rs.id },
        });
      }
    }

    for (const cat of GITHUB_RULESET_CATALOG) {
      if (seenIds.has(cat.id)) continue;
      if (
        !q ||
        cat.name.toLowerCase().includes(q) ||
        cat.category.toLowerCase().includes(q) ||
        cat.description.toLowerCase().includes(q)
      ) {
        list.push({
          id: `cat:${cat.id}`,
          label: cat.name,
          badge: cat.category,
          match: { kind: 'ruleset', ruleSetId: cat.id },
          catalogId: cat.id,
        });
      }
    }

    return list.slice(0, 12);
  }, [project.settings.ruleSets, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, open]);

  const commit = (idx: number) => {
    const item = candidates[idx];
    if (!item) return;
    onAddMatch(item.match, item.catalogId);
    setQuery('');
    setOpen(false);
  };

  return (
    <div
      ref={popRef}
      className="relative inline-block"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 rounded-md border border-dashed border-[var(--border-subtle)] hover:border-[var(--accent)] px-2 py-0.5 text-xs text-[var(--text-muted)] hover:text-[var(--accent)] transition-colors"
      >
        <Plus className="w-3 h-3" />
        <span>添加</span>
      </button>

      {open && (
        <div
          className="absolute left-0 mt-1.5 w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xl z-40 overflow-hidden"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setOpen(false);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIdx((i) => (candidates.length ? (i + 1) % candidates.length : 0));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIdx((i) =>
                candidates.length ? (i - 1 + candidates.length) % candidates.length : 0,
              );
            } else if (e.key === 'Enter') {
              e.preventDefault();
              commit(activeIdx);
            }
          }}
        >
          <div className="p-2 border-b border-[var(--border-subtle)] flex items-center gap-1.5">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索规则集，或输入域名、IP、网段…"
              className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
          </div>
          <div className="max-h-56 overflow-y-auto py-1">
            {candidates.length === 0 ? (
              <div className="px-3 py-3 text-xs text-[var(--text-muted)] text-center">
                输入域名、IP、网段，或搜索规则集
              </div>
            ) : (
              candidates.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => commit(idx)}
                  className={`w-full px-2.5 py-1.5 text-left text-xs flex items-center justify-between gap-2 transition-colors ${
                    idx === activeIdx ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <span className="truncate text-[var(--text-primary)]">{item.label}</span>
                  <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    {item.badge}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ---------- Live Drag Conflict Delta Calculation ----------

interface RouteDragDelta {
  added: number;
  removed: number;
}

function computeDragDeltas(
  project: Project,
  simulated: Project,
  previewTarget: CompileTarget,
  analysis: AnalysisResult | null,
): Record<string, RouteDragDelta> {
  const deltas: Record<string, RouteDragDelta> = {};
  const addDelta = (routeId: string, added: number, removed: number) => {
    const cur = deltas[routeId] ?? { added: 0, removed: 0 };
    deltas[routeId] = { added: cur.added + added, removed: cur.removed + removed };
  };

  // 1. Exact fast delta for inline rules & presets via synchronous analyzeRoutes without ruleset cache
  const baseInline = analyzeRoutes(project, previewTarget, {}, { recordEntryStatuses: false });
  const simInline = analyzeRoutes(simulated, previewTarget, {}, { recordEntryStatuses: false });

  const inlinePairCount = (res: AnalysisResult): Map<string, number> => {
    const m = new Map<string, number>();
    for (const ov of res.overlaps) {
      if (ov.isException || ov.sameDefault || ov.accepted || ov.fullCount <= 0) continue;
      m.set(`${ov.earlierRouteId}->${ov.lowerRouteId}`, ov.fullCount);
    }
    return m;
  };

  const baseInlinePairs = inlinePairCount(baseInline);
  const simInlinePairs = inlinePairCount(simInline);

  const inlineRouteTotals = (pairs: Map<string, number>): Map<string, number> => {
    const m = new Map<string, number>();
    for (const [k, cnt] of pairs.entries()) {
      const lowerId = k.split('->')[1];
      m.set(lowerId, (m.get(lowerId) ?? 0) + cnt);
    }
    return m;
  };

  const baseInlineByRoute = inlineRouteTotals(baseInlinePairs);
  const simInlineByRoute = inlineRouteTotals(simInlinePairs);

  const allIds = new Set<string>([
    ...baseInlineByRoute.keys(),
    ...simInlineByRoute.keys(),
  ]);
  for (const id of allIds) {
    const diff = (simInlineByRoute.get(id) ?? 0) - (baseInlineByRoute.get(id) ?? 0);
    if (diff > 0) addDelta(id, diff, 0);
    if (diff < 0) addDelta(id, 0, -diff);
  }

  // 2. Estimate rule-set overlap reversals from existing full analysis.overlaps
  if (analysis) {
    const simPos = new Map<string, number>();
    simulated.routes.forEach((r, idx) => simPos.set(r.id, idx));

    for (const ov of analysis.overlaps) {
      if (ov.isException || ov.sameDefault || ov.accepted || ov.fullCount <= 0) continue;
      // Subtract inline portion already accounted for above
      const inlinePortion = baseInlinePairs.get(`${ov.earlierRouteId}->${ov.lowerRouteId}`) ?? 0;
      const ruleSetPortion = Math.max(0, ov.fullCount - inlinePortion);
      if (ruleSetPortion === 0) continue;

      const newEarlierPos = simPos.get(ov.earlierRouteId);
      const newLowerPos = simPos.get(ov.lowerRouteId);
      if (newEarlierPos === undefined || newLowerPos === undefined) continue;

      // Relative order reversed: previously `earlier` shadowed `lower`, now `lower` is above `earlier`
      if (newLowerPos < newEarlierPos) {
        addDelta(ov.lowerRouteId, 0, ruleSetPortion);
        // Estimate reverse shadowing when both routes share overlap
        addDelta(ov.earlierRouteId, ruleSetPortion, 0);
      }
    }
  }

  // Filter out zero entries
  for (const id of Object.keys(deltas)) {
    if (deltas[id].added === 0 && deltas[id].removed === 0) {
      delete deltas[id];
    }
  }
  return deltas;
}

// ---------- Match Chip Helper ----------

/** Short label for a rule type shown before its value, e.g. "后缀 github.io". */
function shortRuleType(type: string): string {
  switch (type.toUpperCase()) {
    case 'DOMAIN':
      return '域名';
    case 'DOMAIN-SUFFIX':
      return '后缀';
    case 'DOMAIN-KEYWORD':
      return '关键词';
    case 'IP-CIDR':
    case 'IP-CIDR6':
      return 'IP';
    case 'GEOIP':
      return 'GeoIP';
    default:
      return type;
  }
}

function getMatchTargetOnlyBadge(
  project: Project,
  match: RouteMatch,
): '仅 Mihomo' | '仅 Shadowrocket' | null {
  if (match.kind === 'raw') {
    return match.target === 'mihomo' ? '仅 Mihomo' : '仅 Shadowrocket';
  }
  if (match.kind === 'ruleset') {
    const rs = project.settings.ruleSets.find((item) => item.id === match.ruleSetId);
    if (!rs) return null;
    const hasSr = Boolean(rs.shadowrocketUrl);
    const hasMh = Boolean(rs.mihomo?.url);
    // A Shadowrocket .list without a Mihomo URL is still usable by Mihomo
    // (referenced as a text rule-provider), so only flag the reverse case.
    if (hasMh && !hasSr) return '仅 Mihomo';
    return null;
  }
  if (match.kind === 'rule') {
    const t = match.type.toUpperCase();
    const sr = isRuleTypeSupportedByTarget(t, 'shadowrocket');
    const mh = isRuleTypeSupportedByTarget(t, 'mihomo');
    if (mh && !sr) return '仅 Mihomo';
    if (sr && !mh) return '仅 Shadowrocket';
  }
  return null;
}

function formatMatchText(project: Project, match: RouteMatch): string {
  switch (match.kind) {
    case 'ruleset': {
      const rs = project.settings.ruleSets.find((item) => item.id === match.ruleSetId);
      return rs ? rs.name : match.ruleSetId;
    }
    case 'rule':
      return `${match.type} ${match.value}`;
    case 'preset':
      return match.preset === 'lan' ? '局域网' : '国内';
    case 'raw':
      return match.line;
  }
}

// ---------- Sortable Route Card ----------

interface SortableRouteCardProps {
  project: Project;
  route: Route;
  exceptions: Route[];
  previewTarget: CompileTarget;
  analysis: AnalysisResult | null;
  routeModelIssues: ModelIssue[];
  routeAnalysisIssues: AnalysisIssue[];
  dragDelta?: RouteDragDelta;
  isSelected: boolean;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project, label?: string) => Project | null | void;
  onOpenRuleSetBrowser: (ruleSetId: string, routeId?: string) => void;
  onOpenConflictDetail: (routeId: string) => void;
  agentFlash?: number; // an agent just changed this route (or one of its exceptions): restarts the flash
}

const SortableRouteCard: React.FC<SortableRouteCardProps> = ({
  project,
  route,
  exceptions,
  previewTarget,
  analysis,
  routeModelIssues,
  routeAnalysisIssues,
  dragDelta,
  isSelected,
  onSelect,
  onChangeProject,
  onOpenRuleSetBrowser,
  onOpenConflictDetail,
  agentFlash,
}) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: route.id,
  });

  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(route.name);
  const [expandedExceptions, setExpandedExceptions] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setDraftName(route.name);
  }, [route.name]);

  const { exits, autoPolicy } = useMemo(
    () => resolveRouteExits(project, route.id, route.target),
    [project, route.id, route.target],
  );

  // Conflict badge summary
  const conflictSummary = useMemo(() => {
    const unreachable = routeAnalysisIssues.find((i) => i.code === 'ROUTE_UNREACHABLE');
    if (unreachable) {
      return {
        kind: 'error' as const,
        label: '⚠ 所有规则都被上方分流先匹配',
        tooltip: unreachable.message,
      };
    }
    const activeShadowed = routeAnalysisIssues.filter(
      (i) => i.code === 'RULE_SHADOWED' && i.severity === 'warning' && !i.accepted,
    );
    if (activeShadowed.length > 0) {
      const top = activeShadowed[0];
      const total = activeShadowed.reduce((sum, item) => sum + (item.fullCount ?? 0), 0);
      const extra = activeShadowed.length > 1 ? ` 等 ${activeShadowed.length} 处` : '';
      return {
        kind: 'warning' as const,
        label: `⚠ ${total} 条被「${top.byRouteName ?? '上方分流'}」先匹配${extra}`,
        tooltip: activeShadowed.map((i) => displayNotice(i.message)).join('\n'),
      };
    }
    const acceptedShadowed = routeAnalysisIssues.filter(
      (i) => i.code === 'RULE_SHADOWED' && i.accepted,
    );
    if (acceptedShadowed.length > 0) {
      return {
        kind: 'accepted' as const,
        label: '有意为之',
        tooltip: acceptedShadowed.map((i) => displayNotice(i.message)).join('\n'),
      };
    }
    const partial = routeAnalysisIssues.filter((i) => i.code === 'RULE_PARTIAL_OVERLAP');
    if (partial.length > 0) {
      const total = partial.reduce((sum, item) => sum + (item.partialCount ?? 0), 0);
      return {
        kind: 'info' as const,
        label: `部分重叠 ${total}`,
        tooltip: partial.map((i) => displayNotice(i.message)).join('\n'),
      };
    }
    return null;
  }, [routeAnalysisIssues]);

  const allIssues = useMemo(
    () => [...routeModelIssues, ...routeAnalysisIssues],
    [routeModelIssues, routeAnalysisIssues],
  );
  const hasError = allIssues.some((i) => i.severity === 'error');
  const hasWarning = allIssues.some((i) => i.severity === 'warning');
  const issueTooltip = allIssues.map((i) => displayNotice(i.message)).join('\n');

  // Only real errors get a coloured edge; warnings already show as a badge.
  const leftBorderClass = hasError ? 'border-l-2 border-l-[var(--danger)]' : '';
  void hasWarning;

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 30 : undefined,
    opacity: isDragging ? 0.85 : route.enabled ? 1 : 0.58,
  };

  const handleDeleteRoute = (e: React.MouseEvent) => {
    e.stopPropagation();
    let beforeSnapshot: Project | null = null;
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      return deleteRoute(p, route.id, true).project;
    }, `删除分流「${route.name}」`);
    const afterSnapshot = committed ?? null;
    showUndoToast(`已删除分流「${route.name}」`, () => {
      let blocked = false;
      onChangeProject((cur) => {
        if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
        if (afterSnapshot && cur !== afterSnapshot) {
          blocked = true;
          return cur;
        }
        return beforeSnapshot;
      }, '撤销删除分流');
      if (blocked) {
        showToast({ message: undoChangedMessage(), variant: 'info' });
      }
    });
  };

  const handleRemoveMatch = (matchIdx: number) => {
    onChangeProject((p) => {
      const cur = p.routes.find((r) => r.id === route.id);
      if (!cur) return p;
      return updateRoute(p, route.id, {
        matches: cur.matches.filter((_, idx) => idx !== matchIdx),
      });
    }, '移除匹配条件');
  };

  const handleAddMatch = (match: RouteMatch, catalogId?: string) => {
    onChangeProject((p) => {
      let next = p;
      if (catalogId && !next.settings.ruleSets.some((rs) => rs.id === catalogId)) {
        const cat = GITHUB_RULESET_CATALOG.find((c) => c.id === catalogId);
        if (cat) {
          const entry = catalogToRuleSetEntry(
            cat,
            next.settings.ruleSets.map((r) => r.name),
          );
          next = upsertRuleSetEntry(next, entry);
        }
      }
      const cur = next.routes.find((r) => r.id === route.id);
      if (!cur) return next;
      return updateRoute(next, route.id, { matches: [...cur.matches, match] });
    }, '添加匹配条件');
  };

  const commitName = () => {
    setEditingName(false);
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== route.name) {
      onChangeProject((p) => updateRoute(p, route.id, { name: trimmed }), '重命名分流');
    } else {
      setDraftName(route.name);
    }
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={() => onSelect({ kind: 'route', id: route.id })}
      title={issueTooltip || undefined}
      className={`group relative rounded-lg border bg-[var(--bg-surface)] px-3 py-2.5 transition-colors ${leftBorderClass} ${
        isSelected
          ? 'border-[var(--accent)]'
          : 'border-[var(--border-subtle)] hover:border-[var(--text-muted)]/40'
      } ${isDragging ? 'shadow-lg' : ''}`}
      data-route-id={route.id}
    >
      {agentFlash ? (
        <div key={agentFlash} className="agent-ring" style={{ borderRadius: '0.5rem' }} aria-hidden />
      ) : null}
      {/* Top Row: drag handle, name, conflict badge, live delta, exit selector, actions */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          {...attributes}
          {...listeners}
          onClick={(e) => e.stopPropagation()}
          className="cursor-grab active:cursor-grabbing text-[var(--text-muted)] hover:text-[var(--text-primary)] p-0.5 -ml-1 rounded opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
          title="拖动调整优先级顺序"
          aria-label="拖动排序"
        >
          <GripVertical className="w-4 h-4" />
        </button>

        {/* Route Name */}
        <div className="min-w-0 max-w-[38%] shrink-0 flex items-center gap-2">
          {editingName ? (
            <input
              autoFocus
              value={draftName}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitName();
                if (e.key === 'Escape') {
                  setDraftName(route.name);
                  setEditingName(false);
                }
              }}
              className="rounded border border-[var(--accent)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-sm font-medium text-[var(--text-primary)] focus:outline-none w-48"
            />
          ) : (
            <button
              type="button"
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingName(true);
              }}
              className="text-sm font-medium text-[var(--text-primary)] truncate text-left"
              title="双击重命名"
            >
              {route.name}
            </button>
          )}

          {!route.enabled && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
              已停用
            </span>
          )}

          {/* Live Drag Conflict Delta Badge */}
          {dragDelta && (dragDelta.added > 0 || dragDelta.removed > 0) && (
            <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-mono font-semibold animate-pulse bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
              {dragDelta.added > 0 && (
                <span className="inline-flex items-center text-[var(--danger)]">
                  <ArrowUp className="w-2.5 h-2.5 mr-0.5" />+{dragDelta.added}
                </span>
              )}
              {dragDelta.added > 0 && dragDelta.removed > 0 && (
                <span className="text-[var(--text-muted)]">/</span>
              )}
              {dragDelta.removed > 0 && (
                <span className="inline-flex items-center text-[var(--success)]">
                  <ArrowDown className="w-2.5 h-2.5 mr-0.5" />−{dragDelta.removed}
                </span>
              )}
            </span>
          )}
        </div>

        {/* Match chips, inline with the name */}
        <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1">
        {route.matches.map((m, idx) => {
          const targetBadge = getMatchTargetOnlyBadge(project, m);
          const text = formatMatchText(project, m);

          if (m.kind === 'ruleset') {
            const rs = project.settings.ruleSets.find((item) => item.id === m.ruleSetId);
            const summary = analysis?.ruleSets[m.ruleSetId];
            const url =
              previewTarget === 'mihomo'
                ? rs?.mihomo?.url ?? rs?.shadowrocketUrl
                : rs?.shadowrocketUrl;
            const tooltipParts = [
              rs?.name ?? m.ruleSetId,
              summary && summary.totalLines > 0 ? `${summary.totalLines} 条规则` : null,
              url ? url : null,
              '点击打开规则集浏览器',
            ].filter(Boolean);

            return (
              <div
                key={`rs-${m.ruleSetId}-${idx}`}
                className="group/chip inline-flex max-w-full items-center whitespace-nowrap rounded-md bg-[var(--bg-subtle)] text-[var(--text-primary)] text-xs overflow-hidden"
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenRuleSetBrowser(m.ruleSetId, route.id);
                  }}
                  title={tooltipParts.join('\n')}
                  className="inline-flex items-center gap-1 py-0.5 px-2 group-hover/chip:pr-1 hover:underline"
                >
                  <FileCode2 className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                  <span>{text}</span>
                  {summary && summary.totalLines > 0 && (
                    <span className="text-[10px] text-[var(--text-muted)] font-mono">
                      {summary.totalLines}
                    </span>
                  )}
                  {targetBadge && (
                    <span className="text-[10px] px-1 rounded bg-[var(--bg-surface)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                      {targetBadge}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveMatch(idx);
                  }}
                  className="pr-1.5 py-0.5 text-[var(--text-muted)] hover:text-[var(--danger)] hidden group-hover/chip:inline-flex"
                  title="移除此规则集"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          }

          if (m.kind === 'preset') {
            return (
              <span
                key={`preset-${m.preset}-${idx}`}
                className="group/chip inline-flex max-w-full items-center whitespace-nowrap gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-xs text-[var(--text-primary)]"
              >
                <Sparkles className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                <span>{text}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveMatch(idx);
                  }}
                  className="text-[var(--text-muted)] hover:text-[var(--danger)] ml-0.5 hidden group-hover/chip:inline-flex"
                  title="移除预设"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          }

          return (
            <span
              key={`rule-${idx}`}
              className="group/chip inline-flex max-w-full items-center whitespace-nowrap gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-xs text-[var(--text-primary)]"
            >
              {m.kind === 'rule' ? (
                <>
                  <span className="text-[10px] text-[var(--text-muted)]">{shortRuleType(m.type)}</span>
                  <span className="truncate font-mono text-[11px] max-w-[260px]" title={m.value}>{m.value}</span>
                </>
              ) : (
                <span className="font-mono text-[11px]">{text}</span>
              )}
              {targetBadge && (
                <span className="text-[10px] px-1 rounded bg-[var(--bg-surface)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                  {targetBadge}
                </span>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemoveMatch(idx);
                }}
                className="text-[var(--text-muted)] hover:text-[var(--danger)] ml-0.5 hidden group-hover/chip:inline-flex"
                title="移除规则"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          );
        })}

        <span
          className={`transition-opacity ${isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'}`}
        >
          <QuickAddMatchPopover project={project} onAddMatch={handleAddMatch} />
        </span>
      </div>

        {/* Conflict Badge */}
        {conflictSummary && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenConflictDetail(route.id);
            }}
            title={conflictSummary.tooltip}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 shrink-0 ${
              conflictSummary.kind === 'error'
                ? 'bg-[var(--danger)]/15 text-[var(--danger)]'
                : conflictSummary.kind === 'warning'
                  ? 'bg-[var(--warning)]/15 text-[var(--warning)]'
                  : conflictSummary.kind === 'accepted'
                    ? 'bg-[var(--success)]/15 text-[var(--success)]'
                    : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
            }`}
          >
            {conflictSummary.kind === 'warning' || conflictSummary.kind === 'error' ? (
              <AlertTriangle className="w-3 h-3 shrink-0" />
            ) : conflictSummary.kind === 'accepted' ? (
              <Check className="w-3 h-3 shrink-0" />
            ) : null}
            <span className="max-w-[200px] truncate">{conflictSummary.label}</span>
          </button>
        )}

        {/* Exit Selector */}
        <ExitMultiDropdown
          project={project}
          exits={exits}
          allowMulti
          onChangeExits={(nextExits) =>
            onChangeProject(
              (p) => setRouteExits(p, route.id, nextExits, autoPolicy?.type),
              '修改分流线路',
            )
          }
        />

        {/* Quick enable/delete actions */}
        <div
          className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() =>
              onChangeProject(
                (p) => updateRoute(p, route.id, { enabled: !route.enabled }),
                route.enabled ? '停用分流' : '启用分流',
              )
            }
            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            title={route.enabled ? '停用此分流' : '启用此分流'}
          >
            {route.enabled ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleDeleteRoute}
            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-subtle)]"
            title="删除分流"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Multi-Exit Bar (Section 4.6) */}
      {autoPolicy && exits.length >= 2 && (
        <div className="pl-6">
          <MultiExitBar
            project={project}
            route={route}
            routeId={route.id}
            exits={exits}
            autoPolicy={autoPolicy}
            onChangeExits={(nextExits, nextType) =>
              onChangeProject(
                (p) => setRouteExits(p, route.id, nextExits, nextType),
                '更新多线路设置',
              )
            }
          />
        </div>
      )}

      {/* Nested Exceptions Area (Section 4.7 & 13.5) */}
      {exceptions.length > 0 && (
        <div
          className="mt-2.5 ml-6 pl-3 border-l-2 border-[var(--accent)]/40 space-y-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {exceptions.map((exc) => {
            const isExpanded = Boolean(expandedExceptions[exc.id]);
            const excExits = resolveRouteExits(project, exc.id, exc.target).exits;
            const staleIssues = (analysis?.issues ?? []).filter(
              (i) => i.code === 'EXCEPTION_STALE' && i.ref.kind === 'route' && i.ref.id === exc.id,
            );

            return (
              <div
                key={exc.id}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2.5 py-1.5"
              >
                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedExceptions((prev) => ({ ...prev, [exc.id]: !prev[exc.id] }))
                    }
                    className="inline-flex items-center gap-1 text-[var(--text-primary)] font-medium hover:text-[var(--accent)]"
                  >
                    <CornerDownRight className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                    <span>例外 {exc.matches.length} 条</span>
                    {isExpanded ? (
                      <ChevronDown className="w-3 h-3 text-[var(--text-muted)]" />
                    ) : (
                      <ChevronRight className="w-3 h-3 text-[var(--text-muted)]" />
                    )}
                  </button>

                  {staleIssues.length > 0 && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--warning)]/15 text-[var(--warning)]"
                      title={staleIssues.map((s) => displayNotice(s.message)).join('\n')}
                    >
                      规则集中已不再包含此条
                    </span>
                  )}

                  <span className="text-[var(--text-muted)] ml-auto">→</span>
                  <ExitMultiDropdown
                    project={project}
                    exits={excExits}
                    allowMulti={false}
                    compact
                    onChangeExits={(nextExits) =>
                      onChangeProject(
                        (p) => setRouteExits(p, exc.id, nextExits),
                        '修改例外线路',
                      )
                    }
                  />

                  <button
                    type="button"
                    onClick={() =>
                      onChangeProject(
                        (p) => detachRouteException(p, exc.id),
                        '将例外转为独立分流',
                      )
                    }
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
                    title="转为独立分流，保留规则和线路"
                  >
                    <Unlink className="w-3 h-3" />
                    <span>转为独立分流</span>
                  </button>
                </div>

                {isExpanded && (
                  <div className="mt-2 pt-1.5 border-t border-[var(--border-subtle)] flex flex-wrap gap-1.5">
                    {exc.matches.map((em, mIdx) => (
                      <span
                        key={`${exc.id}-m-${mIdx}`}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-mono text-[var(--text-primary)]"
                      >
                        <span>{formatMatchText(project, em)}</span>
                        <button
                          type="button"
                          onClick={() => {
                            let beforeSnapshot: Project | null = null;
                            const committed = onChangeProject((p) => {
                              beforeSnapshot = p;
                              return removeExceptionMatch(p, exc.id, mIdx);
                            }, '删除例外规则');
                            const afterSnapshot = committed ?? null;
                            showUndoToast('已移除例外条目', () => {
                              let blocked = false;
                              onChangeProject((cur) => {
                                if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
                                if (afterSnapshot && cur !== afterSnapshot) {
                                  blocked = true;
                                  return cur;
                                }
                                return beforeSnapshot;
                              }, '撤销移除例外');
                              if (blocked) {
                                showToast({
                                  message: undoChangedMessage(),
                                  variant: 'info',
                                });
                              }
                            });
                          }}
                          className="text-[var(--text-muted)] hover:text-[var(--danger)]"
                          title="移除此规则。移除最后一条时会删除整条例外。"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

// ---------- Main RoutesView Component ----------

export const RoutesView: React.FC<RoutesViewProps> = ({
  project,
  previewTarget,
  analysis,
  modelIssues,
  selected,
  onSelect,
  onChangeProject,
  onOpenAddRoute,
  onOpenRuleSetBrowser,
  onOpenConflictDetail,
}) => {
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [overDragId, setOverDragId] = useState<string | null>(null);

  // Agent edits (DESIGN §19.4): flash the routes it added, edited or moved; offer to scroll to them
  const [agentFlash, setAgentFlash] = useState<{ ids: Set<string>; token: number } | null>(null);
  const [agentAway, setAgentAway] = useState<{ id: string; name: string; more: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer = 0;
    const off = onAgentEdit(({ before, after }) => {
      const changed = diffOverview(before, after).routes;
      if (changed.size === 0) return;
      // An exception is shown inside its rule set's card
      const ids = new Set<string>();
      for (const id of changed) {
        const r = after.routes.find((x) => x.id === id);
        ids.add(r?.exceptionOf ?? id);
      }
      window.clearTimeout(timer);
      setAgentFlash({ ids, token: Date.now() });
      timer = window.setTimeout(() => setAgentFlash(null), 2400);
      requestAnimationFrame(() => {
        const box = listRef.current?.getBoundingClientRect();
        const els = [...ids]
          .map((id) => listRef.current?.querySelector<HTMLElement>(`[data-route-id="${CSS_ESCAPE(id)}"]`))
          .filter((el): el is HTMLElement => Boolean(el));
        const seen = els.some((el) => {
          const r = el.getBoundingClientRect();
          return box && r.bottom > box.top && r.top < box.bottom;
        });
        const first = [...ids][0];
        const name = first === '__FINAL__' ? '其他' : (after.routes.find((x) => x.id === first)?.name ?? '分流');
        setAgentAway(seen || els.length === 0 ? null : { id: first, name, more: ids.size - 1 });
      });
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (!agentAway) return;
    const t = window.setTimeout(() => setAgentAway(null), 8000);
    return () => window.clearTimeout(t);
  }, [agentAway]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Separate top-level routes from nested exception routes (Section 4.7 & 13.5)
  const { topLevelRoutes, exceptionsByParent } = useMemo(() => {
    const top: Route[] = [];
    const byParent = new Map<string, Route[]>();
    for (const r of project.routes) {
      if (r.exceptionOf) {
        const list = byParent.get(r.exceptionOf) ?? [];
        list.push(r);
        byParent.set(r.exceptionOf, list);
      } else {
        top.push(r);
      }
    }
    return { topLevelRoutes: top, exceptionsByParent: byParent };
  }, [project.routes]);

  // Index issues by route id
  const modelIssuesByRoute = useMemo(() => {
    const map = new Map<string, ModelIssue[]>();
    for (const issue of modelIssues) {
      if (issue.ref.kind === 'route') {
        const list = map.get(issue.ref.id) ?? [];
        list.push(issue);
        map.set(issue.ref.id, list);
      }
    }
    return map;
  }, [modelIssues]);

  const analysisIssuesByRoute = useMemo(() => {
    const map = new Map<string, AnalysisIssue[]>();
    for (const issue of analysis?.issues ?? []) {
      if (issue.ref.kind === 'route') {
        const list = map.get(issue.ref.id) ?? [];
        list.push(issue);
        map.set(issue.ref.id, list);
      }
    }
    return map;
  }, [analysis]);

  // Compute live drag conflict delta preview
  const dragDeltas = useMemo(() => {
    if (!activeDragId || !overDragId || activeDragId === overDragId) {
      return {} as Record<string, RouteDragDelta>;
    }
    const fromIdx = project.routes.findIndex((r) => r.id === activeDragId);
    const toIdx = project.routes.findIndex((r) => r.id === overDragId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) {
      return {} as Record<string, RouteDragDelta>;
    }
    const simulated = reorderRoutes(project, fromIdx, toIdx);
    return computeDragDeltas(project, simulated, previewTarget, analysis);
  }, [activeDragId, overDragId, project, previewTarget, analysis]);

  const handleDragStart = (event: DragStartEvent) => {
    setActiveDragId(String(event.active.id));
    setOverDragId(null);
  };

  const handleDragOver = (event: DragOverEvent) => {
    setOverDragId(event.over ? String(event.over.id) : null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveDragId(null);
    setOverDragId(null);
    if (!over || active.id === over.id) return;

    const fromIdx = project.routes.findIndex((r) => r.id === String(active.id));
    const toIdx = project.routes.findIndex((r) => r.id === String(over.id));
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

    onChangeProject((p) => reorderRoutes(p, fromIdx, toIdx), '调整分流顺序');
  };

  const handleDragCancel = () => {
    setActiveDragId(null);
    setOverDragId(null);
  };

  // Final card exits & auto policy
  const { exits: finalExits, autoPolicy: finalAutoPolicy } = useMemo(
    () => resolveRouteExits(project, '__FINAL__', project.final),
    [project],
  );

  return (
    <div className="relative h-full flex flex-col bg-[var(--bg-app)]">
      {/* Scrollable Route List + Fixed Final (order = priority: first match wins) */}
      <div ref={listRef} className="flex-1 overflow-y-auto px-5 py-4 space-y-1.5">
        {topLevelRoutes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-12 text-center">
            <div className="w-10 h-10 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] flex items-center justify-center mx-auto mb-3">
              <Sparkles className="w-5 h-5" />
            </div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              还没有分流规则
            </h3>
            <p className="text-xs text-[var(--text-muted)] mt-1 max-w-sm mx-auto">
              添加域名或规则集，再选择线路。
            </p>
            <button
              type="button"
              onClick={onOpenAddRoute}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white hover:opacity-90 transition-opacity"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>添加第一条分流</span>
            </button>
          </div>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={handleDragStart}
            onDragOver={handleDragOver}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
            <SortableContext
              items={topLevelRoutes.map((r) => r.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className="space-y-1.5">
                {topLevelRoutes.map((route) => (
                  <SortableRouteCard
                    key={route.id}
                    project={project}
                    route={route}
                    exceptions={exceptionsByParent.get(route.id) ?? []}
                    previewTarget={previewTarget}
                    analysis={analysis}
                    routeModelIssues={modelIssuesByRoute.get(route.id) ?? []}
                    routeAnalysisIssues={analysisIssuesByRoute.get(route.id) ?? []}
                    dragDelta={dragDeltas[route.id]}
                    isSelected={selected?.kind === 'route' && selected.id === route.id}
                    onSelect={onSelect}
                    onChangeProject={onChangeProject}
                    onOpenRuleSetBrowser={onOpenRuleSetBrowser}
                    onOpenConflictDetail={onOpenConflictDetail}
                    agentFlash={agentFlash?.ids.has(route.id) ? agentFlash.token : undefined}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        )}

        {/* Fixed Non-Draggable Final Card */}
        <div className="pt-2">
          <div
            data-route-id="__FINAL__"
            className="relative rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 shadow-xs"
          >
            {agentFlash?.ids.has('__FINAL__') && <div key={agentFlash.token} className="agent-ring" aria-hidden />}
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center justify-center rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-mono font-semibold text-[var(--text-muted)]">
                FINAL
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  其他
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  未匹配其他规则的流量
                </div>
              </div>
              <span className="text-xs text-[var(--text-muted)] select-none">→</span>
              <ExitMultiDropdown
                project={project}
                exits={finalExits}
                allowMulti
                onChangeExits={(nextExits) =>
                  onChangeProject(
                    (p) => setRouteExits(p, '__FINAL__', nextExits, finalAutoPolicy?.type),
                    '修改「其他」线路',
                  )
                }
              />
            </div>

            {finalAutoPolicy && finalExits.length >= 2 && (
              <MultiExitBar
                project={project}
                routeId="__FINAL__"
                exits={finalExits}
                autoPolicy={finalAutoPolicy}
                onChangeExits={(nextExits, nextType) =>
                  onChangeProject(
                    (p) => setRouteExits(p, '__FINAL__', nextExits, nextType),
                    '更新「其他」的线路设置',
                  )
                }
              />
            )}
          </div>
        </div>
      </div>
      {agentAway && (
        <button
          type="button"
          onClick={() => {
            const el = listRef.current?.querySelector<HTMLElement>(`[data-route-id="${CSS_ESCAPE(agentAway.id)}"]`);
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            setAgentAway(null);
            if (agentFlash || el) {
              window.setTimeout(() => setAgentFlash({ ids: new Set([agentAway.id]), token: Date.now() }), 350);
              window.setTimeout(() => setAgentFlash(null), 2700);
            }
          }}
          className="absolute bottom-4 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--accent)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] shadow-xs hover:bg-[var(--accent-soft)]"
        >
          Agent 修改了『{agentAway.name}』{agentAway.more > 0 ? ` 等 ${agentAway.more + 1} 条` : ''}，不在当前视野
          <span className="text-[var(--accent)]">定位</span>
        </button>
      )}
    </div>
  );
};

// (`CSS` here is dnd-kit's helper; the browser's is on globalThis)
const CSS_ESCAPE = (s: string) => (globalThis.CSS?.escape ? globalThis.CSS.escape(s) : s);
