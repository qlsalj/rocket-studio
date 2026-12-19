import { shortcut, undoChangedMessage } from '@/lib/display';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EDGE_TYPES, summarizePolicyMembers } from './topologyShared';
import { topologyLineStyles, type TopologyLineKind } from './topologyLines';
import { LineStyleProvider, useLineStyles } from './LineStylePanel';
import { useTopologyLegend } from './TopologyLegend';
import { TopologyTools, type TopologyCommand } from './topologyTools';
import { TopologyOverview } from './TopologyOverview';
import {
  Background,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeMouseHandler,
  type NodeProps,
  type OnNodeDrag,
  type OnNodesChange,
} from '@xyflow/react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  ExternalLink,
  FileCode2,
  Globe,
  Layers,
  Link2,
  Search,
  Server,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import {
  getRuleSetBrowserEntries,
  parseRuleSet,
  sameExitRef,
  type AnalysisResult,
  type RuleSetBrowserEntry,
} from '../../shared/analysis/index';
import {
  addRouteException,
  setRouteExits,
  updateChain,
  updatePolicy,
} from '../../shared/model/ops';
import type {
  BuiltinExitName,
  CompileTarget,
  ExitRef,
  Project,
  Route,
  RouteMatch,
  RuleSetEntry,
  RuleType,
} from '../../shared/model/types';
import { commitOnBoard, projectForBoard } from '../../shared/model/layerDraft';
import { findBoard } from '../../shared/model/layout';
import { useActiveBoard } from '../lib/activeBoard';
import { showToast, showUndoToast, type RuleSetCacheMap } from '../lib/projectStore';
import type { SelectedObject } from './types';
import { matchNodesByFilter } from '../../shared/compile/filters';
import { matchKindLabel, routeKindLabel, visibleTopologyBuiltins } from '@shared/analysis/overview';
import { RouteKindIcon, routePresentation } from './routePresentation';
import { NoteIcon } from './Notes';
import { useDismissAgentSpotlight } from './AgentChangeBar';
import { coveredExceptions } from '@shared/analysis/coveredExceptions';
import { subscriptionNotice } from '@shared/subscription/userinfo';
import { usableNodeCount } from '@shared/subscription/cache';
import type { Policy, Project as TopoProject } from '../../shared/model/types';

export interface TopologyViewProps {
  command?: TopologyCommand;
  project: Project;
  previewTarget: CompileTarget;
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  selected: SelectedObject;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onOpenRuleSetBrowser: (ruleSetId: string, routeId?: string) => void;
  refreshingSubIds: Set<string>;
  onAddRoute: (exit?: ExitRef | null) => void;
  onCreatePolicy: () => void;
  onAddSubscription: () => void;
  onRefreshSubscription: (subId: string) => void;
  onRefreshRuleSet?: (ruleSetId: string, force?: boolean) => Promise<void>;
  onUndo?: () => void;
  onCreateChainFromNode: (subId: string, nodeName: string) => void;
  onOpenLandingSetup?: () => void;
}

// ---------- Helpers ----------

interface ExitTargetOption {
  nodeId: string;
  label: string;
  group: string;
  ref: ExitRef;
}

function exitRefToNodeId(ref: ExitRef): string {
  switch (ref.kind) {
    case 'chain':
      return `chain:${ref.chainId}`;
    case 'policy':
      return `policy:${ref.policyId}`;
    case 'builtin':
      return `builtin:${ref.name}`;
    case 'node':
      return ref.node.kind === 'sub'
        ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
        : `node:manual:${ref.node.manualNodeId}`;
  }
}

// Rejected exceptions need an independent source, otherwise the parent
// appears to be both allowed and rejected.
function ownsDetailCard(route: Route): boolean {
  return !route.exceptionOf || (route.target.kind === 'builtin' && route.target.name === 'REJECT');
}

// Detail draws consumer → provider (the inverse of Overview). Keep the IDs
// and handles stable so existing per-edge overrides and editing still work.
export function detailEdges(
  project: Project,
  nodeExits: ReadonlyMap<string, { sourceNodeId: string }>,
  selected: SelectedObject,
): Edge[] {
  const edges: Edge[] = [];
  const add = (id: string, source: string, target: string, lineKind: TopologyLineKind, extra?: Partial<Edge>) => {
    edges.push({
      id, source, target, type: 'default', ...extra,
      data: { lineKind },
      className: 'topology-semantic flow-' + lineKind,
      style: { ...topologyLineStyles[lineKind] },
    });
  };
  const terminal = (target: string, otherwise: TopologyLineKind = 'main'): TopologyLineKind =>
    target === 'builtin:DIRECT' ? 'direct' : target === 'builtin:REJECT' ? 'reject' : otherwise;
  const arrow = (size: number) => ({ type: MarkerType.ArrowClosed, width: size, height: size });
  for (const [id, node] of nodeExits) {
    add('e-node-' + id + '->' + node.sourceNodeId, id, node.sourceNodeId, 'filter');
  }

  // Keep stable edge IDs and the rule count on exceptions.
  const route = (id: string, ref: ExitRef) => {
    const target = exitRefToNodeId(ref);
    add('e-route-' + id + '->' + target, 'route:' + id, target, terminal(target), { markerEnd: arrow(14) });
  };
  for (const r of project.routes) if (!r.exceptionOf) route(r.id, r.target);
  route('__FINAL__', project.final);
  for (const r of project.routes) {
    if (!r.exceptionOf) continue;
    const target = exitRefToNodeId(r.target);
    add('e-exc-' + r.id + '->' + target, 'route:' + (ownsDetailCard(r) ? r.id : r.exceptionOf), target, terminal(target), {
      label: '例外 ' + r.matches.length + ' 条',
      labelStyle: { fill: 'var(--accent)', fontSize: 10, fontWeight: 600 },
      labelBgStyle: { fill: 'var(--bg-surface)', fillOpacity: 0.92 },
      labelBgPadding: [4, 2], labelBgBorderRadius: 4, markerEnd: arrow(12),
    });
  }

  for (const c of project.chains) {
    const source = 'chain:' + c.id;
    const via = exitRefToNodeId(c.via);
    // A node used only as a front has no standalone exit card.
    const provider = c.via.kind === 'node' && !nodeExits.has(via)
      ? (c.via.node.kind === 'sub' ? 'sub:' + c.via.node.subscriptionId : 'sub:__manual__')
      : via;
    add('e-chain-via-' + c.id + '->' + via, source, provider, terminal(via, c.via.kind === 'chain' ? 'chain' : 'front'), {
      label: '前置',
      labelStyle: { fill: 'var(--text-muted)', fontSize: 9 },
      labelBgStyle: { fill: 'var(--bg-surface)', fillOpacity: 0.85 },
      labelBgPadding: [3, 1], labelBgBorderRadius: 3, markerEnd: arrow(12),
    });
    if (c.landing.kind === 'sub' || project.manualNodes.length) {
      const landing = c.landing.kind === 'sub' ? 'sub:' + c.landing.subscriptionId : 'sub:__manual__';
      add('e-chain-land-' + c.id + '->' + landing, source, landing, 'filter');
    }
  }

  // Multiple nodes and filters may share a subscription. The first member
  // owns its connection, so a later alternative cannot override a default.
  const landings = new Set(project.subscriptions.filter(s => s.kind === 'landing').map(s => s.id));
  for (const p of project.policies) {
    const seen = new Set<string>();
    p.members.forEach((m, index) => {
      const optional = p.type === 'select' && index > 0;
      if (optional && (selected?.kind !== 'policy' || selected.id !== p.id)) return;
      const member = (target: string, kind: TopologyLineKind) => {
        if (seen.has(target)) return;
        seen.add(target);
        add('e-pol-' + p.id + '->' + target, 'policy:' + p.id, target, optional ? 'optional' : kind);
      };
      if (m.kind === 'filter') {
        for (const subId of m.filter.subscriptionIds) member('sub:' + subId, 'filter');
      } else if (m.kind === 'node') {
        const sub = m.node.kind === 'sub' ? m.node.subscriptionId : '__manual__';
        member('sub:' + sub, landings.has(sub) ? 'main' : 'filter');
      } else {
        const target = exitRefToNodeId(m);
        member(target, terminal(target));
      }
    });
  }
  return edges;
}

function nodeIdToExitRef(nodeId: string): ExitRef | null {
  if (nodeId.startsWith('chain:')) {
    return { kind: 'chain', chainId: nodeId.slice('chain:'.length) };
  }
  if (nodeId.startsWith('policy:')) {
    return { kind: 'policy', policyId: nodeId.slice('policy:'.length) };
  }
  if (nodeId === 'builtin:DIRECT') {
    return { kind: 'builtin', name: 'DIRECT' };
  }
  if (nodeId === 'builtin:REJECT') {
    return { kind: 'builtin', name: 'REJECT' };
  }
  if (nodeId === 'builtin:PROXY') {
    return { kind: 'builtin', name: 'PROXY' };
  }
  if (nodeId.startsWith('node:manual:')) {
    return {
      kind: 'node',
      node: { kind: 'manual', manualNodeId: nodeId.slice('node:manual:'.length) },
    };
  }
  if (nodeId.startsWith('node:sub:')) {
    const rest = nodeId.slice('node:sub:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      return {
        kind: 'node',
        node: { kind: 'sub', subscriptionId: rest.slice(0, sep), nodeName: rest.slice(sep + 1) },
      };
    }
  }
  return null;
}

function formatExitLabel(project: Project, ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return ref.name;
    case 'chain':
      return project.chains.find((c) => c.id === ref.chainId)?.name ?? '未知线路';
    case 'policy':
      return project.policies.find((p) => p.id === ref.policyId)?.name ?? '未知组合线路';
    case 'node': {
      const node = ref.node;
      if (node.kind === 'sub') return node.nodeName;
      return project.manualNodes.find((n) => n.id === node.manualNodeId)?.name ?? '手动节点';
    }
  }
}

function lookupRawRuleSetText(
  rs: RuleSetEntry | undefined,
  target: CompileTarget,
  cache: RuleSetCacheMap,
): { text?: string; error?: string } {
  if (!rs) return {};
  const keys = [
    rs.id,
    target === 'mihomo' ? rs.mihomo?.url : rs.shadowrocketUrl,
    rs.shadowrocketUrl,
    rs.mihomo?.url,
  ].filter((k): k is string => Boolean(k));
  for (const k of keys) {
    const entry = cache[k];
    if (entry) return { text: entry.text, error: entry.error };
  }
  return {};
}

const VALID_RULE_TYPES = new Set<string>([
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

function browserEntryToRouteMatch(entry: RuleSetBrowserEntry): RouteMatch | null {
  const upper = entry.type.toUpperCase();
  if (!VALID_RULE_TYPES.has(upper)) return null;
  const noResolve =
    upper === 'IP-CIDR' || upper === 'IP-CIDR6' || /,\s*no-resolve/i.test(entry.raw);
  return {
    kind: 'rule',
    type: upper as RuleType,
    value: entry.value,
    ...(noResolve ? { noResolve: true } : {}),
  };
}

interface PendingExceptionConfirm {
  parentRouteId: string;
  parentRouteName: string;
  entries: RuleSetBrowserEntry[];
  targetExit: ExitRef;
  targetLabel: string;
}

const RULE_DRAG_MIME = 'application/x-shadowrocket-exception-rules';

// ---------- Virtualized Expandable RuleSet Preview inside Route Node ----------

interface ExpandedRuleSetListProps {
  project: Project;
  route: Route;
  ruleSetId: string;
  previewTarget: CompileTarget;
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  exitOptions: ExitTargetOption[];
  onOpenRuleSetBrowser: (ruleSetId: string, routeId?: string) => void;
  onRequestException: (
    routeId: string,
    entries: RuleSetBrowserEntry[],
    targetExit: ExitRef,
  ) => void;
}

const ROW_HEIGHT = 28;
const VIEWPORT_HEIGHT = 224; // Leaves room for search + action bar within max-h 320px

const ExpandedRuleSetList: React.FC<ExpandedRuleSetListProps> = ({
  project,
  route,
  ruleSetId,
  previewTarget,
  analysis,
  ruleSetCache,
  exitOptions,
  onOpenRuleSetBrowser,
  onRequestException,
}) => {
  const [search, setSearch] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [selectedLines, setSelectedLines] = useState<Set<number>>(new Set());
  const [lastClickedIdx, setLastClickedIdx] = useState<number | null>(null);
  const [showExitMenu, setShowExitMenu] = useState(false);

  useEffect(() => {
    setLastClickedIdx(null);
  }, [search]);

  const rs = useMemo(
    () => project.settings.ruleSets.find((item) => item.id === ruleSetId),
    [project.settings.ruleSets, ruleSetId],
  );

  const cached = useMemo(
    () => lookupRawRuleSetText(rs, previewTarget, ruleSetCache),
    [rs, previewTarget, ruleSetCache],
  );

  const entries = useMemo<RuleSetBrowserEntry[]>(() => {
    if (!cached.text) return [];
    if (analysis) {
      return getRuleSetBrowserEntries(
        analysis,
        project,
        route.id,
        ruleSetId,
        cached.text,
        previewTarget,
      ).entries;
    }
    const parsed = parseRuleSet(cached.text, {
      format: previewTarget === 'mihomo' && rs?.mihomo ? rs.mihomo.format : 'auto',
      behavior: previewTarget === 'mihomo' && rs?.mihomo ? rs.mihomo.behavior : undefined,
      target: previewTarget,
      url: previewTarget === 'mihomo' ? rs?.mihomo?.url ?? rs?.shadowrocketUrl : rs?.shadowrocketUrl,
    });
    return parsed.entries.map((e) => ({
      lineNumber: e.lineNumber,
      raw: e.raw,
      type: e.type,
      value: e.value,
      status: e.supported ? 'effective' : 'unsupported',
      unsupportedReason: e.unsupportedReason,
    }));
  }, [analysis, cached.text, previewTarget, project, route.id, rs, ruleSetId]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.value.toLowerCase().includes(q) ||
        e.type.toLowerCase().includes(q) ||
        e.raw.toLowerCase().includes(q),
    );
  }, [entries, search]);

  const selectedEntryObjects = useMemo(
    () => entries.filter((e) => selectedLines.has(e.lineNumber)),
    [entries, selectedLines],
  );

  const otherExits = useMemo(
    () => exitOptions.filter((opt) => !sameExitRef(opt.ref, route.target)),
    [exitOptions, route.target],
  );

  const handleRowClick = (e: React.MouseEvent, entry: RuleSetBrowserEntry, idx: number) => {
    e.stopPropagation();
    if (!VALID_RULE_TYPES.has(entry.type.toUpperCase())) return;

    setSelectedLines((prev) => {
      const next = new Set(prev);
      if (e.shiftKey && lastClickedIdx !== null) {
        const start = Math.min(lastClickedIdx, idx);
        const end = Math.max(lastClickedIdx, idx);
        for (let i = start; i <= end; i += 1) {
          const item = filtered[i];
          if (item && VALID_RULE_TYPES.has(item.type.toUpperCase())) {
            next.add(item.lineNumber);
          }
        }
      } else if (e.metaKey || e.ctrlKey) {
        if (next.has(entry.lineNumber)) next.delete(entry.lineNumber);
        else next.add(entry.lineNumber);
      } else {
        if (next.has(entry.lineNumber)) next.delete(entry.lineNumber);
        else next.add(entry.lineNumber);
      }
      return next;
    });
    setLastClickedIdx(idx);
  };

  const handleRowDragStart = (e: React.DragEvent, entry: RuleSetBrowserEntry) => {
    e.stopPropagation();
    const chosen = selectedLines.has(entry.lineNumber)
      ? selectedEntryObjects
      : [entry];
    const payload = JSON.stringify({
      parentRouteId: route.id,
      entries: chosen,
    });
    e.dataTransfer.setData(RULE_DRAG_MIME, payload);
    e.dataTransfer.effectAllowed = 'move';
  };

  const totalHeight = filtered.length * ROW_HEIGHT;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 3);
  const visibleCount = Math.ceil(VIEWPORT_HEIGHT / ROW_HEIGHT) + 6;
  const endIdx = Math.min(filtered.length, startIdx + visibleCount);
  const visibleSlice = filtered.slice(startIdx, endIdx);

  return (
    <div
      className="nodrag nowheel mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] overflow-hidden flex flex-col max-h-[320px]"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* Search + Open Full Browser */}
      <div className="px-2 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center gap-1.5">
        <Search className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        <input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setScrollTop(0);
          }}
          placeholder={`搜索 ${rs?.name ?? ruleSetId}（${entries.length} 条）…`}
          className="flex-1 min-w-0 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
        <button
          type="button"
          onClick={() => onOpenRuleSetBrowser(ruleSetId, route.id)}
          className="p-0.5 text-[var(--text-muted)] hover:text-[var(--accent)]"
          title="在右栏打开完整规则集浏览器"
        >
          <ExternalLink className="w-3 h-3" />
        </button>
      </div>

      {/* Body */}
      {cached.error ? (
        <div className="px-3 py-4 text-[11px] text-[var(--danger)] text-center">
          规则集加载失败：{cached.error}
        </div>
      ) : !cached.text ? (
        <div className="px-3 py-4 text-[11px] text-[var(--text-muted)] text-center space-y-1.5">
          <div>还没有下载这个规则集</div>
          <button
            type="button"
            onClick={() => onOpenRuleSetBrowser(ruleSetId, route.id)}
            className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
          >
            <span>打开规则集并下载</span>
            <ExternalLink className="w-3 h-3" />
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="px-3 py-4 text-[11px] text-[var(--text-muted)] text-center">
          无匹配规则条目
        </div>
      ) : (
        <div
          className="overflow-y-auto relative"
          style={{ height: Math.min(VIEWPORT_HEIGHT, Math.max(84, totalHeight)) }}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          <div style={{ height: totalHeight, position: 'relative' }}>
            {visibleSlice.map((entry, offset) => {
              const absIdx = startIdx + offset;
              const checked = selectedLines.has(entry.lineNumber);
              const selectable = VALID_RULE_TYPES.has(entry.type.toUpperCase());
              return (
                <div
                  key={`${entry.lineNumber}-${absIdx}`}
                  draggable={selectable}
                  onDragStart={(e) => handleRowDragStart(e, entry)}
                  onClick={(e) => handleRowClick(e, entry, absIdx)}
                  style={{
                    position: 'absolute',
                    top: absIdx * ROW_HEIGHT,
                    left: 0,
                    right: 0,
                    height: ROW_HEIGHT,
                  }}
                  className={`px-2 flex items-center gap-1.5 text-[11px] border-b border-[var(--border-subtle)]/40 cursor-pointer select-none ${
                    checked
                      ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'hover:bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                  }`}
                  title={`按住 ${shortcut()} 或 Shift 多选，再拖到新线路，或点「改走…」`}
                >
                  <span
                    className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                      checked
                        ? 'bg-[var(--accent)] border-[var(--accent)] text-white'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                    }`}
                  >
                    {checked && <Check className="w-2.5 h-2.5" />}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                    {entry.type}
                  </span>
                  <span className="font-mono truncate flex-1">{entry.value}</span>
                  {entry.status === 'exception' && (
                    <span className="text-[9px] px-1 rounded bg-[var(--accent-soft)] text-[var(--accent)] shrink-0">
                      例外
                    </span>
                  )}
                  {entry.status === 'shadowed' && (
                    <span className="text-[9px] px-1 rounded bg-[var(--warning)]/15 text-[var(--warning)] shrink-0">
                      上方先匹配
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Selection Action Bar */}
      {selectedEntryObjects.length > 0 && (
        <div className="px-2 py-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between gap-2 relative">
          <span className="text-[11px] font-medium text-[var(--text-primary)]">
            已选 {selectedEntryObjects.length} 条
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSelectedLines(new Set())}
              className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] px-1"
            >
              清空
            </button>
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowExitMenu((v) => !v)}
                className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-white hover:opacity-90"
              >
                <span>改走…</span>
                <ChevronDown className="w-3 h-3" />
              </button>
              {showExitMenu && (
                <div className="absolute right-0 bottom-full mb-1 w-48 max-h-44 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] z-50 py-1">
                  {otherExits.map((opt) => (
                    <button
                      key={opt.nodeId}
                      type="button"
                      onClick={() => {
                        setShowExitMenu(false);
                        onRequestException(route.id, selectedEntryObjects, opt.ref);
                        setSelectedLines(new Set());
                      }}
                      className="w-full px-2.5 py-1.5 text-left text-xs hover:bg-[var(--accent-soft)] flex items-center justify-between gap-2"
                    >
                      <span className="truncate text-[var(--text-primary)]">{opt.label}</span>
                      <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                        {opt.group}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ---------- Custom React Flow Node Data Types ----------

interface RouteNodeData extends Record<string, unknown> {
  covered?: boolean;
  project: Project;
  route?: Route;
  isFinal: boolean;
  previewTarget: CompileTarget;
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  exitOptions: ExitTargetOption[];
  expandedRuleSetId: string | null;
  dimmed: boolean;
  highlighted: boolean;
  isSelected: boolean;
  hasConflict: boolean;
  exceptionCount: number;
  /** 精简视图: one line (name + rule count) instead of the chip list */
  onToggleExpandRuleSet: (routeId: string, ruleSetId: string) => void;
  onOpenRuleSetBrowser: (ruleSetId: string, routeId?: string) => void;
  onRequestException: (
    routeId: string,
    entries: RuleSetBrowserEntry[],
    targetExit: ExitRef,
  ) => void;
}

interface ChainNodeData extends Record<string, unknown> {
  note?: string;
  chainId: string;
  name: string;
  landingName: string;
  viaName: string;
  dimmed: boolean;
  highlighted: boolean;
  isSelected: boolean;
  onDropExceptionRules: (
    parentRouteId: string,
    entries: RuleSetBrowserEntry[],
    targetExit: ExitRef,
  ) => void;
}

interface PolicyNodeData extends Record<string, unknown> {
  note?: string;
  policyId: string;
  name: string;
  policyType: Policy['type'];
  roleLabel: string;
  memberSummary: string;
  dimmed: boolean;
  highlighted: boolean;
  isSelected: boolean;
  onDropExceptionRules: (
    parentRouteId: string,
    entries: RuleSetBrowserEntry[],
    targetExit: ExitRef,
  ) => void;
}

interface BuiltinNodeData extends Record<string, unknown> {
  name: BuiltinExitName;
  dimmed: boolean;
  highlighted: boolean;
  onDropExceptionRules: (
    parentRouteId: string,
    entries: RuleSetBrowserEntry[],
    targetExit: ExitRef,
  ) => void;
}

interface NodeExitData extends Record<string, unknown> {
  name: string;
  sourceName: string;
  exit: ExitRef;
  dimmed: boolean;
  highlighted: boolean;
  onDropExceptionRules: (
    parentRouteId: string,
    entries: RuleSetBrowserEntry[],
    targetExit: ExitRef,
  ) => void;
}

interface SubscriptionNodeData extends Record<string, unknown> {
  subId: string;
  name: string;
  kind: 'landing' | 'airport' | 'manual';
  nodeCount: number;
  subscriptionNotice?: string;
  dimmed: boolean;
  highlighted: boolean;
  isSelected: boolean;
}

type RouteFlowNode = Node<RouteNodeData, 'routeNode'>;
type ChainFlowNode = Node<ChainNodeData, 'chainNode'>;
type PolicyFlowNode = Node<PolicyNodeData, 'policyNode'>;
type BuiltinFlowNode = Node<BuiltinNodeData, 'builtinNode'>;
type SubscriptionFlowNode = Node<SubscriptionNodeData, 'subscriptionNode'>;
type NodeExitFlowNode = Node<NodeExitData, 'nodeExitNode'>;

type TopologyNode =
  | RouteFlowNode
  | ChainFlowNode
  | PolicyFlowNode
  | BuiltinFlowNode
  | SubscriptionFlowNode
  | NodeExitFlowNode;

// ---------- Custom Node Renderers ----------

const RouteNodeComponent: React.FC<NodeProps<RouteFlowNode>> = ({ data }) => {
  const {
    project,
    route,
    isFinal,
    previewTarget,
    analysis,
    ruleSetCache,
    exitOptions,
    expandedRuleSetId,
    dimmed,
    highlighted,
    isSelected,
    hasConflict,
    exceptionCount,
    onToggleExpandRuleSet,
    onOpenRuleSetBrowser,
    onRequestException,
  } = data;
  const parent = route?.exceptionOf ? project.routes.find(r => r.id === route.exceptionOf) : undefined;
  const label = route && routePresentation(project, route, parent);

  return (
    <div
      className={`rounded-xl border bg-[var(--bg-surface)] px-3 py-2.5 transition-all ${expandedRuleSetId ? 'w-[300px]' : 'w-[248px]'} ${
        isSelected || highlighted
          ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
          : 'border-[var(--border-subtle)]'
      }`}
      style={{ opacity: dimmed ? 0.28 : data.covered ? 0.5 : 1 }}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex items-center gap-1.5">
          {isFinal ? (
            <span className="text-[11px] font-mono font-semibold px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
              FINAL
            </span>
          ) : null}
          {!isFinal && route && (route.exceptionOf ? <span aria-hidden="true">↳</span>
            : <RouteKindIcon kind={routeKindLabel(route)} />)}
          <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate"
            title={label?.tooltip}>
            {isFinal ? '其他' : label?.fullName}
          </span>
          {route && <NoteIcon text={route.note} object={{ kind: 'route', id: route.id }} />}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {exceptionCount > 0 && (
            <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent)]"
              title={route && project.routes.filter(r => r.exceptionOf === route.id).map(r => {
                const label = routePresentation(project, r, route);
                return label.fullName + '\n' + label.tooltip;
              }).join('\n\n')}>
              例外 {exceptionCount}
            </span>
          )}
          {hasConflict && <AlertTriangle className="w-3.5 h-3.5 text-[var(--warning)]" />}
        </div>
      </div>

      {route && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {route.matches.slice(0, 4).map((m, idx) => {
            if (m.kind === 'ruleset') {
              const rs = project.settings.ruleSets.find((r) => r.id === m.ruleSetId);
              const isOpen = expandedRuleSetId === m.ruleSetId;
              return (
                <button
                  key={`rs-${m.ruleSetId}-${idx}`}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleExpandRuleSet(route.id, m.ruleSetId);
                  }}
                  className={`nodrag inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] border transition-colors ${
                    isOpen
                      ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                      : 'border-[var(--border-subtle)] bg-[var(--accent-soft)] text-[var(--text-primary)] hover:border-[var(--accent)]'
                  }`}
                  title={'规则集：' + (rs?.name ?? m.ruleSetId) + ' · 点击展开或收起预览'}
                >
                  <FileCode2 className="w-2.5 h-2.5 shrink-0" />
                  <span className="max-w-[110px] truncate">{rs?.name ?? m.ruleSetId}</span>
                  {isOpen ? (
                    <ChevronDown className="w-2.5 h-2.5" />
                  ) : (
                    <ChevronRight className="w-2.5 h-2.5" />
                  )}
                </button>
              );
            }
            if (m.kind === 'preset') {
              return (
                <span
                  key={`preset-${m.preset}-${idx}`}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                >
                  <Sparkles className="w-2.5 h-2.5 text-[var(--accent)]" />
                  {m.preset === 'lan' ? '局域网' : '国内'}
                </span>
              );
            }
            if (m.kind === 'rule') {
              return (
                <span
                  key={`rule-${idx}`}
                  title={matchKindLabel(m) + '：' + m.value}
                  className="rounded px-1.5 py-0.5 text-[11px] font-mono bg-[var(--bg-subtle)] text-[var(--text-muted)] max-w-[140px] truncate"
                >
                  {m.value}
                </span>
              );
            }
            return null;
          })}
          {route.matches.length > 4 && (
            <span className="text-[11px] text-[var(--text-muted)] px-1">
              +{route.matches.length - 4}
            </span>
          )}
        </div>
      )}

      {route && expandedRuleSetId && (
        <ExpandedRuleSetList
          project={project}
          route={route}
          ruleSetId={expandedRuleSetId}
          previewTarget={previewTarget}
          analysis={analysis}
          ruleSetCache={ruleSetCache}
          exitOptions={exitOptions}
          onOpenRuleSetBrowser={onOpenRuleSetBrowser}
          onRequestException={onRequestException}
        />
      )}

      <Handle
        type="source"
        position={Position.Right}
        className="!w-2.5 !h-2.5 !bg-[var(--accent)] !border-2 !border-[var(--bg-surface)]"
      />
    </div>
  );
};

function parseDroppedException(
  e: React.DragEvent,
): { parentRouteId: string; entries: RuleSetBrowserEntry[] } | null {
  const raw = e.dataTransfer.getData(RULE_DRAG_MIME);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      parentRouteId?: string;
      entries?: RuleSetBrowserEntry[];
    };
    if (parsed.parentRouteId && Array.isArray(parsed.entries) && parsed.entries.length > 0) {
      return { parentRouteId: parsed.parentRouteId, entries: parsed.entries };
    }
  } catch {
    return null;
  }
  return null;
}

const ChainNodeComponent: React.FC<NodeProps<ChainFlowNode>> = ({ data }) => {
  const [dragOver, setDragOver] = useState(false);

  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(RULE_DRAG_MIME)) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const payload = parseDroppedException(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          data.onDropExceptionRules(payload.parentRouteId, payload.entries, {
            kind: 'chain',
            chainId: data.chainId,
          });
        }
      }}
      className={`rounded-full border bg-[var(--bg-surface)] px-4 py-2.5 min-w-[230px] transition-all ${
        dragOver
          ? 'border-[var(--accent)] bg-[var(--accent-soft)] scale-[1.02]'
          : data.isSelected || data.highlighted
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
            : 'border-[var(--border-subtle)]'
      }`}
      style={{ opacity: data.dimmed ? 0.28 : 1 }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!w-2.5 !h-2.5 !bg-[var(--accent)] !border-2 !border-[var(--bg-surface)]"
      />
      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
        <Link2 className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
        <span className="truncate">{data.name}</span>
        <NoteIcon text={data.note} object={{ kind: 'chain', id: data.chainId }} />
      </div>
      <div className="mt-1 flex items-center gap-1 text-xs text-[var(--text-muted)]">
        <span className="truncate max-w-[100px]">{data.viaName}</span>
        <span className="text-[var(--accent)] font-bold shrink-0">→</span>
        <span className="truncate max-w-[100px] text-[var(--text-primary)] font-medium">
          {data.landingName}
        </span>
      </div>
      <Handle
        type="source"
        position={Position.Right}
        className="!w-2.5 !h-2.5 !bg-[var(--accent)] !border-2 !border-[var(--bg-surface)]"
      />
    </div>
  );
};

const PolicyNodeComponent: React.FC<NodeProps<PolicyFlowNode>> = ({ data }) => {
  const [dragOver, setDragOver] = useState(false);

  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(RULE_DRAG_MIME)) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const payload = parseDroppedException(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          data.onDropExceptionRules(payload.parentRouteId, payload.entries, {
            kind: 'policy',
            policyId: data.policyId,
          });
        }
      }}
      className={`rounded-xl border bg-[var(--bg-surface)] px-3.5 py-2.5 min-w-[205px] transition-all ${
        dragOver
          ? 'border-[var(--accent)] bg-[var(--accent-soft)] scale-[1.02]'
          : data.isSelected || data.highlighted
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
            : 'border-[var(--border-subtle)]'
      }`}
      style={{ opacity: data.dimmed ? 0.28 : 1 }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!w-2.5 !h-2.5 !bg-[var(--accent)] !border-2 !border-[var(--bg-surface)]"
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Layers className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
            {data.name}
          </span>
          <NoteIcon text={data.note} object={{ kind: 'policy', id: data.policyId }} />
        </div>
        <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0">
          {POLICY_TYPE_LABEL[data.policyType] ?? data.policyType}
        </span>
      </div>
      <div className="mt-1 text-xs text-[var(--text-muted)] flex items-center justify-between">
        <span>{data.roleLabel}</span>
        <span>{data.memberSummary}</span>
      </div>
      <Handle
        type="source"
        position={Position.Right}
        className="!w-2.5 !h-2.5 !bg-[var(--text-muted)] !border-2 !border-[var(--bg-surface)]"
      />
    </div>
  );
};

const BuiltinNodeComponent: React.FC<NodeProps<BuiltinFlowNode>> = ({ data }) => {
  const [dragOver, setDragOver] = useState(false);
  const label = data.name === 'DIRECT' ? '直连' : data.name === 'PROXY' ? '客户端当前节点' : '拦截';
  const Icon = data.name === 'DIRECT' ? Globe : data.name === 'PROXY' ? Server : Shield;

  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(RULE_DRAG_MIME)) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const payload = parseDroppedException(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          data.onDropExceptionRules(payload.parentRouteId, payload.entries, {
            kind: 'builtin',
            name: data.name,
          });
        }
      }}
      className={`rounded-full border bg-[var(--bg-surface)] px-4 py-2 min-w-[140px] flex items-center gap-2 transition-all ${
        dragOver
          ? 'border-[var(--accent)] bg-[var(--accent-soft)] scale-[1.03]'
          : data.highlighted
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
            : 'border-[var(--border-subtle)]'
      }`}
      style={{ opacity: data.dimmed ? 0.28 : 1 }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!w-2.5 !h-2.5 !bg-[var(--accent)] !border-2 !border-[var(--bg-surface)]"
      />
      <Icon className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
      <span className="text-[13px] font-semibold text-[var(--text-primary)]">{label}</span>
    </div>
  );
};

const SubscriptionNodeComponent: React.FC<NodeProps<SubscriptionFlowNode>> = ({ data }) => {
  return (
    <div
      className={`rounded-xl border bg-[var(--bg-surface)] px-3.5 py-2.5 min-w-[195px] transition-all ${
        data.isSelected || data.highlighted
          ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
          : 'border-[var(--border-subtle)]'
      }`}
      style={{ opacity: data.dimmed ? 0.28 : 1 }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!w-2.5 !h-2.5 !bg-[var(--text-muted)] !border-2 !border-[var(--bg-surface)]"
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {data.kind === 'manual' ? (
            <Server className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          ) : (
            <Cloud className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
          )}
          <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
            {data.name}
          </span>
        </div>
        <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0">
          {data.kind === 'landing' ? '落地' : data.kind === 'airport' ? '机场' : '手动'}
        </span>
      </div>
      <div className="mt-1 text-xs text-[var(--text-muted)]">{data.nodeCount} 个节点</div>
      {data.subscriptionNotice && <div className="mt-1 text-xs text-[var(--text-muted)]">{data.subscriptionNotice}</div>}
    </div>
  );
};

// A route that goes straight to one node (e.g. "GitHub → 🇭🇰 HONG KONG 01")
const NodeExitComponent: React.FC<NodeProps<NodeExitFlowNode>> = ({ data }) => {
  const [dragOver, setDragOver] = useState(false);
  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(RULE_DRAG_MIME)) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const payload = parseDroppedException(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          data.onDropExceptionRules(payload.parentRouteId, payload.entries, data.exit);
        }
      }}
      className={`rounded-lg border bg-[var(--bg-surface)] px-3 py-2 w-[220px] transition-all ${
        dragOver
          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
          : data.highlighted
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
            : 'border-[var(--border-subtle)]'
      }`}
      style={{ opacity: data.dimmed ? 0.28 : 1 }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!w-2.5 !h-2.5 !bg-[var(--accent)] !border-2 !border-[var(--bg-surface)]"
      />
      <div className="flex items-center gap-1.5 min-w-0">
        <Server className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate" title={data.name}>
          {data.name}
        </span>
      </div>
      <div className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate">单个节点 · {data.sourceName}</div>
      <Handle
        type="source"
        position={Position.Right}
        className="!w-2 !h-2 !bg-[var(--text-muted)] !border-2 !border-[var(--bg-surface)]"
      />
    </div>
  );
};

const NODE_TYPES = {
  routeNode: RouteNodeComponent,
  chainNode: ChainNodeComponent,
  policyNode: PolicyNodeComponent,
  builtinNode: BuiltinNodeComponent,
  subscriptionNode: SubscriptionNodeComponent,
  nodeExitNode: NodeExitComponent,
};

// ---------- Inner Topology Canvas ----------

// Columns sit ~70px apart (node widths: route ≤300, exit ~230, front ~205) so fitView keeps text readable.
// Initial / re-fit viewport: show the whole graph when it fits, but never shrink below a zoom where
// node text stays readable. When clamped, anchor to the left so the 分流 and 出口 columns stay in view;
// the user can still zoom out (scroll / pinch / the ⛶ control fits everything).
const READABLE_MIN_ZOOM = 0.75;
const FIT_PAD = { x: 24, top: 64, bottom: 24 } as const;

const COL_X = {
  route: 40,
  exit: 360,
  front: 660,
  sub: 935,
} as const;

const TopologyCanvasInner: React.FC<TopologyViewProps> = ({
  command,
  project,
  previewTarget,
  analysis,
  ruleSetCache,
  selected,
  onSelect,
  onChangeProject,
  onOpenRuleSetBrowser,
}) => {
  const { open: openLineStyle } = useLineStyles();
  const dismissAgent = useDismissAgentSpotlight();
  const { getNodes, getNodesBounds, setViewport, fitView } = useReactFlow();
  const nodesInitialized = useNodesInitialized();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const fitReadable = useCallback(
    (duration = 0) => {
      const el = wrapperRef.current;
      const all = getNodes();
      if (!el || all.length === 0) return;
      if (el.clientWidth <= 80 || el.clientHeight <= 80) return;
      const b = getNodesBounds(all);
      if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || b.width <= 0 || b.height <= 0) return;
      const availW = el.clientWidth - FIT_PAD.x * 2;
      const availH = el.clientHeight - FIT_PAD.top - FIT_PAD.bottom;
      if (availW <= 0 || availH <= 0) return;
      const zoom = Math.max(READABLE_MIN_ZOOM, Math.min(availW / b.width, availH / b.height, 1));
      const x =
        b.width * zoom <= availW
          ? FIT_PAD.x + (availW - b.width * zoom) / 2 - b.x * zoom
          : FIT_PAD.x - b.x * zoom;
      const y =
        b.height * zoom <= availH
          ? FIT_PAD.top + (availH - b.height * zoom) / 2 - b.y * zoom
          : FIT_PAD.top - b.y * zoom;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom)) return;
      void setViewport({ x, y, zoom }, { duration });
    },
    [getNodes, getNodesBounds, setViewport],
  );
  const didInitialFit = useRef(false);
  useEffect(() => {
    if (nodesInitialized && !didInitialFit.current) {
      didInitialFit.current = true;
      fitReadable();
    }
  }, [nodesInitialized, fitReadable]);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [expandedRuleSets, setExpandedRuleSets] = useState<Record<string, string | null>>({});
  const [localPositions, setLocalPositions] = useState<Record<string, { x: number; y: number }>>(
    {},
  );
  const [dragPos, setDragPos] = useState<Record<string, { x: number; y: number }>>({});
  const [measuredDims, setMeasuredDims] = useState<
    Record<string, { width: number; height: number }>
  >({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingExceptionConfirm | null>(null);
  const projectRef = useRef(project);
  projectRef.current = project;

  // Reset local positions when project id changes
  useEffect(() => {
    setLocalPositions({});
    setDragPos({});
    setMeasuredDims({});
    setExpandedRuleSets({});
    setPendingConfirm(null);
  }, [project.id]);

  const handleNodesChange = useCallback<OnNodesChange>((changes) => {
    const moved: Record<string, { x: number; y: number }> = {};
    for (const ch of changes.getByType('position')) {
      if (ch.position) moved[ch.id] = ch.position;
    }
    if (Object.keys(moved).length) {
      setDragPos((prev) => ({ ...prev, ...moved }));
    }

    const dims = changes.getByType('dimensions');
    if (dims.length === 0) return;
    setMeasuredDims((prev) => {
      let changed = false;
      let next = prev;
      for (const ch of dims) {
        const w = ch.dimensions?.width;
        const h = ch.dimensions?.height;
        if (!w || !h) continue;
        const cur = prev[ch.id];
        if (!cur || Math.abs(cur.width - w) > 1 || Math.abs(cur.height - h) > 1) {
          if (!changed) {
            next = { ...prev };
            changed = true;
          }
          next[ch.id] = { width: w, height: h };
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const handleToggleExpandRuleSet = useCallback((routeId: string, ruleSetId: string) => {
    setExpandedRuleSets((prev) => ({
      ...prev,
      [routeId]: prev[routeId] === ruleSetId ? null : ruleSetId,
    }));
  }, []);

  const handleRequestException = useCallback(
    (parentRouteId: string, entries: RuleSetBrowserEntry[], targetExit: ExitRef) => {
      const curProject = projectRef.current;
      const parentRoute = curProject.routes.find((r) => r.id === parentRouteId);
      if (!parentRoute || entries.length === 0) return;
      if (sameExitRef(parentRoute.target, targetExit)) return;
      setPendingConfirm({
        parentRouteId,
        parentRouteName: parentRoute.name,
        entries,
        targetExit,
        targetLabel: formatExitLabel(curProject, targetExit),
      });
    },
    [],
  );

  const confirmCreateException = useCallback(() => {
    if (!pendingConfirm) return;
    const matches = pendingConfirm.entries
      .map(browserEntryToRouteMatch)
      .filter((m): m is RouteMatch => m !== null);
    if (matches.length === 0) {
      setPendingConfirm(null);
      return;
    }

    let beforeSnapshot: Project | null = null;
    const { parentRouteId, targetExit, targetLabel, entries } = pendingConfirm;
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      return addRouteException(p, {
        parentRouteId,
        matches,
        target: targetExit,
      });
    });
    const afterSnapshot = committed ?? null;

    const firstVal = entries[0]?.value ?? '规则';
    const msg =
      entries.length === 1
        ? `已将 ${firstVal} 改走「${targetLabel}」`
        : `已将 ${firstVal} 等 ${entries.length} 条改走「${targetLabel}」`;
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
        showToast({ message: undoChangedMessage(), variant: 'info' });
      }
    });
    setPendingConfirm(null);
  }, [pendingConfirm, onChangeProject]);

  // Build available exit target options for "改走…" dropdown
  const exitOptions = useMemo<ExitTargetOption[]>(() => {
    const opts: ExitTargetOption[] = [];
    for (const c of project.chains) {
      opts.push({
        nodeId: `chain:${c.id}`,
        label: c.name,
        group: '线路',
        ref: { kind: 'chain', chainId: c.id },
      });
    }
    for (const p of project.policies) {
      if (p.autoForRouteId) continue;
      opts.push({
        nodeId: `policy:${p.id}`,
        label: p.name,
        group: '组合线路',
        ref: { kind: 'policy', policyId: p.id },
      });
    }
    opts.push(
      {
        nodeId: 'builtin:DIRECT',
        label: '直连（DIRECT）',
        group: '内置',
        ref: { kind: 'builtin', name: 'DIRECT' },
      },
      {
        nodeId: 'builtin:REJECT',
        label: '拦截（REJECT）',
        group: '内置',
        ref: { kind: 'builtin', name: 'REJECT' },
      },
      {
        nodeId: 'builtin:PROXY',
        label: 'PROXY（客户端当前节点）',
        group: '内置',
        ref: { kind: 'builtin', name: 'PROXY' },
      },
    );
    return opts;
  }, [project]);

  // Partition policies into Exit column vs Front column
  const { frontPolicyIds, exitPolicies, frontPolicies, innerPolicyIds } = useMemo(() => {
    const chainViaPolicyIds = new Set<string>();
    for (const c of project.chains) {
      if (c.via.kind === 'policy') chainViaPolicyIds.add(c.via.policyId);
    }
    const routeDirectPolicyIds = new Set<string>();
    for (const r of project.routes) {
      if (r.target.kind === 'policy') routeDirectPolicyIds.add(r.target.policyId);
    }
    if (project.final.kind === 'policy') routeDirectPolicyIds.add(project.final.policyId);

    const frontIds = new Set<string>();
    for (const p of project.policies) {
      if (p.role === 'front' || (chainViaPolicyIds.has(p.id) && !routeDirectPolicyIds.has(p.id))) {
        frontIds.add(p.id);
      }
    }

    // Groups that no route uses directly but other groups contain (e.g. an "Auto" url-test group
    // listed inside every app group) sit right of the exit column, so their edges run left→right.
    const memberPolicyIds = new Set<string>();
    for (const p of project.policies) {
      for (const m of p.members) if (m.kind === 'policy' && m.policyId !== p.id) memberPolicyIds.add(m.policyId);
    }
    const innerIds = new Set<string>();
    for (const p of project.policies) {
      if (!frontIds.has(p.id) && !routeDirectPolicyIds.has(p.id) && !chainViaPolicyIds.has(p.id) && memberPolicyIds.has(p.id)) {
        innerIds.add(p.id);
      }
    }

    return {
      frontPolicyIds: frontIds,
      exitPolicies: project.policies.filter((p) => !frontIds.has(p.id) && !innerIds.has(p.id)),
      frontPolicies: project.policies.filter((p) => frontIds.has(p.id) || innerIds.has(p.id)),
      innerPolicyIds: innerIds,
    };
  }, [project]);

  // Routes that go straight to a single node get their own small exit card
  const nodeExits = useMemo(() => {
    const out = new Map<string, { exit: ExitRef; name: string; sourceName: string; sourceNodeId: string }>();
    const refs = [...project.routes.map((r) => r.target), project.final];
    for (const ref of refs) {
      if (ref.kind !== 'node') continue;
      const id = exitRefToNodeId(ref);
      if (out.has(id)) continue;
      if (ref.node.kind === 'sub') {
        const subId = ref.node.subscriptionId;
        out.set(id, {
          exit: ref,
          name: ref.node.nodeName,
          sourceName: project.subscriptions.find((x) => x.id === subId)?.name ?? '订阅',
          sourceNodeId: `sub:${subId}`,
        });
      } else {
        const manualId = ref.node.manualNodeId;
        out.set(id, {
          exit: ref,
          name: project.manualNodes.find((n) => n.id === manualId)?.name ?? '手动节点',
          sourceName: '手动节点',
          sourceNodeId: 'sub:__manual__',
        });
      }
    }
    return out;
  }, [project]);

  // Build graph edges first so hover highlighting can traverse them
  const rawEdges = useMemo(() => detailEdges(project, nodeExits, selected), [project, nodeExits, selected]);

  // Hover highlight traversal: hovering an Exit node highlights all referencing routes + entire upstream
  const { highlightedNodes, highlightedEdgeIds } = useMemo(() => {
    const isExitHover =
      hoveredNodeId !== null &&
      (hoveredNodeId.startsWith('chain:') ||
        hoveredNodeId.startsWith('policy:') ||
        hoveredNodeId.startsWith('node:') ||
        hoveredNodeId.startsWith('builtin:'));

    if (!isExitHover || !hoveredNodeId) {
      return { highlightedNodes: null as Set<string> | null, highlightedEdgeIds: null as Set<string> | null };
    }

    const nodesSet = new Set<string>([hoveredNodeId]);
    const edgesSet = new Set<string>();

    // Walk backwards (incoming: routes / exit policies referencing this node)
    const backQueue = [hoveredNodeId];
    const backVisited = new Set<string>([hoveredNodeId]);
    while (backQueue.length > 0) {
      const cur = backQueue.shift()!;
      for (const edge of rawEdges) {
        if (edge.target === cur) {
          edgesSet.add(edge.id);
          nodesSet.add(edge.source);
          if (!backVisited.has(edge.source)) {
            backVisited.add(edge.source);
            backQueue.push(edge.source);
          }
        }
      }
    }

    // Walk forwards (upstream: front policies, chains, subscriptions)
    const fwdQueue = [hoveredNodeId];
    const fwdVisited = new Set<string>([hoveredNodeId]);
    while (fwdQueue.length > 0) {
      const cur = fwdQueue.shift()!;
      for (const edge of rawEdges) {
        if (edge.source === cur) {
          edgesSet.add(edge.id);
          nodesSet.add(edge.target);
          if (!fwdVisited.has(edge.target)) {
            fwdVisited.add(edge.target);
            fwdQueue.push(edge.target);
          }
        }
      }
    }

    return { highlightedNodes: nodesSet, highlightedEdgeIds: edgesSet };
  }, [hoveredNodeId, rawEdges]);

  // Build 4-column positioned nodes
  const covered = useMemo(() => coveredExceptions(project, analysis), [project, analysis]);
  const nodes = useMemo<TopologyNode[]>(() => {
    const result: TopologyNode[] = [];
    const topRoutes = project.routes.filter(ownsDetailCard);

    const conflictRouteIds = new Set<string>();
    for (const issue of analysis?.issues ?? []) {
      if (
        issue.ref.kind === 'route' &&
        (issue.severity === 'error' || issue.severity === 'warning')
      ) {
        conflictRouteIds.add(issue.ref.id);
      }
    }

    const exceptionCountByParent = new Map<string, number>();
    for (const r of project.routes) {
      if (r.exceptionOf) {
        exceptionCountByParent.set(
          r.exceptionOf,
          (exceptionCountByParent.get(r.exceptionOf) ?? 0) + r.matches.length,
        );
      }
    }

    // Column 0: Routes + Final
    let routeY = 48;
    for (const r of topRoutes) {
      const id = `route:${r.id}`;
      const expandedRs = expandedRuleSets[r.id] ?? null;
      const isSelected = selected?.kind === 'route' && selected.id === r.id;
      const pos = localPositions[id] ?? { x: COL_X.route, y: routeY };
      routeY += expandedRs ? 410 : 108;

      const dimmed = Boolean(highlightedNodes && !highlightedNodes.has(id));
      const highlighted = Boolean(highlightedNodes && highlightedNodes.has(id));

      result.push({
        id,
        type: 'routeNode',
        position: pos,
        data: {
          project,
          route: r,
          isFinal: false,
          covered: covered.has(r.id),
          previewTarget,
          analysis,
          ruleSetCache,
          exitOptions,
          expandedRuleSetId: expandedRs,
          dimmed,
          highlighted,
          isSelected,
          hasConflict: conflictRouteIds.has(r.id),
          exceptionCount: exceptionCountByParent.get(r.id) ?? 0,
          onToggleExpandRuleSet: handleToggleExpandRuleSet,
          onOpenRuleSetBrowser,
          onRequestException: handleRequestException,
        },
      });
    }

    // Final Node
    const finalId = 'route:__FINAL__';
    result.push({
      id: finalId,
      type: 'routeNode',
      position: localPositions[finalId] ?? { x: COL_X.route, y: routeY },
      data: {
        project,
        isFinal: true,
        previewTarget,
        analysis,
        ruleSetCache,
        exitOptions,
        expandedRuleSetId: null,
        dimmed: Boolean(highlightedNodes && !highlightedNodes.has(finalId)),
        highlighted: Boolean(highlightedNodes && highlightedNodes.has(finalId)),
        isSelected: false,
        hasConflict: false,
        exceptionCount: 0,
        onToggleExpandRuleSet: handleToggleExpandRuleSet,
        onOpenRuleSetBrowser,
        onRequestException: handleRequestException,
      },
    });

    // Column 1: Exits (Chains + Exit Policies + Builtins)
    let exitY = 48;
    for (const c of project.chains) {
      const id = `chain:${c.id}`;
      const pos = c.ui ? { x: c.ui.x, y: c.ui.y } : { x: COL_X.exit, y: exitY };
      exitY += 98;
      const landing = c.landing;
      const landingName =
        landing.kind === 'sub'
          ? landing.nodeName
          : project.manualNodes.find((n) => n.id === landing.manualNodeId)?.name ?? '手动节点';
      const viaName = formatExitLabel(project, c.via);

      result.push({
        id,
        type: 'chainNode',
        position: pos,
        data: {
          chainId: c.id,
          note: c.note,
          name: c.name,
          landingName,
          viaName,
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          isSelected: selected?.kind === 'chain' && selected.id === c.id,
          onDropExceptionRules: handleRequestException,
        },
      });
    }

    for (const p of exitPolicies) {
      const id = `policy:${p.id}`;
      const pos = p.ui ? { x: p.ui.x, y: p.ui.y } : { x: COL_X.exit, y: exitY };
      exitY += 98;
      result.push({
        id,
        type: 'policyNode',
        position: pos,
        data: {
          policyId: p.id,
          note: p.note,
          name: p.name,
          policyType: p.type,
          roleLabel: '组合线路',
          memberSummary: summarizePolicyMembers(project, p),
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          isSelected: selected?.kind === 'policy' && selected.id === p.id,
          onDropExceptionRules: handleRequestException,
        },
      });
    }

    for (const [id, ne] of nodeExits) {
      result.push({
        id,
        type: 'nodeExitNode',
        position: localPositions[id] ?? { x: COL_X.exit, y: exitY },
        data: {
          name: ne.name,
          sourceName: ne.sourceName,
          exit: ne.exit,
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          onDropExceptionRules: handleRequestException,
        },
      });
      exitY += 72;
    }

    // Column 2: Front Policies
    let frontY = 48;
    for (const p of frontPolicies) {
      const id = `policy:${p.id}`;
      const pos = p.ui ? { x: p.ui.x, y: p.ui.y } : { x: COL_X.front, y: frontY };
      frontY += 100;
      result.push({
        id,
        type: 'policyNode',
        position: pos,
        data: {
          policyId: p.id,
          note: p.note,
          name: p.name,
          policyType: p.type,
          roleLabel: innerPolicyIds.has(p.id) ? '子组' : '前置',
          memberSummary: summarizePolicyMembers(project, p),
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          isSelected: selected?.kind === 'policy' && selected.id === p.id,
          onDropExceptionRules: handleRequestException,
        },
      });
    }

    // Column 3: Subscriptions + Manual Nodes
    let subY = 48;
    for (const s of project.subscriptions) {
      const id = `sub:${s.id}`;
      const pos = localPositions[id] ?? { x: COL_X.sub, y: subY };
      subY += 96;
      result.push({
        id,
        type: 'subscriptionNode',
        position: pos,
        data: {
          subId: s.id,
          name: s.name,
          kind: s.kind,
          nodeCount: usableNodeCount(s.cache?.nodes),
          subscriptionNotice: subscriptionNotice(s.cache?.nodes),
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          isSelected: selected?.kind === 'subscription' && selected.id === s.id,
        },
      });
    }

    if (project.manualNodes.length > 0) {
      const id = 'sub:__manual__';
      const manualY = subY;
      subY += 96;
      result.push({
        id,
        type: 'subscriptionNode',
        position: localPositions[id] ?? { x: COL_X.sub, y: manualY },
        data: {
          subId: '__manual__',
          name: '手动节点',
          kind: 'manual',
          nodeCount: project.manualNodes.length,
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          isSelected: false,
        },
      });
    }

    // Terminal exits (直连 / 代理 / 拦截) end every path, so they sit in the last column under the subscriptions
    subY += 24;
    for (const builtinName of visibleTopologyBuiltins(project)) {
      const id = `builtin:${builtinName}`;
      const pos = localPositions[id] ?? { x: COL_X.sub, y: subY };
      subY += 72;
      result.push({
        id,
        type: 'builtinNode',
        position: pos,
        data: {
          name: builtinName,
          dimmed: Boolean(highlightedNodes && !highlightedNodes.has(id)),
          highlighted: Boolean(highlightedNodes && highlightedNodes.has(id)),
          onDropExceptionRules: handleRequestException,
        },
      });
    }

    // Preserve measured dimensions across controlled node updates (React Flow v13 hides nodes
    // whose `measured` is cleared back to undefined).
    const DEFAULT_DIMS: Record<string, { width: number; height: number }> = {
      routeNode: { width: 260, height: 84 },
      chainNode: { width: 230, height: 82 },
      policyNode: { width: 215, height: 82 },
      nodeExitNode: { width: 215, height: 56 },
      subscriptionNode: { width: 210, height: 76 },
      builtinNode: { width: 170, height: 52 },
    };
    return result.map((n) => {
      const dim = measuredDims[n.id];
      const fallback = DEFAULT_DIMS[n.type ?? ''] ?? { width: 220, height: 72 };
      const draggingAt = dragPos[n.id];
      return {
        ...n,
        position: draggingAt ?? n.position,
        initialWidth: fallback.width,
        initialHeight: fallback.height,
        ...(dim ? { measured: dim } : {}),
      };
    });
  }, [
    project,
    previewTarget,
    analysis,
    covered,
    ruleSetCache,
    exitOptions,
    expandedRuleSets,
    localPositions,
    dragPos,
    measuredDims,
    highlightedNodes,
    selected,
    exitPolicies,
    frontPolicies,
    frontPolicyIds,
    innerPolicyIds,
    nodeExits,
    onSelect,
    handleToggleExpandRuleSet,
    onOpenRuleSetBrowser,
    handleRequestException,
  ]);

  // Apply hover opacity/highlight styling to edges
  const edges = useMemo<Edge[]>(() => {
    const validNodeIds = new Set(nodes.map((n) => n.id));
    return rawEdges
      .filter((e) => validNodeIds.has(e.source) && validNodeIds.has(e.target))
      .map((e) => {
        // Chain -> landing-subscription edges would cut straight through the front column,
        // so they only appear while that chain's path is highlighted.
        const isLanding = e.id.startsWith('e-chain-land-');
        if (!highlightedEdgeIds) return isLanding ? { ...e, hidden: true } : e;
        const isHit = highlightedEdgeIds.has(e.id);
        if (isLanding && !isHit) return { ...e, hidden: true };
        if (isHit) return e.data?.lineKind === 'optional' ? e : { ...e, className: e.className + ' topology-lit' };
        return { ...e, style: { ...e.style, opacity: 0.16 } };
      });
  }, [rawEdges, nodes, highlightedEdgeIds]);

  const { visible: visibleEdges, footer } = useTopologyLegend(edges);

  // Connect Route -> Exit updates route.target
  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      if (!connection.source.startsWith('route:')) return;
      const targetExit = nodeIdToExitRef(connection.target);
      if (!targetExit) return;

      const routeId = connection.source.slice('route:'.length);
      onChangeProject((p) => setRouteExits(p, routeId, [targetExit]));
    },
    [onChangeProject],
  );

  // Click node -> onSelect
  const handleNodeClick: NodeMouseHandler<TopologyNode> = useCallback(
    (_event, node) => {
      if (node.id.startsWith('route:')) {
        const id = node.id.slice('route:'.length);
        if (id !== '__FINAL__') onSelect({ kind: 'route', id });
      } else if (node.id.startsWith('chain:')) {
        onSelect({ kind: 'chain', id: node.id.slice('chain:'.length) });
      } else if (node.id.startsWith('policy:')) {
        onSelect({ kind: 'policy', id: node.id.slice('policy:'.length) });
      } else if (node.id.startsWith('sub:')) {
        const id = node.id.slice('sub:'.length);
        if (id !== '__manual__') onSelect({ kind: 'subscription', id });
      }
    },
    [onSelect],
  );

  // Persist dragged positions to ui.x/y (for chains & policies) or localPositions
  const handleNodeDragStop: OnNodeDrag<TopologyNode> = useCallback(
    (_event, node) => {
      const at = dragPos[node.id] ?? node.position;
      const x = Math.round(at.x);
      const y = Math.round(at.y);

      if (node.id.startsWith('chain:')) {
        const chainId = node.id.slice('chain:'.length);
        onChangeProject((p) => updateChain(p, chainId, { ui: { x, y } }));
      } else if (node.id.startsWith('policy:')) {
        const policyId = node.id.slice('policy:'.length);
        onChangeProject((p) => {
          const existing = p.policies.find((item) => item.id === policyId);
          return updatePolicy(p, policyId, {
            ui: { ...existing?.ui, x, y },
          });
        });
      } else {
        setLocalPositions((prev) => ({ ...prev, [node.id]: { x, y } }));
      }
      setDragPos((prev) => {
        const { [node.id]: _done, ...rest } = prev;
        return rest;
      });
    },
    [dragPos, onChangeProject],
  );

  // Reset layout ("重新排列")
  const handleResetLayout = useCallback(() => {
    setLocalPositions({});
    onChangeProject((p) => ({
      ...p,
      chains: p.chains.map((c) => {
        const { ui: _removed, ...rest } = c;
        return rest;
      }),
      policies: p.policies.map((pol) => {
        const { ui: _removed, ...rest } = pol;
        return rest;
      }),
    }));
    window.setTimeout(() => fitReadable(280), 30);
  }, [onChangeProject, fitReadable]);

  return (
    <div className="flex h-full w-full flex-col bg-[var(--bg-app)]">
      <div ref={wrapperRef} className="relative min-h-0 flex-1 bg-[var(--bg-app)]">
        <ReactFlow
          nodes={nodes}
          edges={visibleEdges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onEdgeContextMenu={(event, edge) => {
            event.stopPropagation();
            event.preventDefault();
            openLineStyle({ id: edge.id, x: event.clientX, y: event.clientY });
          }}
          onConnect={handleConnect}
          onNodesChange={handleNodesChange}
          onNodeClick={handleNodeClick}
          onPaneClick={() => { dismissAgent(); onSelect(null); }}
          onNodeDragStop={handleNodeDragStop}
          onNodeMouseEnter={(_e, node) => setHoveredNodeId(node.id)}
          onNodeMouseLeave={() => setHoveredNodeId(null)}
          minZoom={0.2}
          maxZoom={2.5}
          zoomOnScroll
          zoomOnPinch
          zoomOnDoubleClick={false}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={20} size={1} color="var(--canvas-dot)" />
        </ReactFlow>
        <TopologyTools command={command} onLayout={handleResetLayout} onFocus={() => {
          const all = getNodes();
          const node = all.find(n => n.data.isSelected) ?? all.find(n => n.id === exitRefToNodeId(project.final)) ?? all[0];
          if (node) void fitView({ nodes: [node], padding: 24, maxZoom: 1.1, duration: 240 });
        }}/>

      {/* Exception Confirmation Popover (Section 13.6) */}
      {pendingConfirm && (
        <div
          className="absolute inset-0 z-40 flex items-center justify-center bg-black/25 backdrop-blur-[1px] px-4"
          onClick={() => setPendingConfirm(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="text-sm font-semibold text-[var(--text-primary)]">创建规则例外</div>
              <button
                type="button"
                onClick={() => setPendingConfirm(null)}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-[var(--text-primary)] leading-relaxed">
              {pendingConfirm.entries.length === 1 ? (
                <>
                  将 <code className="font-mono font-semibold">{pendingConfirm.entries[0].value}</code>{' '}
                  从「{pendingConfirm.parentRouteName}」拆出并改走「
                  <span className="font-semibold text-[var(--accent)]">
                    {pendingConfirm.targetLabel}
                  </span>
                  」？
                </>
              ) : (
                <>
                  将{' '}
                  <code className="font-mono font-semibold">{pendingConfirm.entries[0].value}</code>{' '}
                  等 <span className="font-semibold">{pendingConfirm.entries.length}</span> 条从「
                  {pendingConfirm.parentRouteName}」拆出并改走「
                  <span className="font-semibold text-[var(--accent)]">
                    {pendingConfirm.targetLabel}
                  </span>
                  」？
                </>
              )}
            </p>
            <p className="text-[11px] text-[var(--text-muted)]">
              选中的规则会排在原分流之前，优先走新线路。可按 {shortcut('Z')} 撤销。
            </p>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPendingConfirm(null)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmCreateException}
                className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90"
              >
                确认改走
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
      {footer}
    </div>
  );
};

export const TopologyView: React.FC<TopologyViewProps> = (props) => {
  const [mode, setMode] = useState<'overview' | 'detail'>('overview');
  useEffect(() => {
    const action = props.command?.action;
    if (action === 'detail') setMode('detail');
    if (action === 'overview' || action === 'cards' || action === 'layers' || action === 'search') setMode('overview');
  }, [props.command?.tick, props.command?.action]);
  const [activeBoardId] = useActiveBoard(props.project);
  const activeBoard = useMemo(() => findBoard(props.project, activeBoardId), [props.project, activeBoardId]);
  const isSandbox = activeBoard?.mode === 'sandbox';
  const detailProject = useMemo(
    () => (isSandbox && activeBoard ? projectForBoard(props.project, activeBoard.id) : props.project),
    [props.project, activeBoard, isSandbox],
  );
  const handleDetailChangeProject = useCallback(
    (updater: (p: Project) => Project) => {
      if (isSandbox && activeBoard) {
        return props.onChangeProject((p) => commitOnBoard(p, activeBoard.id, updater));
      }
      return props.onChangeProject(updater);
    },
    [isSandbox, activeBoard, props.onChangeProject],
  );
  return (
    <LineStyleProvider key={props.project.id} projectId={props.project.id}>
      <ReactFlowProvider key={mode}>
        {mode === 'overview' ? (
          <TopologyOverview
            command={props.command}
            project={props.project}
            previewTarget={props.previewTarget}
            analysis={props.analysis}
            ruleSetCache={props.ruleSetCache}
            selected={props.selected}
            onSelect={props.onSelect}
            onChangeProject={props.onChangeProject}
            onUndo={props.onUndo}
            refreshingSubIds={props.refreshingSubIds}
            onAddRoute={props.onAddRoute}
            onCreatePolicy={props.onCreatePolicy}
            onAddSubscription={props.onAddSubscription}
            onRefreshSubscription={props.onRefreshSubscription}
            onRefreshRuleSet={props.onRefreshRuleSet}
            onCreateChainFromNode={props.onCreateChainFromNode}
            onOpenLandingSetup={props.onOpenLandingSetup}
          />
        ) : (
          <TopologyCanvasInner
            {...props}
            project={detailProject}
            onChangeProject={handleDetailChangeProject}
          />
        )}
      </ReactFlowProvider>
    </LineStyleProvider>
  );
};
