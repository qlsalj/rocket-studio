import { shortcut } from '@/lib/display';
// 拓扑概览 shows default routes from providers to exits. Chips stay on the
// cards that own them, even when another group also uses that exit.
import { RouteKindIcon, routePresentation } from './routePresentation';
import { visibleFlowLinks } from './overviewVisibility';
import { overviewLineKind, topologyLineStyle } from './topologyLines';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import { AggregateDialog } from './AggregateDialog';
import './topology.css';
import { FilterDialog, filterLabel } from './FilterSummary';
import { chainFront, isSharedFront, saveChainFront } from './policy/chainFront';
import { ReferenceDialog } from './ReferenceDialog';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  getBezierPath,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useUpdateNodeInternals,
  type Connection,
  type Edge,
  type FinalConnectionState,
  type HandleType,
  type Node,
  type NodeProps,
  type OnNodesChange,
  type OnReconnect,
} from '@xyflow/react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Globe,
  Laptop,
  LayoutGrid,
  Route as RouteIcon,
  AlertTriangle,
  Spline,
  SlidersHorizontal,
  Layers,
  LocateFixed,
  ArrowUpRight,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Server,
  Shield,
  Split,
  Unlink,
  Wifi,
  X,
} from 'lucide-react';
import {
  buildOverview,
  cardPolicies,
  MANUAL_KEY,
  type OverviewCard,
  type OverviewRouteChip,
} from '../../shared/analysis/overview';
import { sameExitRef, type AnalysisResult } from '../../shared/analysis/index';
import { diffOverview, isEmptyChange, overviewLinkKey, type OverviewChanges } from '../../shared/analysis/overviewChanges';
import {
  addCardsToSandbox,
  commitOnBoard,
  createSandboxBoard,
  LOCAL_DEVICE_KEY,
  projectForBoard,
  setSandboxProxyTakeover,
} from '../../shared/model/layerDraft';
import {
  addBoard,
  addCardsToBoard,
  addOverviewAlias,
  aliasKey,
  clearCardPositions,
  findBoard,
  moveOverviewAlias,
  nearestCopy,
  nextBoardName,
  removeBoard,
  removeCardFromBoard,
  removeOverviewAlias,
  renameBoard,
  restoreBoard,
  setCardPosition,
  setRouteExpanded,
  type CardBox,
} from '../../shared/model/layout';
import { generateUuid } from '../../shared/model/defaults';
import { setFinalExit, setRouteExits } from '../../shared/model/ops';
import {
  splitRouteSubset,
  type SplitRouteInput,
  type SplitRouteResult,
} from '../../shared/model/routeSplit';
import {
  applyMultiChainFallback,
  connectLocalDirectLanding,
  connectLocalEntry,
  connectOverviewCards,
  disconnectLocalEntry,
  disconnectOverviewWire,
  getPolicyChainMembers,
  parseCustomKeywordsInput,
  reconnectOverviewWire,
  type ConnectWireOptions,
  type ConnectWireResult,
} from '../../shared/model/wireOps';
import type { BuiltinExitName, CompileTarget, ExitRef, Project, Route } from '../../shared/model/types';
import { resolveExitRefName } from '../../shared/compile/names';
import { isInfoNodeName } from '../../shared/shadowrocket-spec';
import { subscriptionNotice } from '@shared/subscription/userinfo';
import { usableNodeCount } from '@shared/subscription/cache';
import { useActiveBoard } from '../lib/activeBoard';
import { useDismissAgentSpotlight, useAgentSpotlight } from './AgentChangeBar';
import { NoteIcon } from './Notes';
import { coveredExceptions } from '@shared/analysis/coveredExceptions';
import { showToast, showUndoToast, type RuleSetCacheMap } from '../lib/projectStore';
import { ChainDirection, useTopologyLegend } from './TopologyLegend';
import { TopologyTools, type TopologyCommand } from './topologyTools';
import { getDefaultLine, lineLabel } from './lineModel';
import {
  ConnectionConfigModal,
  type ConnectionConfigResult,
  type PendingWireConnection,
} from './ConnectionConfigModal';
import { planBypassLanes } from './edgeRouting';
import { lineKey } from './edgeAppearance';
import { useLineStyles } from './LineStylePanel';
import { EDGE_TYPES, summarizePolicyMembers } from './topologyShared';
import { CardPickList, LayerBar, type PickableCard } from './OverviewLayers';
import { SplitRouteModal } from './SplitRouteModal';
import type { SelectedObject } from './types';
import {
  computeLandingNodeReferences,
  foldChainsIntoRows,
  isDirectRowHoverEdgeLit,
  isExternalRowLink,
  routeThroughLandingRows,
  walkDirectLandingRow,
  walkRowLinks,
  type FoldedChain,
  type LandingChain,
  type LandingDirectRef,
  type RowLink,
} from './landingRows';
import { buildOverviewFlow, LOCAL_NET_KEY, type FlowColumn, type FlowLink } from '@shared/analysis/overviewFlow';
import { buildFlowLayout } from '@shared/analysis/overviewLayout';

const ROUTE_MIME = 'application/x-rocket-route';
const LANDING_MIME = 'application/x-rocket-landing'; // a 落地 node dragged onto empty canvas → new chain there

const BUILTIN_LABEL: Record<BuiltinExitName, string> = {
  DIRECT: '直连',
  PROXY: '客户端当前节点',
  REJECT: '拦截',
};

const W = { source: 272, inner: 256, exit: 320 } as const;
const COL_SOURCE = 40;
const LANDING_ROW_H = 32;
// Keep all five columns in view on a laptop with the inspector docked.
const READABLE_MIN_ZOOM = 0.53;
const FIT_PAD = { x: 24, top: 58, bottom: 44 } as const;

export interface TopologyOverviewProps {
  project: Project;
  previewTarget: CompileTarget;
  analysis: AnalysisResult | null;
  ruleSetCache: RuleSetCacheMap;
  selected: SelectedObject;
  onSelect: (sel: SelectedObject) => void;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  onUndo?: () => void;
  refreshingSubIds: Set<string>;
  onAddRoute: (exit?: ExitRef | null) => void;
  onCreatePolicy: () => void;
  onAddSubscription: () => void;
  onRefreshSubscription: (subId: string) => void;
  onRefreshRuleSet?: (ruleSetId: string, force?: boolean) => Promise<void>;
  onCreateChainFromNode: (subId: string, nodeName: string) => void;
  onOpenLandingSetup?: () => void;
  command?: TopologyCommand;
}

// ---------- Cards ----------

type RouteChipData = OverviewRouteChip & {
  covered?: boolean;
  description?: string;
  warn: boolean;
  selected: boolean;
  hit?: boolean;
  pulse?: boolean; // an agent just added, edited or moved it
  tooltip?: string;
};

/** A node of a 落地 (VPS) card. A node made into a chain is that chain (DESIGN §13.6). */
interface LandingRow {
  description?: string;
  name: string;
  pulse?: boolean;
  exitName?: string; // the chain made from it
  editChainId?: string; // available even when the chain still has a separate card
  onFilterFront?: () => void;
  frontLabel?: string;
  viaName?: string;
  viaIsChain?: boolean;
  chainId?: string; // set when the chain is drawn as this row instead of a card of its own
  referencedBy?: LandingDirectRef[]; // direct single-hop downstream policies/routes targeting this node
  routes?: RouteChipData[]; // routes that use that chain directly
  selected?: boolean;
  onAddRoute?: () => void; // the chain card's own exit actions, kept for the row's menu
  onSplitRoute?: () => void;
}

interface CardBase {
  noteObject?: { kind: 'policy' | 'chain'; id: string };
  childPulse?: boolean;
  description?: string;
  column: 'exit' | 'inner' | 'source';
  icon:
    | 'local'
    | 'route'
    | 'network'
    | 'group'
    | 'chain'
    | 'node'
    | 'builtin-DIRECT'
    | 'builtin-PROXY'
    | 'builtin-REJECT'
    | 'sub'
    | 'manual'
    | 'add';
  title: string;
  badge?: string;
  subscriptionNotice?: string;
  note?: string; // muted line under the title
  optionSummary?: string;
  viaName?: string;
  viaChainId?: string;
  groups?: { id: string; name: string; hit?: boolean; note?: string }[]; // stacked identical groups
  routes?: RouteChipData[];
  inCount: number; // incoming lines: one handle each, spread down the left edge
  outCount: number;
  canConnectIn: boolean;
  canConnectOut: boolean;
  hit?: boolean; // search matched this card's own name
  /** VPS card: rows (chains drawn as rows) the search matched; with no own-name match, only they light up */
  hitRows?: number[];
  hitSelf?: boolean;
  footer?: string;
  unused?: boolean;
  selected: boolean;
  hasIn: boolean;
  hasOut: boolean;
  dropExit: ExitRef | null; // where a dropped route goes (null: drop on a group name instead)
  addRouteLabel?: string; // "+ 新建分流" on exit cards
  onAddRoute?: () => void;
  onSplitRoute?: () => void; // "为部分规则另选线路…" on exit cards with routes
  proxyTakeover?: boolean; // sandbox-only: this exit card takes over main's PROXY traffic on Apply
  onToggleProxyTakeover?: () => void;
  refreshing?: boolean; // subscription cards: 拉取节点
  onRefresh?: () => void;
  placeholder?: boolean; // dashed "add something" card
  landingNodes?: LandingRow[]; // 落地 subscriptions: their nodes
  onCreateChain?: (nodeName: string) => void;
  onConfigureChain?: () => void;
  landingSubId?: string;
  onSelectCard: () => void;
  onSelectPolicy: (id: string) => void;
  onSelectRoute: (id: string) => void;
  onSelectChain?: (id: string) => void; // a VPS row that is a chain
  onHoverRow?: (row: number | null) => void;
  onOpenRowMenu?: (chainId: string, clientX: number, clientY: number) => void;
  onDropRoute: (routeId: string, exit: ExitRef) => void;
  onOpenMove?: (routeId: string, clientX: number, clientY: number) => void; // 「移到…」 menu for a chip
  onOpenCardMenu?: (clientX: number, clientY: number) => void; // right-click menu on the card itself
  aliasOf?: string; // set on a copy (分身): the card key it copies
  onAddAlias?: () => void; // "再显示一张相同卡片" on cards that lines run into
  onRemoveAlias?: () => void;
  elsewhere?: number; // on a 图层: how many connected cards are not on it
  onOpenElsewhere?: (clientX: number, clientY: number) => void;
  onRemoveFromBoard?: () => void;
}

/** Filled in after layout: how many lines actually end / start at this card (copies split them). */
interface CardWiring {
  dimmed: boolean;
  pulse?: 'new' | 'changed' | 'gone'; // an agent just changed it (DESIGN §19.4)
  pulseToken?: number; // restarts the flash when another change follows
  pulseLabel?: string;
  handlesIn: number;
  handlesOut: number;
  wiredRowIn?: number[];
  wiredRowOut?: number[];
  clickWireRole?: 'anchor' | 'target' | 'inactive';
  activeHandleId?: string | null;
  onClickWireHandle?: (
    nodeId: string,
    handleId: string,
    handleType: 'source' | 'target',
    clientX: number,
    clientY: number,
  ) => void;
  /** `chainId`: the click landed on a VPS row that is that chain */
  onClickWireCard?: (nodeId: string, chainId?: string) => boolean;
}

type CardData = CardBase & CardWiring & Record<string, unknown>;
type CardNode = Node<CardData, 'card'>;

function editedGroupSummary(data: CardBase, changes: OverviewChanges) {
  const names = data.groups?.filter((g) => changes.editedPolicies?.has(g.id)).map((g) => g.name);
  if (!names?.length) return '';
  return names.length > 2 ? `${names.slice(0, 2).join('、')} 等 ${names.length} 组` : names.join('、');
}

const ROUTE_PREVIEW = 3;

// Keep actionable routes visible even in a collapsed stack, in their original rule order.
function previewRoutes(routes: RouteChipData[]) {
  if (routes.length <= ROUTE_PREVIEW + 1) return routes;
  return routes.filter(
    (r, i) => i < ROUTE_PREVIEW || r.hit || r.selected || r.warn || r.pulse || r.isFinal || r.isException,
  );
}

function portHeight(count: number) {
  return count > 3 ? count * 12 + 8 : 0;
}

function cardRole(data: CardBase) {
  if (data.landingSubId || data.icon === 'chain') return 'landing';
  if (data.icon === 'network' || data.icon === 'builtin-DIRECT') return 'direct';
  if (data.icon === 'builtin-REJECT') return 'reject';
  if (data.column === 'exit') return 'exit';
  return data.icon === 'group' ? 'policy' : 'source';
}

function RouteGlyph({ route, size }: { route: RouteChipData; size?: number }) {
  if (route.isException) return <span aria-hidden="true" className="shrink-0 text-[var(--map-muted)]">↳</span>;
  return route.kindLabel ? <RouteKindIcon kind={route.kindLabel} size={size} /> : null;
}

function CardIcon({ icon }: { icon: CardBase['icon'] }) {
  const cls = 'size-[18px] shrink-0';
  switch (icon) {
    case 'local':
      return <Laptop className={cls} />;
    case 'route':
      return <RouteIcon className={cls} />;
    case 'network':
      return <Wifi className={cls} />;
    case 'group':
      return <Layers className={cls} />;
    case 'chain':
      return <Link2 className={cls} />;
    case 'node':
    case 'manual':
    case 'builtin-PROXY':
      return <Server className={cls} />;
    case 'builtin-DIRECT':
      return <Globe className={cls} />;
    case 'builtin-REJECT':
      return <Shield className={cls} />;
    case 'sub':
      return <Cloud className={cls} />;
    case 'add':
      return <Plus className={cls} />;
  }
}

function acceptsRoute(e: React.DragEvent) {
  return e.dataTransfer.types.includes(ROUTE_MIME);
}

let lastHandlePointerDown: { x: number; y: number } | null = null;

/** Handles spread down one edge, so lines into a busy card fan out instead of meeting at one point. */
function spreadHandles(
  count: number,
  type: 'source' | 'target',
  connectable: boolean,
  nodeId: string,
  onClickWireHandle?: CardWiring['onClickWireHandle'],
  activeHandleId?: string | null,
) {
  if (count === 0) return null;
  const n = Math.max(1, count);
  return Array.from({ length: n }, (_, i) => {
    const handleId = `${type === 'target' ? 'in' : 'out'}-${i}`;
    const isActive = activeHandleId === handleId;
    return (
      <Handle
        key={i}
        data-single-port={n === 1 || undefined}
        id={handleId}
        type={type}
        position={type === 'target' ? Position.Left : Position.Right}
        isConnectable={connectable}
        title={
          connectable
            ? type === 'source'
              ? '流出端口，点击后选择下一站，或拖到下一张卡片'
              : '流入端口，点击后选择上一站，或拖到上一张卡片'
            : undefined
        }
        onPointerDown={(e) => {
          lastHandlePointerDown = { x: e.clientX, y: e.clientY };
        }}
        onClick={(e) => {
          if (!connectable || !onClickWireHandle) return;
          e.stopPropagation();
          const dist = lastHandlePointerDown
            ? Math.hypot(e.clientX - lastHandlePointerDown.x, e.clientY - lastHandlePointerDown.y)
            : 0;
          lastHandlePointerDown = null;
          if (dist >= 6) return;
          onClickWireHandle(nodeId, handleId, type, e.clientX, e.clientY);
        }}
        style={n > 1 ? { top: `${((i + 0.5) / n) * 100}%` } : undefined}
        className={
          connectable
            ? isActive
              ? 'topology-port !w-3.5 !h-3.5 !border-2 !border-[var(--bg-surface)] !bg-[var(--accent)] !scale-110 ring-2 ring-[var(--accent)]/40 !cursor-crosshair'
              : 'topology-port !w-3.5 !h-3.5 !border-2 !border-[var(--bg-surface)] !bg-[var(--port-color)] transition-transform hover:!scale-125 hover:!bg-[var(--accent)] !cursor-crosshair'
            : '!w-2 !h-2 !bg-[var(--port-color)] !border-0'
        }
      />
    );
  });
}

const CardComponent: React.FC<NodeProps<CardNode>> = ({ id, data }) => {
  const editVia = (chainId: string) => {
    if (data.viaChainId) data.onSelectCard();
    else data.onSelectChain?.(chainId);
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLSelectElement>('select[data-chain-via]');
      if (input?.dataset.chainVia !== chainId) return;
      input.focus({ preventScroll: true });
      input.scrollIntoView({ block: 'nearest' });
    });
  };
  const updateNodeInternals = useUpdateNodeInternals();
  const prevHandlesRef = useRef<{ in: number; out: number; rows: string } | null>(null);
  const hasLandingPoolFooter = Boolean(
    !data.aliasOf && data.landingNodes && data.landingNodes.length > 0 && data.handlesOut > 0,
  );
  const directRefNodeCount = (data.landingNodes ?? []).filter((n) => (n.referencedBy?.length ?? 0) > 0).length;
  // rows, row visual state, route chips, and dedicated pool footer: any change can move handle coordinates
  const rowLayout =
    (data.landingNodes ?? [])
      .map((n) => `${n.exitName ? 'x' : n.referencedBy?.length ? 'd' : 'p'}${n.routes?.length ? 'c' : ''}`)
      .join(',') + (hasLandingPoolFooter ? '|pool' : '');
  useEffect(() => {
    const prev = prevHandlesRef.current;
    prevHandlesRef.current = { in: data.handlesIn, out: data.handlesOut, rows: rowLayout };
    if (prev && (prev.in !== data.handlesIn || prev.out !== data.handlesOut || prev.rows !== rowLayout)) {
      updateNodeInternals(id);
    }
  }, [id, data.handlesIn, data.handlesOut, updateNodeInternals, rowLayout]);

  const [dragOver, setDragOver] = useState(false);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);
  // A route dropped on a stack's body: ask which of its groups it should go to
  const [pendingRoute, setPendingRoute] = useState<string | null>(null);
  // A stack card can show just one of its groups: its routes only (click the group's name again for all)
  const [focusGroupId, setFocusGroupId] = useState<string | null>(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [showAllRoutes, setShowAllRoutes] = useState(false);
  const groupHit = data.groups?.find((g) => g.hit);
  const focusGroup = data.groups?.find((g) => g.id === focusGroupId);
  // A new search should reveal matches outside a previous single-group filter.
  useEffect(() => {
    if (groupHit) setFocusGroupId(null);
  }, [groupHit?.id]);
  const shownRoutes = focusGroup ? data.routes?.filter((r) => r.targetPolicyId === focusGroup.id || r.pulse) : data.routes;
  const preview = shownRoutes && previewRoutes(shownRoutes);
  const standalone = data.icon === 'route' ? data.routes?.[0] : undefined;
  const visibleRoutes = standalone ? undefined : showAllRoutes ? shownRoutes : preview;
  const hiddenRoutes = (shownRoutes?.length ?? 0) - (preview?.length ?? 0);
  const dropOnCard = (routeId: string, target: ExitRef) => {
    // Keep the moved chip visible, even if it would sort below the fold.
    setFocusGroupId(null);
    setShowAllRoutes(true);
    data.onDropRoute(routeId, target);
  };
  const routeCountByGroup = new Map<string, number>();
  if (data.groups)
    for (const r of data.routes ?? [])
      if (r.targetPolicyId) routeCountByGroup.set(r.targetPolicyId, (routeCountByGroup.get(r.targetPolicyId) ?? 0) + 1);
  const showAllButton = focusGroup ? (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setFocusGroupId(null);
      }}
      className="nodrag shrink-0 rounded px-1 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
    >
      显示全部
    </button>
  ) : null;
  const width = W[data.column];
  const detail = [data.footer, data.note, data.optionSummary && '备选 ' + data.optionSummary].filter(Boolean).join(' · ');
  const subtitle = data.icon === 'group' ? data.footer : detail;
  const isExit = data.column === 'exit';
  const options = data.optionSummary?.split(' · ').filter(item => !/^\d+ 个节点$/.test(item));
  const optionCount = options?.length && data.groups ? options.length : 0;
  const role = cardRole(data);
  const acceptsBodyDrop = Boolean(data.dropExit || data.groups);
  // Touch has no HTML5 drag: a long press on a chip opens 「移到…」 instead (right-click does the same)
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  const endPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
  };
  // A route chip: click to edit, drag onto an exit (card or VPS row), right-click / long-press to move
  const chipHandlers = (r: RouteChipData) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.stopPropagation();
      e.dataTransfer.setData(ROUTE_MIME, r.routeId);
      e.dataTransfer.effectAllowed = 'move';
    },
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation();
      if (press.current?.fired) {
        press.current = null;
        return;
      }
      if (!r.isFinal) data.onSelectRoute(r.routeId);
      else if (standalone) data.onSelectCard();
    },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      data.onOpenMove?.(r.routeId, e.clientX, e.clientY);
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === 'mouse') return;
      endPress();
      const { clientX, clientY } = e;
      const entry = { x: clientX, y: clientY, fired: false, timer: 0 };
      entry.timer = window.setTimeout(() => {
        entry.fired = true;
        data.onOpenMove?.(r.routeId, clientX, clientY);
      }, 500);
      press.current = entry;
    },
    onPointerMove: (e: React.PointerEvent) => {
      const p = press.current;
      if (p && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 8) endPress();
    },
    onPointerUp: endPress,
    onPointerCancel: endPress,
  });
  const [dragOverRow, setDragOverRow] = useState<number | null>(null);

  return (
    <div
      onDragOver={(e) => {
        if (acceptsBodyDrop && acceptsRoute(e)) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const routeId = e.dataTransfer.getData(ROUTE_MIME);
        if (!routeId) return;
        if (data.dropExit) {
          e.preventDefault();
          dropOnCard(routeId, data.dropExit);
        } else if (data.groups) {
          e.preventDefault();
          if (data.groups.length === 1)
            dropOnCard(routeId, {
              kind: 'policy',
              policyId: data.groups[0].id,
            });
          else setPendingRoute(routeId);
        }
      }}
      onClickCapture={(e) => {
        if (!data.clickWireRole) return;
        e.stopPropagation();
        e.preventDefault();
        // a VPS row that is a chain (its row or its dot) stands for that chain
        const row = (e.target as HTMLElement).closest?.('[data-chain-id]');
        data.onClickWireCard?.(id, row?.getAttribute('data-chain-id') ?? undefined);
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (data.onClickWireCard?.(id)) return;
        data.onSelectCard();
      }}
      onContextMenu={(e) => {
        if (!data.onOpenCardMenu) return;
        e.preventDefault();
        e.stopPropagation();
        data.onOpenCardMenu(e.clientX, e.clientY);
      }}
      data-role={role}
      data-child-pulse={data.childPulse && !data.pulse || undefined}
      data-column={data.column}
      className={`topology-card group relative rounded-xl border bg-[var(--bg-card,var(--bg-surface))] transition-colors ${
        data.clickWireRole === 'target'
          ? '!cursor-crosshair border-[var(--accent)]/60 hover:border-[var(--accent)] hover:ring-2 hover:ring-[var(--accent)]/40'
          : data.clickWireRole === 'anchor'
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/35 cursor-default'
            : data.placeholder
              ? 'border-dashed cursor-pointer hover:border-[var(--text-muted)]/60'
              : 'cursor-default'
      } ${
        dragOver
          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
          : data.clickWireRole === 'target' || data.clickWireRole === 'anchor'
            ? ''
            : data.selected
              ? 'border-[var(--accent)] ring-2 ring-[var(--accent-soft)]'
              : data.hit
                ? 'border-[var(--accent)]'
                : 'border-[var(--border-subtle)]'
      } ${
        data.pulse === 'new' ? 'agent-card-in' : data.pulse === 'gone' ? 'agent-card-out pointer-events-none' : ''
      }`}
      style={{
        width,
        minHeight: (() => {
          const edgeHandles = hasLandingPoolFooter ? data.handlesIn : Math.max(data.handlesIn, data.handlesOut);
          return Math.max(portHeight(edgeHandles), pendingRoute && data.groups ? 168 : 0);
        })(),
        opacity:
          (data.pulse && data.pulse !== 'gone') || data.childPulse
            ? 1
            : data.dimmed
              ? 0.42
              : data.clickWireRole === 'inactive'
                ? 0.45
                : data.unused && data.icon !== 'chain'
                  ? 0.6
                  : 1,
      }}
    >
      {data.pulse && data.pulse !== 'gone' && (
        <div key={data.pulseToken} className="agent-ring" aria-hidden>
          {data.pulseLabel && <span className="agent-label">{data.pulseLabel}</span>}
        </div>
      )}
      <div className="topology-head" style={data.landingNodes?.length ? { position: 'relative' } : undefined}>
        {/* A landing card has row handles. Anchor its subscription port to the header. */}
        {spreadHandles(
          data.handlesIn,
          'target',
          data.canConnectIn,
          id,
          data.onClickWireHandle,
          data.activeHandleId,
        )}
        <span className="topology-icon">
          {standalone?.kindLabel ? <RouteGlyph route={standalone} size={17} /> : <CardIcon icon={data.icon} />}
        </span>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            {...(standalone && chipHandlers(standalone))}
            className={`topology-title flex items-center gap-1 w-full rounded text-left focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${standalone ? 'nodrag' : ''} ${standalone && !standalone.enabled ? 'line-through opacity-50' : ''}`}
            aria-pressed={data.selected}
            data-covered={standalone?.covered || undefined}
            aria-label={data.title}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
            }}
            title={standalone?.tooltip || [data.title, data.badge, detail].filter(Boolean).join(' · ')}>
            {standalone?.warn && <AlertTriangle size={13} className="inline mr-1 text-[var(--warning)]" />}
            <span className="truncate">{data.title}</span>
            <NoteIcon text={standalone?.description ?? data.description}
              object={standalone ? { kind: 'route', id: standalone.routeId } : data.noteObject} />
          </button>
          {subtitle && (!isExit || data.icon === 'chain' || data.proxyTakeover || data.footer || groupsOpen) && (
            <div className="topology-detail" title={detail}>
              {data.onRefresh && data.badge && <span className="topology-badge">{data.badge} · </span>}
              {subtitle}
              {optionCount > 0 && <span className="topology-options"> · 备选 {optionCount} 项</span>}
            </div>
          )}
        </div>
        <div className={data.proxyTakeover && !data.aliasOf ? 'topology-actions topology-takeover' : 'topology-actions'}>
          {data.onAddAlias && (
            <button
              type="button"
              title="在另一处显示同一张卡片。两处共享配置，连线会自动连接较近的一张。"
              onClick={(e) => {
                e.stopPropagation();
                data.onAddAlias?.();
              }}
              className="topology-utility nodrag"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          )}
          {data.elsewhere ? (
            <button
              type="button"
              title={`查看其他图层的 ${data.elsewhere} 张关联卡片`}
              onClick={(e) => {
                e.stopPropagation();
                data.onOpenElsewhere?.(e.clientX, e.clientY);
              }}
              className="nodrag inline-flex items-center gap-0.5 rounded border border-[var(--accent)]/50 px-1 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
            >
              <ArrowUpRight className="h-3 w-3" />
              {data.elsewhere}
            </button>
          ) : null}
          {data.onRemoveFromBoard && (
            <button
              type="button"
              title="从此图层隐藏，保留配置"
              onClick={(e) => {
                e.stopPropagation();
                data.onRemoveFromBoard?.();
              }}
              className="topology-utility nodrag"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {data.aliasOf && (
            <span className="text-[12px] px-1.5 py-0.5 rounded border border-dashed border-[var(--border-subtle)] text-[var(--text-muted)]">
              同步显示
            </span>
          )}
          {data.onRemoveAlias && (
            <button
              type="button"
              title="隐藏这张卡片，保留原卡片和配置"
              onClick={(e) => {
                e.stopPropagation();
                data.onRemoveAlias?.();
              }}
              className="nodrag rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {data.proxyTakeover && !data.aliasOf && (
            <span
              className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-semibold text-white"
              title="应用草稿后，使用 PROXY 的分流会改走这里。"
            >
              PROXY 默认线路
            </span>
          )}
          {data.onConfigureChain && (
            <button
              type="button"
              className="nodrag topology-disclosure"
              title="选择前置和落地节点"
              onClick={(e) => {
                e.stopPropagation();
                data.onConfigureChain?.();
              }}
            >
              配置线路
              <ArrowRight size={13} />
            </button>
          )}
          {data.groups ? (
            <button
              type="button"
              className="nodrag topology-disclosure"
              aria-expanded={groupsOpen}
              title={groupsOpen ? '收起组合线路' : '展开组合线路，筛选分流或拖入规则'}
              onClick={(e) => {
                e.stopPropagation();
                if (groupsOpen) setFocusGroupId(null);
                setGroupsOpen(!groupsOpen);
              }}
            >
              <span className="truncate">{groupHit?.name ?? '组合线路'}</span>
              <ChevronDown size={13} className="shrink-0" />
            </button>
          ) : data.badge && !data.viaName && !data.aliasOf && !data.onRefresh && (
            <span className="topology-badge" title={detail}>
              {data.badge}
            </span>
          )}
          {data.onRefresh && (
            <button
              type="button"
              title="更新订阅：重新获取节点列表"
              aria-label={data.refreshing ? '更新中' : '更新订阅'}
              disabled={data.refreshing}
              onClick={(e) => {
                e.stopPropagation();
                data.onRefresh?.();
              }}
              className="nodrag topology-refresh"
            >
              <RefreshCw size={14} className={data.refreshing ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      </div>
      {data.subscriptionNotice && <div className="px-3 pb-2 text-xs text-[var(--map-muted)]">{data.subscriptionNotice}</div>}
      {data.viaName && (
        <div className="border-t border-[var(--map-border)] px-3 py-2 text-xs">
          <button
            type="button"
            title={`编辑前置 · ${data.viaName}`}
            className="nodrag flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-[var(--tone)] hover:bg-[var(--tint)]"
            onClick={(e) => {
              e.stopPropagation();
              if (data.viaChainId) editVia(data.viaChainId);
            }}
          >
            <span className="shrink-0 text-[var(--map-muted)]">前置</span>
            <span className="min-w-0 flex-1 break-all font-medium">{data.viaName}</span>
            <ChevronDown size={13} className="shrink-0" />
          </button>
          {data.unused && <p className="mt-1 px-1 text-[11px] text-[var(--map-muted)]">拖动右侧圆点，或点击选择分流</p>}
        </div>
      )}
      {data.groups && groupsOpen && (
        <div className="flex flex-wrap gap-1 px-3.5 pb-2">
          {data.groups.map((g) => (
            <button
              key={g.id}
              type="button"
              aria-pressed={focusGroup?.id === g.id}
              title={
                focusGroup?.id === g.id
                  ? `正在只看「${g.name}」；再点一次显示全部分流`
                  : `只看「${g.name}」的分流，并在右侧查看和编辑这个组；可将分流拖放至此处`
              }
              onClick={(e) => {
                e.stopPropagation();
                if (focusGroup?.id === g.id) {
                  setFocusGroupId(null);
                  return;
                }
                setFocusGroupId(g.id);
                data.onSelectPolicy(g.id);
              }}
              onDragOver={(e) => {
                if (acceptsRoute(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOverGroup(g.id);
                }
              }}
              onDragLeave={() => setDragOverGroup(null)}
              onDrop={(e) => {
                setDragOverGroup(null);
                const routeId = e.dataTransfer.getData(ROUTE_MIME);
                if (!routeId) return;
                e.preventDefault();
                e.stopPropagation();
                setDragOver(false);
                dropOnCard(routeId, { kind: 'policy', policyId: g.id });
              }}
              className={`nodrag max-w-full truncate text-[12px] px-1.5 py-0.5 rounded border transition-colors ${
                dragOverGroup === g.id || focusGroup?.id === g.id
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                  : g.hit
                    ? 'border-[var(--accent)] bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                    : 'border-transparent bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {g.name}<NoteIcon text={g.note} object={{ kind: 'policy', id: g.id }} />
              {routeCountByGroup.get(g.id) ? (
                <span className="ml-1 text-[11px] text-[var(--text-muted)]">{routeCountByGroup.get(g.id)}</span>
              ) : null}
            </button>
          ))}
        </div>
      )}

      {shownRoutes && shownRoutes.length === 0 && (data.column === 'exit' || focusGroup) && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-3.5 py-2 text-[12px] text-[var(--text-muted)]">
          <span className="truncate">{focusGroup ? `「${focusGroup.name}」暂无分流` : '暂无分流'}</span>
          {showAllButton}
        </div>
      )}

      {visibleRoutes && visibleRoutes.length > 0 && (
        <div className="topology-routes">
          {focusGroup && (
            <div className="flex w-full items-center justify-between text-xs text-[var(--text-muted)]">
              <span className="truncate">{focusGroup.name} · {shownRoutes?.length} 条分流</span>
              {showAllButton}
            </div>
          )}
          {visibleRoutes.map((r) => (
            <button
              key={r.routeId}
              type="button"
              {...chipHandlers(r)}
              data-covered={r.covered || undefined}
              title={r.description ? '' : r.tooltip}
              className={`topology-chip nodrag inline-flex items-center gap-1 max-w-full text-[12px] px-2 py-0.5 rounded-md border cursor-grab active:cursor-grabbing transition-colors ${
                r.hit
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                  : r.selected
                    ? 'border-[var(--text-muted)]/60 bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                    : r.isFinal
                      ? 'border-dashed border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                      : 'border-transparent bg-[var(--map-surface)] text-[var(--text-primary)]'
              } ${r.enabled ? '' : 'opacity-50 line-through'} ${r.pulse ? 'relative' : ''}`}
            >
              {r.pulse && <span key={data.pulseToken} className="agent-chip-flash" aria-hidden />}
              {r.warn && <span className="w-1.5 h-1.5 rounded-full bg-[var(--danger)] shrink-0" />}
              <RouteGlyph route={r} />
              <span className="truncate">{r.name}</span>
              <NoteIcon text={r.description} chipDetails={r.tooltip} object={{ kind: 'route', id: r.routeId }} />
            </button>
          ))}
          {hiddenRoutes > 0 && (
            <button
              type="button"
              className="nodrag topology-disclosure"
              aria-expanded={showAllRoutes}
              aria-label={showAllRoutes ? '收起分流' : `展开其余 ${hiddenRoutes} 条分流`}
              onClick={(e) => {
                e.stopPropagation();
                setShowAllRoutes(!showAllRoutes);
              }}
            >
              {showAllRoutes ? '收起' : `+${hiddenRoutes}`} <ChevronDown size={13} />
            </button>
          )}
        </div>
      )}

      {data.landingNodes && data.landingNodes.length > 0 && (
        <div className="topology-landing">
          {data.landingNodes.map((n, rowIdx) => {
            const rowInWired = data.wiredRowIn?.includes(rowIdx) ?? false;
            const rowOutWired = data.wiredRowOut?.includes(rowIdx) ?? false;
            const chainId = n.chainId;
            const editChainId = n.editChainId;
            const frontAction = n.onFilterFront ? '筛选前置' : '选择前置';
            const directRefs = !n.exitName ? (n.referencedBy ?? []) : [];
            const hasDirectRef = directRefs.length > 0;
            const directRefNames = directRefs.map((r) => r.name).join('、');
            const directRefPill =
              directRefs.length === 1
                ? `直连 · ${directRefs[0].name}`
                : `直连 · ${directRefs[0]?.name ?? ''} 等 ${directRefs.length} ${directRefs.every((r) => r.kind === 'policy') ? '组' : '处'}`;
            return (
              <React.Fragment key={n.name}>
              <div
                data-chain-id={chainId}
                onContextMenu={
                  chainId
                    ? (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        data.onOpenRowMenu?.(chainId, e.clientX, e.clientY);
                      }
                    : undefined
                }
                onMouseEnter={chainId || hasDirectRef ? () => data.onHoverRow?.(rowIdx) : undefined}
                onMouseLeave={chainId || hasDirectRef ? () => data.onHoverRow?.(null) : undefined}
                draggable={!n.exitName}
                onDragStart={(e) => {
                  e.stopPropagation();
                  e.dataTransfer.setData(LANDING_MIME, JSON.stringify({ subId: data.landingSubId, node: n.name }));
                  e.dataTransfer.effectAllowed = 'copy';
                }}
                // A separate chain card still owns its wires and route drops in a draft.
                onClick={
                  editChainId
                    ? (e) => {
                        e.stopPropagation();
                        if (n.onFilterFront) n.onFilterFront();
                        else editVia(editChainId);
                      }
                    : undefined
                }
                onDragOver={(e) => {
                  if (chainId && acceptsRoute(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    setDragOverRow(rowIdx);
                  }
                }}
                onDragLeave={() => setDragOverRow(null)}
                onDrop={(e) => {
                  setDragOverRow(null);
                  const routeId = e.dataTransfer.getData(ROUTE_MIME);
                  if (!chainId || !routeId) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOver(false);
                  data.onDropRoute(routeId, { kind: 'chain', chainId });
                }}
                title={
                  chainId
                    ? `${n.exitName} · 点击${frontAction}，或拖入分流`
                    : hasDirectRef
                      ? `${directRefNames} 直接使用此节点。点「配置」可添加中转节点。`
                      : n.exitName
                        ? `点击为「${n.exitName}」${frontAction}`
                        : '拖到空白处，新建落地线路'
                }
                className={`topology-row nodrag relative -mx-1.5 flex items-center justify-between gap-2 rounded px-1.5 text-[12px] ${
                  n.exitName ? '' : 'cursor-grab'
                } ${editChainId ? 'cursor-pointer hover:bg-[var(--bg-subtle)]/70' : hasDirectRef ? 'hover:bg-emerald-500/8' : ''} ${
                  dragOverRow === rowIdx
                    ? 'bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                    : n.selected
                      ? 'bg-[var(--bg-subtle)]'
                      : ''
                }`}
              >
                {n.pulse && <span key={data.pulseToken} className="agent-chip-flash" aria-hidden />}
                {/* This row's own line ends: only visible on rows that actually have a wire connected */}
                <Handle
                  id={`row-in-${rowIdx}`}
                  type="target"
                  position={Position.Left}
                  // a row that is a chain takes a group as its 前置 here, like the chain card did
                  isConnectable={Boolean(n.exitName)}
                  title={n.exitName ? `连接「${n.exitName}」的前置` : undefined}
                  onPointerDown={(e) => {
                    lastHandlePointerDown = { x: e.clientX, y: e.clientY };
                  }}
                  onClick={(e) => {
                    if (!n.exitName || !data.onClickWireHandle) return;
                    e.stopPropagation();
                    const dist = lastHandlePointerDown
                      ? Math.hypot(e.clientX - lastHandlePointerDown.x, e.clientY - lastHandlePointerDown.y)
                      : 0;
                    lastHandlePointerDown = null;
                    if (dist >= 6) return;
                    data.onClickWireHandle(id, `row-in-${rowIdx}`, 'target', e.clientX, e.clientY);
                  }}
                  style={{ left: -9 }}
                  className={
                    rowInWired || n.exitName
                      ? `!bg-[var(--port-color)] !border-0 ${
                          n.exitName ? 'topology-port !size-3 hover:!scale-125 hover:!bg-[var(--accent)] !cursor-crosshair' : '!size-2'
                        }`
                      : '!w-1 !h-1 !opacity-0 !pointer-events-none !border-0'
                  }
                />
                {/* A row that already is a chain: drag (or click) its right dot to a group to put that
                    chain in the group, the same as starting from the chain card */}
                <Handle
                  id={`row-out-${rowIdx}`}
                  type="source"
                  position={Position.Right}
                  isConnectable={Boolean(n.exitName)}
                  title={n.exitName ? `拖入组合线路，添加「${n.exitName}」` : undefined}
                  onPointerDown={(e) => {
                    lastHandlePointerDown = { x: e.clientX, y: e.clientY };
                  }}
                  onClick={(e) => {
                    if (!n.exitName || !data.onClickWireHandle) return;
                    e.stopPropagation();
                    const dist = lastHandlePointerDown
                      ? Math.hypot(e.clientX - lastHandlePointerDown.x, e.clientY - lastHandlePointerDown.y)
                      : 0;
                    lastHandlePointerDown = null;
                    if (dist >= 6) return;
                    data.onClickWireHandle(id, `row-out-${rowIdx}`, 'source', e.clientX, e.clientY);
                  }}
                  style={{ right: -9 }}
                  className={
                    rowOutWired || n.exitName
                      ? `!bg-[var(--port-color)] !border-0 ${
                          n.exitName ? 'topology-port !size-3 hover:!scale-125 hover:!bg-[var(--accent)] !cursor-crosshair' : '!size-2'
                        }`
                      : '!w-1 !h-1 !opacity-0 !pointer-events-none !border-0'
                  }
                />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {hasDirectRef && (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
                  )}
                  <span className="min-w-0">
                    <span className="flex min-w-0 items-center gap-1 text-[var(--text-primary)]" title={n.name}><span className="truncate">{n.name}</span>
                      {chainId && <NoteIcon text={n.description} object={{ kind: 'chain', id: chainId }} />}
                    </span>
                    {chainId && n.viaName && (
                      <button
                        type="button"
                        className="nodrag block max-w-full break-words text-left text-[11px] hover:underline"
                        aria-label={n.viaIsChain ? '前置 ' + n.viaName + '（链路） → ' + n.name : undefined}
                        title={`编辑前置 · ${n.viaName}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          editVia(chainId);
                        }}
                      >
                        {n.viaIsChain
                          ? <ChainDirection from={n.viaName} to={n.exitName?.split(/\s+经/)[0] || n.name} />
                          : <>前置 {n.viaName}</>}
                      </button>
                    )}
                  </span>
                </span>
                {n.exitName ? (
                  <button
                    type="button"
                    className="topology-chain nodrag shrink-0"
                    title={`${n.exitName} · ${frontAction}${n.frontLabel ? `（${n.frontLabel}）` : ''}`}
                    aria-label={`为「${n.exitName}」${frontAction}`}
                  >
                    {n.frontLabel ? <SlidersHorizontal size={12} className="shrink-0" /> : <Link2 size={13} className="shrink-0" />}
                    <span className="truncate">{n.exitName === `${n.name} 出口` ? n.frontLabel ?? frontAction : n.exitName}</span>
                  </button>
                ) : hasDirectRef ? (
                  <span className="flex shrink-0 items-center gap-1">
                    <span
                      title={`直接使用此节点的有 ${directRefNames}`}
                      className="max-w-[116px] truncate rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400"
                    >
                      {directRefPill}
                    </span>
                    <button
                      type="button"
                      title="设置中转节点或更换线路"
                      onClick={(e) => {
                        e.stopPropagation();
                        data.onCreateChain?.(n.name);
                      }}
                      className="nodrag shrink-0 rounded px-1.5 py-0.5 text-[11px] text-[var(--accent)] opacity-60 hover:bg-[var(--accent-soft)] hover:opacity-100"
                    >
                      配置
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    title="选择直连此节点或通过机场中转"
                    onClick={(e) => {
                      e.stopPropagation();
                      data.onCreateChain?.(n.name);
                    }}
                    className="nodrag shrink-0 rounded px-1.5 py-0.5 text-[11px] text-[var(--accent)] opacity-75 hover:bg-[var(--accent-soft)] hover:opacity-100"
                  >
                    配置
                  </button>
                )}
              </div>
              {n.routes && n.routes.length > 0 && (
                <div className="flex flex-wrap gap-1 pb-0.5 pl-3">
                  {n.routes.map((r) => (
                    <button
                      key={r.routeId}
                      type="button"
                      {...chipHandlers(r)}
                      data-covered={r.covered || undefined}
                      title={r.description ? '' : r.tooltip}
                      className={`topology-chip nodrag inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0 text-[11px] cursor-grab active:cursor-grabbing transition-colors ${
                        r.hit
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : r.selected
                            ? 'border-[var(--text-muted)]/60 bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                            : 'border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                      } ${r.enabled ? '' : 'opacity-50 line-through'} ${r.pulse ? 'relative' : ''}`}
                    >
                      {r.pulse && <span key={data.pulseToken} className="agent-chip-flash" aria-hidden />}
                      {r.warn && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--danger)]" />}
                      <RouteGlyph route={r} />
                      <span className="truncate">{r.isFinal ? '其他（FINAL）' : r.name}</span>
                      <NoteIcon text={r.description} chipDetails={r.tooltip} object={{ kind: 'route', id: r.routeId }} />
                    </button>
                  ))}
                </div>
              )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {pendingRoute && data.groups && (
        <div
          className="nodrag absolute inset-0 z-10 flex flex-col rounded-xl border border-[var(--accent)] bg-[var(--bg-surface)] p-3"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-2 flex items-center justify-between text-[12px] text-[var(--text-primary)]">
            <span className="font-medium">选择组合线路</span>
            <button
              type="button"
              title="取消"
              onClick={() => setPendingRoute(null)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5 overflow-auto">
            {data.groups.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => {
                  dropOnCard(pendingRoute, {
                    kind: 'policy',
                    policyId: g.id,
                  });
                  setPendingRoute(null);
                }}
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[13px] text-[var(--text-primary)] hover:border-[var(--accent)]"
              >
                {g.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {hasLandingPoolFooter && (
        <div
          className="relative flex items-center justify-between gap-2 rounded-b-xl border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-3.5 py-1.5 text-[11px] text-[var(--text-muted)]"
          style={{ minHeight: data.handlesOut > 2 ? data.handlesOut * 12 + 8 : 28 }}
          title="直接使用落地节点的线路从这里连出。"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500/80" aria-hidden />
            <span className="truncate">
              {directRefNodeCount > 0
                ? `直接使用了 ${directRefNodeCount} 个节点`
                : `${data.handlesOut} 处直接使用节点`}
            </span>
          </span>
          {spreadHandles(
            data.handlesOut,
            'source',
            data.canConnectOut,
            id,
            data.onClickWireHandle,
            data.activeHandleId,
          )}
        </div>
      )}

      {!hasLandingPoolFooter &&
        spreadHandles(
          data.handlesOut,
          'source',
          data.canConnectOut,
          id,
          data.onClickWireHandle,
          data.activeHandleId,
        )}
    </div>
  );
};

const NODE_TYPES = { card: CardComponent };

// ---------- Height estimate (replaced by measured heights after the first render) ----------

function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[\u0000-\u00ff]/.test(ch) ? 7.2 : 12.5;
  return w;
}

function estimateHeight(d: CardBase): number {
  let h = d.column === 'exit' ? 48 : 68;
  if (d.icon === 'route') return h;
  if (d.viaName) h += d.unused ? 64 : 41;
  if (d.routes?.length) {
    const inner = W[d.column] - 28;
    let x = 0;
    let rows = 1;
    for (const r of previewRoutes(d.routes)) {
      const w = Math.min(inner, textWidth(r.name) + (r.kindLabel ? 34 : 18));
      if (x && x + w > inner) {
        rows++;
        x = 0;
      }
      x += w + 4;
    }
    h += rows * 28 + 8;
  } else if (d.routes && d.column === 'exit') h += 36;
  if (d.landingNodes && d.landingNodes.length > 0) {
    h += d.landingNodes.filter((n) => n.viaName).length * 12;
    h += 12 + d.landingNodes.length * LANDING_ROW_H + d.landingNodes.filter((n) => n.routes?.length).length * 22;
    if (!d.aliasOf && d.landingNodes.some((n) => (n.referencedBy?.length ?? 0) > 0)) h += 30;
  }
  return Math.max(h, portHeight(Math.max(d.inCount, d.outCount)));
}

// ---------- Search ----------

/** Everything a person might type to find a route: its name, rule-set names / URLs, rule values. */
function routeSearchText(project: Project, route: Route): string {
  const parts = [route.name];
  for (const m of route.matches) {
    if (m.kind === 'ruleset') {
      const rs = project.settings.ruleSets.find((x) => x.id === m.ruleSetId);
      if (rs) parts.push(rs.name, rs.category ?? '', rs.shadowrocketUrl ?? '', rs.mihomo?.url ?? '');
    } else if (m.kind === 'rule') parts.push(m.value);
    else if (m.kind === 'preset') parts.push(m.preset === 'cn' ? '国内 中国 china cn' : '局域网 lan');
    else parts.push(m.line);
  }
  return parts.join('\n').toLowerCase();
}

// ---------- View ----------

export const TopologyOverview: React.FC<TopologyOverviewProps> = ({
  project,
  previewTarget,
  analysis,
  ruleSetCache,
  selected,
  onSelect,
  onChangeProject,
  onUndo,
  refreshingSubIds,
  onAddRoute,
  onCreatePolicy,
  onAddSubscription,
  onRefreshSubscription,
  onRefreshRuleSet,
  onCreateChainFromNode,
  onOpenLandingSetup,
  command,
}) => {
  const { open: openLineStyle } = useLineStyles();
  const layout = useMemo(() => project.layout?.overview ?? {}, [project.layout]);
  // 图层: null is 「主图层」
  const [boardId, setBoardId] = useActiveBoard(project);
  const board = useMemo(() => findBoard(project, boardId), [project, boardId]);
  const isSandbox = board?.mode === 'sandbox';
  const expandedRoutes = (board ?? layout).expandedRoutes;
  const dismissAgent = useDismissAgentSpotlight();
  const proxyTakeoverExit = isSandbox ? (board?.draft?.proxyTakeoverExit ?? null) : null;
  const effectiveProject = useMemo(
    () => (isSandbox && board ? projectForBoard(project, board.id) : project),
    [project, board, isSandbox],
  );
  const commitEffective = useCallback(
    (updater: (p: Project) => Project) => {
      if (isSandbox && board) {
        return onChangeProject((p) => commitOnBoard(p, board.id, updater));
      }
      return onChangeProject(updater);
    },
    [isSandbox, board, onChangeProject],
  );
  const triggerUndo = useCallback(() => {
    if (onUndo) {
      onUndo();
    } else {
      showToast({ message: `请按 ${shortcut('Z')} 撤销刚才的操作`, variant: 'info' });
    }
  }, [onUndo]);

  const [aggregateAt, setAggregateAt] = useState<{x:number; y:number} | null>(null);
  const [bulkSource, setBulkSource] = useState<ExitRef | null>(null);
  const [showLocalOnAll, setShowLocalOnAll] = useState(false);
  const [localTargetsOnAll, setLocalTargetsOnAll] = useState<string[]>([]);
  useEffect(() => {
    setShowLocalOnAll(false);
    setLocalTargetsOnAll([]);
  }, [project.id]);

  // Interactive modals (wire config, split route, apply sandbox)
  const [pendingWire, setPendingWire] = useState<{
    connection: PendingWireConnection;
    replaceWire?: { oldSourceKey: string; oldTargetKey: string };
  } | null>(null);
  const [splitModal, setSplitModal] = useState<{
    parentRouteId?: string | null;
    exitRef?: ExitRef | null;
  } | null>(null);
  const [editingFront, setEditingFront] = useState<ReturnType<typeof chainFront>>(null);
  useEffect(() => setEditingFront(null), [project.id, boardId]);
  const sharedFront = editingFront && isSharedFront(effectiveProject, project, editingFront);


  const overview = useMemo(
    () => buildOverview(effectiveProject, {
      disableStacking: isSandbox, defaultFlow: true, hideUnusedBuiltins: !board,
    }),
    [effectiveProject, isSandbox, board],
  );
  const openElsewhereRef = useRef<(from: string, keys: string[], x: number, y: number) => void>(() => {});
  // Set after layout (needs positions); read lazily so the card list does not depend on it
  const onAddAliasRef = useRef<(key: string) => void>(() => {});
  const openMoveRef = useRef<(routeId: string, x: number, y: number) => void>(() => {});
  const openCardMenuRef = useRef<(cardKey: string, x: number, y: number) => void>(() => {});
  const [hovered, setHovered] = useState<string | null>(null);
  // the VPS row (a chain) under the pointer, so hovering it lights only that chain's path
  const [hoveredRow, setHoveredRow] = useState<{ key: string; row: number } | null>(null);
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<'layers' | 'search' | 'cards' | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!panel) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (!(e instanceof KeyboardEvent) && panelRef.current?.contains(e.target as globalThis.Node)) return;
      setPanel(null);
      setQuery('');
    };
    window.addEventListener('pointerdown', close, { capture: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, { capture: true });
      window.removeEventListener('keydown', close);
    };
  }, [panel]);

  const q = query.trim().toLowerCase();
  const routeHits = useMemo(() => {
    const out = new Set<string>();
    if (!q) return out;
    for (const r of effectiveProject.routes) if (routeSearchText(effectiveProject, r).includes(q)) out.add(r.id);
    if ('其他（final） 兜底 默认线路'.includes(q) || 'final'.includes(q)) out.add('__FINAL__');
    return out;
  }, [effectiveProject, q]);

  const warnRouteIds = useMemo(() => {
    const out = new Set<string>();
    if (isSandbox) return out;
    for (const issue of analysis?.issues ?? []) {
      if (issue.ref.kind === 'route' && (issue.severity === 'error' || issue.severity === 'warning')) {
        out.add(issue.ref.id);
      }
    }
    return out;
  }, [analysis, isSandbox]);

  const handleToggleProxyTakeover = useCallback(
    (exitRef: ExitRef, label: string, currentlyActive: boolean) => {
      if (!board || board.mode !== 'sandbox') return;
      const targetBoardId = board.id;
      onChangeProject((p) => setSandboxProxyTakeover(p, targetBoardId, currentlyActive ? null : exitRef));
      showUndoToast(
        currentlyActive
          ? `已取消 PROXY 默认线路「${label}」`
          : `应用后 PROXY 将改走「${label}」`,
        triggerUndo,
      );
    },
    [board, onChangeProject, triggerUndo],
  );

  const handleDropRoute = useCallback(
    (routeId: string, exit: ExitRef) => {
      if (routeId === '__FINAL__') {
        commitEffective((p) => setFinalExit(p, exit));
      } else {
        commitEffective((p) => setRouteExits(p, routeId, [exit]));
      }
      const name =
        routeId === '__FINAL__' ? 'FINAL' : (effectiveProject.routes.find((r) => r.id === routeId)?.name ?? '分流');
      showUndoToast(`已更新「${name}」的线路`, triggerUndo);
    },
    [effectiveProject, commitEffective, triggerUndo],
  );

  const covered = useMemo(() => coveredExceptions(effectiveProject, analysis), [effectiveProject, analysis]);
  const flow = useMemo(() => buildOverviewFlow(effectiveProject, overview, expandedRoutes),
    [effectiveProject, overview, expandedRoutes]);
  const { links } = flow;

  // Card contents (every card in effectiveProject + local:device entry card)
  const allCards = useMemo(() => {
    const incoming = new Set(links.map((l) => l.to));
    const outgoing = new Set(links.map((l) => l.from));
    const countOf = (key: string, side: 'from' | 'to') => links.filter((l) => l[side] === key).length;
    const nameHit = (name: string | undefined) => Boolean(q && name && name.toLowerCase().includes(q));
    const routeTargetsHit = (policyId: string) =>
      effectiveProject.routes.some(
        (r) => routeHits.has(r.id) && r.target.kind === 'policy' && r.target.policyId === policyId,
      ) ||
      (routeHits.has('__FINAL__') &&
        effectiveProject.final.kind === 'policy' &&
        effectiveProject.final.policyId === policyId);
    const subName = (id: string) => effectiveProject.subscriptions.find((s) => s.id === id)?.name ?? '订阅';
    const defaultLine = getDefaultLine(effectiveProject);
    const groupSummary = (p: Project['policies'][number]) => {
      const first = p.members[0];
      if (defaultLine.kind === 'policy' && defaultLine.policyId === p.id) {
        return POLICY_TYPE_LABEL[p.type] + ' · 默认';
      }
      if (p.type === 'select' && first && first.kind !== 'filter') {
        if (first.kind === 'builtin') return lineLabel(effectiveProject, first);
        return '默认 ' + lineLabel(effectiveProject, first);
      }
      const builtins = p.members.flatMap(m => m.kind === 'builtin' ? [m.name] : []);
      const count = summarizePolicyMembers(effectiveProject, p);
      return [count === '0 个节点' && builtins.length ? '' : count, ...builtins].filter(Boolean).join(' · ');
    };
    const selectedPolicyId = selected?.kind === 'policy' ? selected.id : null;
    const routesById = new Map(effectiveProject.routes.map(r => [r.id, r]));
    const mainRoutes = isSandbox ? new Map(project.routes.map(r => [r.id, r])) : routesById;

    const hasLocalOnCanvas = board ? board.cards.includes(LOCAL_DEVICE_KEY) : showLocalOnAll;
    const hasSandboxProxyCard = isSandbox && Boolean(board?.cards.includes('builtin:PROXY'));
    const policyCardKeyById = new Map<string, string>();
    for (const ex of overview.exits) {
      if (ex.card.kind === 'stack') {
        for (const pid of ex.card.policyIds) policyCardKeyById.set(pid, ex.card.key);
      } else if (ex.card.kind === 'policy') {
        policyCardKeyById.set(ex.card.policyId, ex.card.key);
      }
    }

    const describe = (card: OverviewCard): Omit<CardBase, 'column' | 'routes' | 'unused'> => {
      // Visual flow is left→right: 本机 → 节点来源 (l.to) → 前置/组合线路 → 线路 → 出口与分流 (l.from)
      const base = {
        selected: false,
        optionSummary: flow.options.get(card.key),
        hasIn: outgoing.has(card.key),
        hasOut: incoming.has(card.key),
        inCount: countOf(card.key, 'from'),
        outCount: countOf(card.key, 'to'),
        canConnectIn: card.kind === 'policy' || card.kind === 'chain',
        canConnectOut:
          card.kind === 'policy' || card.kind === 'chain' || card.kind === 'sub' || card.kind === 'manual',
        dropExit: null as ExitRef | null,
        onSelectCard: () => {},
        onSelectPolicy: (id: string) => onSelect({ kind: 'policy', id }),
        onSelectRoute: (id: string) => onSelect({ kind: 'route', id }),
        onDropRoute: handleDropRoute,
        onOpenMove: (routeId: string, x: number, y: number) => openMoveRef.current(routeId, x, y),
      };
      switch (card.kind) {
        case 'policy': {
          const p = cardPolicies(effectiveProject, card)[0];
          const polExit: ExitRef = { kind: 'policy', policyId: card.policyId };
          const isTakeover = Boolean(proxyTakeoverExit && sameExitRef(proxyTakeoverExit, polExit));
          return {
            ...base,
            icon: 'group',
            description: p?.note,
            noteObject: { kind: 'policy', id: card.policyId },
            title: p?.name ?? '组合线路',
            proxyTakeover: isTakeover,
            ...(isSandbox && board && !p?.autoForRouteId
              ? {
                  onToggleProxyTakeover: () =>
                    handleToggleProxyTakeover(polExit, p?.name ?? '组合线路', isTakeover),
                }
              : {}),
            footer: p ? groupSummary(p) : undefined,
            selected: selectedPolicyId === card.policyId,
            dropExit: polExit,
            onSelectCard: () => onSelect({ kind: 'policy', id: card.policyId }),
          };
        }
        case 'stack': {
          const ps = cardPolicies(effectiveProject, card);
          const names = ps.map((p) => p.name);
          return {
            ...base,
            icon: 'group',
            // People remember group names, not counts: lead with the names
            title: `${names[0]} 等 ${names.length} 项`,
            note: `${names.length} 条线路成员相同，拖入分流后可单选`,
            groups: ps.map((p) => ({
              id: p.id,
              name: p.name,
              note: p.note, hit: nameHit(p.name) || routeTargetsHit(p.id),
            })),
            hit: ps.some((p) => nameHit(p.name)),
            footer: ps[0] ? groupSummary(ps[0]) : undefined,
            selected: Boolean(selectedPolicyId && card.policyIds.includes(selectedPolicyId)),
            onSelectCard: () => {
              if (card.policyIds[0]) onSelect({ kind: 'policy', id: card.policyIds[0] });
            },
          };
        }
        case 'chain': {
          const c = effectiveProject.chains.find((x) => x.id === card.chainId);
          const landing =
            c?.landing.kind === 'sub'
              ? c.landing.nodeName
              : effectiveProject.manualNodes.find((n) => c?.landing.kind === 'manual' && n.id === c.landing.manualNodeId)?.name;
          const chainExit: ExitRef = { kind: 'chain', chainId: card.chainId };
          const isTakeover = Boolean(proxyTakeoverExit && sameExitRef(proxyTakeoverExit, chainExit));
          return {
            ...base,
            icon: 'chain',
            description: c?.note,
            noteObject: { kind: 'chain', id: card.chainId },
            title: c?.name ?? '线路',
            viaName: c ? resolveExitRefName(effectiveProject, c.via) ?? '前置不可用' : undefined,
            viaChainId: card.chainId,
            badge: '线路',
            proxyTakeover: isTakeover,
            ...(isSandbox && board
              ? {
                  onToggleProxyTakeover: () =>
                    handleToggleProxyTakeover(chainExit, c?.name ?? '线路', isTakeover),
                }
              : {}),
            note: landing ? `落地 ${landing}` : undefined,
            selected: selected?.kind === 'chain' && selected.id === card.chainId,
            dropExit: chainExit,
            onSelectCard: () => onSelect({ kind: 'chain', id: card.chainId }),
          };
        }
        case 'builtin':
          return {
            ...base,
            icon: `builtin-${card.name}` as CardBase['icon'],
            title: card.name === 'PROXY' ? 'PROXY' : BUILTIN_LABEL[card.name],
            badge: card.name === 'PROXY' ? BUILTIN_LABEL.PROXY : undefined,
            canConnectIn: isSandbox && card.name === 'PROXY',
            note:
              card.name === 'PROXY'
                ? isSandbox
                  ? '连接线路，应用后替换 PROXY。'
                  : '使用客户端当前节点'
                : card.name === 'REJECT'
                  ? '阻止连接，常用于广告与追踪'
                  : '不走代理直接连接；点击可分配分流',
            selected: selected?.kind === 'builtin' && selected.name === card.name,
            onSelectCard: () => onSelect({ kind: 'builtin', name: card.name }),
            dropExit: { kind: 'builtin', name: card.name },
          };
        case 'node': {
          const n = card.exit.node;
          const name =
            n.kind === 'sub'
              ? n.nodeName
              : (effectiveProject.manualNodes.find((m) => m.id === n.manualNodeId)?.name ?? '手动节点');
          return {
            ...base,
            icon: 'node',
            title: name,
            badge: '单个节点',
            note: n.kind === 'sub' ? `订阅：${subName(n.subscriptionId)}` : '手动节点',
            dropExit: card.exit,
          };
        }
        case 'sub': {
          const s = effectiveProject.subscriptions.find((x) => x.id === card.subscriptionId);
          const count = usableNodeCount(s?.cache?.nodes);
          return {
            ...base,
            icon: 'sub',
            title: s?.name ?? '订阅',
            badge: s?.kind === 'landing' ? '落地' : undefined,
            canConnectIn: s?.kind === 'landing' ? true : hasLocalOnCanvas,
            // A VPS card is wired by its rows (each row a chain), not as a whole
            canConnectOut: s?.kind !== 'landing',
            note: `${count} 个节点`,
            subscriptionNotice: subscriptionNotice(s?.cache?.nodes),
            selected: selected?.kind === 'subscription' && selected.id === card.subscriptionId,
            onSelectCard: () => onSelect({ kind: 'subscription', id: card.subscriptionId }),
            refreshing: refreshingSubIds.has(card.subscriptionId),
            onRefresh: () => onRefreshSubscription(card.subscriptionId),
            // 落地 (VPS) nodes become exits through a chain or direct exit; hide traffic/expiry info pseudo-nodes
            ...(s?.kind === 'landing'
              ? {
                  landingSubId: s.id,
                  onSelectChain: (id: string) => onSelect({ kind: 'chain', id }),
                  landingNodes: (s.cache?.nodes ?? [])
                    .map((n) => {
                      const chain = effectiveProject.chains.find(
                        (c) =>
                          c.landing.kind === 'sub' &&
                          c.landing.subscriptionId === s.id &&
                          c.landing.nodeName === n.name,
                      );
                      const referencedBy = computeLandingNodeReferences(
                        effectiveProject,
                        s.id,
                        n,
                        policyCardKeyById,
                      );
                      const front = chain && chainFront(effectiveProject, chain);
                      return {
                        name: n.name,
                        exitName: chain?.name,
                        editChainId: chain?.id,
                        frontLabel: front ? filterLabel(front.filter) : undefined,
                        onFilterFront: front ? () => setEditingFront(front) : undefined,
                        referencedBy: referencedBy.length > 0 ? referencedBy : undefined,
                      };
                    })
                    .filter((row) => Boolean(row.exitName || row.referencedBy?.length) || !isInfoNodeName(row.name)),
                  onHoverRow: (row: number | null) => setHoveredRow(row === null ? null : { key: card.key, row }),
                  onCreateChain: (nodeName: string) => onCreateChainFromNode(s.id, nodeName),
                }
              : {}),
          };
        }
        case 'manual':
          return {
            ...base,
            icon: 'manual',
            title: '手动节点',
            canConnectIn: hasLocalOnCanvas,
            note: `${effectiveProject.manualNodes.length} 个节点`,
          };
      }
    };

    const selectedRouteId = selected?.kind === 'route' ? selected.id : null;
    // "+ 新建分流" goes to this card's exit (a stack: its first group; the dialog lets you change it)
    const addRouteFor = (card: OverviewCard): Pick<CardBase, 'onAddRoute' | 'addRouteLabel'> => {
      if (card.kind === 'stack')
        return {
          onAddRoute: () => onAddRoute({ kind: 'policy', policyId: card.policyIds[0] }),
        };
      if (card.kind === 'policy')
        return {
          onAddRoute: () => onAddRoute({ kind: 'policy', policyId: card.policyId }),
        };
      if (card.kind === 'chain')
        return {
          onAddRoute: () => onAddRoute({ kind: 'chain', chainId: card.chainId }),
        };
      if (card.kind === 'builtin')
        return {
          onAddRoute: () => onAddRoute({ kind: 'builtin', name: card.name }),
        };
      return {};
    };
    const exitRefOfCard = (card: OverviewCard): ExitRef | null => {
      if (card.kind === 'policy') return { kind: 'policy', policyId: card.policyId };
      if (card.kind === 'stack' && card.policyIds[0]) return { kind: 'policy', policyId: card.policyIds[0] };
      if (card.kind === 'chain') return { kind: 'chain', chainId: card.chainId };
      if (card.kind === 'builtin') return { kind: 'builtin', name: card.name };
      return null;
    };
    const list: { key: string; data: CardBase }[] = [];
    for (const ex of overview.exits) {
      const firstRealRoute = ex.routes.find((r) => !r.isFinal);
      const cardExitRef = exitRefOfCard(ex.card);
      const desc = describe(ex.card);
      // Terminal exit cards on the far right only show a left port (unless already feeding another
      // card, or on a sandbox layer where 原 PROXY is present to connect takeover). A chain keeps its
      // right port: putting a chain that routes use into a group (AI → 美西出口) starts there.
      const exitCanOut =
        ex.card.kind === 'chain' ||
        (ex.card.kind === 'policy' && (incoming.has(ex.card.key) || hasSandboxProxyCard));
      list.push({
        key: ex.card.key,
        data: {
          ...desc,
          canConnectOut: exitCanOut,
          ...addRouteFor(ex.card),
          ...(firstRealRoute && cardExitRef
            ? {
                onSplitRoute: () =>
                  setSplitModal({ parentRouteId: firstRealRoute.routeId, exitRef: cardExitRef }),
              }
            : {}),
          column: 'exit',
          routes: ex.routes.map((r) => {
            const route = r.isFinal ? undefined : routesById.get(r.routeId);
            const parent = route?.exceptionOf ? routesById.get(route.exceptionOf) : undefined;
            const mainParent = route?.exceptionOf && !parent ? mainRoutes.get(route.exceptionOf) : undefined;
            const label = route && routePresentation(effectiveProject, route, parent ?? mainParent, mainParent ? project : effectiveProject);
            const coverage = covered.get(r.routeId);
            return {
              ...r,
              covered: !!coverage,
              description: route?.note?.trim(),
              name: label?.fullName ?? r.name,
              tooltip: r.isFinal ? '其他流量 · 拖放或右键更换默认线路' : label && [
                label.fullName,
                coverage && (coverage.partial ? '部分规则已被上方规则覆盖' : '已被上方规则覆盖'),
                label.tooltip,
                '单击编辑，右键展开或更换线路',
              ].filter(Boolean).join('\n'),
              warn: warnRouteIds.has(r.routeId),
              selected: r.routeId === selectedRouteId,
              hit: routeHits.has(r.routeId),
            };
          }),
        },
      });
    }
    for (const it of overview.inner) {
      const d = describe(it.card);
      list.push({
        key: it.card.key,
        data: {
          ...d,
          ...addRouteFor(it.card),
          addRouteLabel: '新建分流',
          column: 'inner',
          unused: it.unused,
          // A chain nothing uses yet is usually new: guide dragging its right port into a policy group
          note: it.unused
            ? it.card.kind === 'chain'
              ? d.note
              : '暂无分流 · 点击选择分流或拖动圆点连线'
            : d.note,
        },
      });
    }
    for (const src of overview.sources) {
      list.push({ key: src.key, data: { ...describe(src), column: 'source' } });
    }
    // Local device entry card (本机流量入口): always available on sandbox/view layers or toggled on 主图层
    if (board ? board.cards.includes(LOCAL_DEVICE_KEY) : showLocalOnAll) {
      list.push({
        key: LOCAL_DEVICE_KEY,
        data: {
          column: 'source',
          icon: 'local',
          title: '本机流量入口',
          note: '连接订阅或线路',
          onConfigureChain: onOpenLandingSetup,
          selected: false,
          hasIn: false,
          hasOut: true,
          inCount: 0,
          outCount: 0,
          canConnectIn: false,
          canConnectOut: true,
          dropExit: null,
          onSelectCard: () => onSelect(null),
          onSelectPolicy: () => {},
          onSelectRoute: () => {},
          onDropRoute: handleDropRoute,
        },
      });
    }
    if (!board && effectiveProject.subscriptions.length === 0) {
      list.push({
        key: 'add:subscription',
        data: {
          column: 'source',
          icon: 'add',
          title: '添加订阅',
          note: '添加订阅后，节点来源显示在此处',
          placeholder: true,
          selected: false,
          hasIn: false,
          hasOut: false,
          inCount: 0,
          outCount: 0,
          canConnectIn: false,
          canConnectOut: false,
          dropExit: null,
          onSelectCard: onAddSubscription,
          onSelectPolicy: () => {},
          onSelectRoute: () => {},
          onDropRoute: handleDropRoute,
        },
      });
    }
    for (const it of list) {
      if (!it.data.groups && !it.data.placeholder) it.data.hit = nameHit(it.data.title);
    }

    // 分身: extra cards for a source / sub-group feeding many consumers; lines pick the nearest one
    const byKey = new Map(list.map((it) => [it.key, it]));
    for (const it of list) {
      if (it.data.outCount > 0 && !it.data.groups && !it.data.placeholder && it.key !== LOCAL_DEVICE_KEY) {
        it.data.onAddAlias = () => onAddAliasRef.current(it.key);
      }
    }
    for (const a of layout.aliases ?? []) {
      const orig = byKey.get(a.of);
      if (!orig) continue;
      list.push({
        key: aliasKey(a.id),
        data: {
          ...orig.data,
          aliasOf: a.of,
          canConnectIn: false,
          canConnectOut: orig.data.canConnectOut,
          note: '与原卡片共享设置，连线自动就近连接',
          routes: undefined,
          groups: undefined,
          landingNodes: undefined,
          onHoverRow: undefined,
          onCreateChain: undefined,
          onAddRoute: undefined,
          onSplitRoute: undefined,
          onRefresh: undefined,
          onAddAlias: undefined,
          unused: false,
          onRemoveAlias: () => onChangeProject((p) => removeOverviewAlias(p, a.id)),
        },
      });
    }
    return list;
  }, [
    layout,
    links,
    flow,
    overview,
    project.routes,
    effectiveProject,
    board,
    isSandbox,
    proxyTakeoverExit,
    handleToggleProxyTakeover,
    showLocalOnAll,
    selected,
    q,
    routeHits,
    warnRouteIds,
    covered,
    onSelect,
    handleDropRoute,
    refreshingSubIds,
    onRefreshSubscription,
    onAddRoute,
    onAddSubscription,
    onCreateChainFromNode,
    onOpenLandingSetup,
    onChangeProject,
  ]);

  // On a 图层: only its cards, lines between them, and a mark on cards that connect to others
  const onBoard = useMemo(() => (board ? new Set(board.cards) : null), [board]);
  const baseCards = useMemo(() => {
    const attachMenu = (list: typeof allCards) =>
      list.map((c) => {
        const hasActions = Boolean(
          c.data.onAddRoute ||
            c.data.onSplitRoute ||
            c.data.onToggleProxyTakeover ||
            c.data.onAddAlias ||
            c.data.onRefresh ||
            c.data.onRemoveAlias ||
            c.data.onRemoveFromBoard,
        );
        if (!hasActions) return c;
        return {
          key: c.key,
          data: {
            ...c.data,
            onOpenCardMenu: (x: number, y: number) => openCardMenuRef.current(c.key, x, y),
          },
        };
      });
    // Only direct connections use the local network.
    const withLocalNet = (list: typeof allCards) => {
      const usesDirect = links.some(l => l.to === LOCAL_NET_KEY &&
        list.some(c => !c.data.aliasOf && (c.key === l.from || c.data.landingNodes?.some(n => n.chainId && 'chain:' + n.chainId === l.from))));
      if (!usesDirect) return list;
      const card: (typeof allCards)[number] = {
        key: LOCAL_NET_KEY,
        data: {
          column: 'source',
          icon: 'network',
          title: '本地网络',
          badge: '直连',
          note: '从本机网络直接访问',
          selected: false,
          hasIn: false,
          hasOut: true,
          inCount: 0,
          outCount: 0,
          canConnectIn: false,
          canConnectOut: false,
          dropExit: null,
          onSelectCard: () => onSelect({ kind: 'builtin', name: 'DIRECT' }),
          onSelectPolicy: () => {},
          onSelectRoute: () => {},
          onDropRoute: handleDropRoute,
        },
      };
      return [...list, card];
    };
    // A chain whose landing node is a row of a VPS card on screen is drawn as that row: the row
    // already shows its 前置 coming in, so a card of its own would draw the same thing twice.
    // Routes that use the chain directly show as chips on the row.
    const foldChains = (list: typeof allCards) => {
      // A 草稿 layer keeps chain cards: a chain can take over 原 PROXY there, set on its own card
      if (isSandbox) return list;
      const byKey = new Map(list.filter((c) => !c.data.aliasOf).map((c) => [c.key, c]));
      const folded = new Set<string>();
      const withRows = list.map((c) => {
        if (c.data.aliasOf || !c.data.landingNodes?.length || !c.data.landingSubId) return c;
        const subId = c.data.landingSubId;
        let changed = false;
        const rows = c.data.landingNodes.map((n) => {
          const chain = effectiveProject.chains.find(
            (ch) => ch.landing.kind === 'sub' && ch.landing.subscriptionId === subId && ch.landing.nodeName === n.name,
          );
          const chainCard = chain ? byKey.get(`chain:${chain.id}`) : undefined;
          if (!chain || !chainCard) return n;
          folded.add(chainCard.key);
          changed = true;
          const { viaName } = chainCard.data;
          return {
            ...n,
            chainId: chain.id,
            description: chain.note,
            viaName,
            viaIsChain: chain.via.kind === 'chain',
            routes: chainCard.data.routes,
            selected: chainCard.data.selected,
            onAddRoute: chainCard.data.onAddRoute,
            onSplitRoute: chainCard.data.onSplitRoute,
          };
        });
        if (!changed) return c;
        const hitRows = rows.flatMap((n, i) =>
          n.routes?.some((r) => r.hit) || (q && n.chainId && n.exitName?.toLowerCase().includes(q)) ? [i] : [],
        );
        const rowHit = hitRows.length > 0;
        return {
          key: c.key,
          data: {
            ...c.data,
            landingNodes: rows,
            hit: c.data.hit || rowHit,
            hitSelf: c.data.hit,
            hitRows,
            onOpenRowMenu: (chainId: string, x: number, y: number) => openCardMenuRef.current(`chain:${chainId}`, x, y),
            onHoverRow: (row: number | null) => setHoveredRow(row === null ? null : { key: c.key, row }),
          },
        };
      });
      if (folded.size === 0) return list;
      return withRows.filter((c) => !folded.has(c.key) && !(c.data.aliasOf && folded.has(c.data.aliasOf)));
    };
    if (!onBoard || !board) return withLocalNet(foldChains(attachMenu(allCards)));
    const exists = new Set(allCards.map((c) => c.key));
    return withLocalNet(foldChains(attachMenu(
      allCards
        .filter((c) => !c.data.aliasOf && !c.data.placeholder && onBoard.has(c.key))
        .map((c) => {
          const away = isSandbox
            ? []
            : [
                ...new Set(
                  links
                    .filter((l) => (l.from === c.key ? !onBoard.has(l.to) : l.to === c.key && !onBoard.has(l.from)))
                    .map((l) => (l.from === c.key ? l.to : l.from))
                    .filter((k) => exists.has(k)),
                ),
              ];
          return {
            key: c.key,
            data: {
              ...c.data,
              onAddAlias: undefined,
              elsewhere: away.length || undefined,
              onOpenElsewhere: away.length
                ? (x: number, y: number) => openElsewhereRef.current(c.key, away, x, y)
                : undefined,
              onRemoveFromBoard: () => onChangeProject((p) => removeCardFromBoard(p, board.id, c.key)),
            },
          };
        }),
    )));
  }, [
    allCards,
    onBoard,
    board,
    isSandbox,
    links,
    onChangeProject,
    onSelect,
    handleDropRoute,
    effectiveProject.chains,
    q,
  ]);

  // All routes start as chips, including direct routes, rejections and the
  // fallback. Split only explicit choices; a folded VPS row is a chain too.
  const columns = flow.columns;
  const cards = useMemo(() => {
    if (!expandedRoutes?.length) return baseCards;
    const expanded = new Set(expandedRoutes);
    const extra: typeof baseCards = [];
    const hosts = baseCards.map(card => {
      const { data, key } = card;
      if (data.aliasOf) return card;
      const detach = (routes?: RouteChipData[]) => {
        if (!routes?.some(r => expanded.has(r.routeId))) return routes;
        const kept: RouteChipData[] = [];
        for (const route of routes) {
          if (!expanded.has(route.routeId)) {
            kept.push(route);
            continue;
          }
          const stop = key === 'builtin:REJECT';
          extra.push({
            key: 'route:' + route.routeId,
            data: {
              column: 'exit', icon: 'route', title: route.isFinal ? '其他' : route.name,
              badge: route.isFinal ? 'FINAL' : undefined,
              selected: route.selected, hit: route.hit, routes: [route],
              canConnectIn: false, canConnectOut: false, hasIn: !stop, hasOut: stop,
              inCount: stop ? 0 : 1, outCount: stop ? 1 : 0, dropExit: null,
              onSelectCard: route.isFinal ? data.onSelectCard : () => data.onSelectRoute(route.routeId),
              onSelectPolicy: data.onSelectPolicy, onSelectRoute: data.onSelectRoute,
              onDropRoute: data.onDropRoute, onOpenMove: data.onOpenMove,
              onOpenCardMenu: (x, y) => data.onOpenMove?.(route.routeId, x, y),
            },
          });
        }
        return kept.length ? kept : undefined;
      };
      return { key, data: {
        ...data, routes: detach(data.routes),
        landingNodes: data.landingNodes?.map(row => ({ ...row, routes: detach(row.routes) })),
      } };
    });
    return [...hosts, ...extra];
  }, [baseCards, expandedRoutes]);

  const allRowLinks = useMemo(() => {
    const visibleKeySet = new Set(cards.map((c) => c.key));
    const shown = (key: string) => key.startsWith('route:') ? visibleKeySet.has(key) : onBoard?.has(key);
    const base = onBoard ? links.filter(l => shown(l.from) && (l.to === LOCAL_NET_KEY || shown(l.to))) : links;
    const extra: FlowLink[] = [];
    const localTargets = board
      ? (board.localEntryTargets ?? [])
      : showLocalOnAll
        ? localTargetsOnAll
        : [];
    // chains drawn as a row of a VPS card on screen (their lines are moved onto that row below)
    const rowChainKeys = new Set(
      cards.flatMap((c) => (c.data.aliasOf ? [] : (c.data.landingNodes ?? []).flatMap((n) => (n.chainId ? [`chain:${n.chainId}`] : [])))),
    );
    if (visibleKeySet.has(LOCAL_DEVICE_KEY) && localTargets.length > 0) {
      for (const t of localTargets) {
        if (visibleKeySet.has(t) || rowChainKeys.has(t)) extra.push({ from: t, to: LOCAL_DEVICE_KEY, kind: 'default' });
      }
    }
    if (isSandbox && proxyTakeoverExit && visibleKeySet.has('builtin:PROXY')) {
      const takeoverSourceKey =
        proxyTakeoverExit.kind === 'policy'
          ? `policy:${proxyTakeoverExit.policyId}`
          : proxyTakeoverExit.kind === 'chain'
            ? `chain:${proxyTakeoverExit.chainId}`
            : null;
      if (takeoverSourceKey && visibleKeySet.has(takeoverSourceKey)) {
        extra.push({ from: 'builtin:PROXY', to: takeoverSourceKey, kind: 'default' });
      }
    }
    const all = [...base, ...extra];
    // 机场 → 前置 → VPS 落地节点 → 出口: lines of a chain go through its landing node's row
    const landingRows = new Map<string, string[]>();
    for (const c of cards) {
      if (!c.data.aliasOf && c.data.landingNodes?.length) landingRows.set(c.key, c.data.landingNodes.map((n) => n.name));
    }
    if (landingRows.size === 0) return all as RowLink[];
    const chains: LandingChain[] = effectiveProject.chains.map((ch) => {
      const key = `chain:${ch.id}`;
      const landingSubKey = ch.landing.kind === 'sub' ? `sub:${ch.landing.subscriptionId}` : null;
      return {
        key,
        landingSubKey,
        landingNodeName: ch.landing.kind === 'sub' ? ch.landing.nodeName : null,
        viaKey: all.find((l) => l.from === key && l.to !== landingSubKey)?.to ?? null,
      };
    });
    // Chains drawn as rows of their VPS card: what uses them is wired to that row
    const folded = new Map<string, FoldedChain>();
    for (const c of cards) {
      if (c.data.aliasOf) continue;
      c.data.landingNodes?.forEach((n, index) => {
        if (n.chainId) folded.set(`chain:${n.chainId}`, { cardKey: c.key, index });
      });
    }
    return foldChainsIntoRows(routeThroughLandingRows(all, chains, landingRows), folded);
  }, [
    links,
    onBoard,
    cards,
    board,
    isSandbox,
    proxyTakeoverExit,
    showLocalOnAll,
    localTargetsOnAll,
    effectiveProject.chains,
  ]);

  // Keep secondary connections out of layout. A revealed Auto / Fallback may
  // itself have a hidden upstream subscription, so follow that branch too.
  const visLinks = useMemo(() => {
    const roots = cards.filter(c => c.data.selected).map(c => c.data.aliasOf ?? c.key);
    return visibleFlowLinks(allRowLinks, roots, flow.options);
  }, [cards, allRowLinks, flow]);

  // Measured dimensions → layout without overlaps AND preserved across controlled node updates
  // (React Flow v13 resets `measured` & `handleBounds` to undefined and sets `visibility: hidden`
  // when controlled `nodes` omit `measured`).
  const keys = useMemo(() => cards.map((c) => c.key), [cards]);
  // Only accept dimension changes from onNodesChange. Reading measurements back
  // from the controlled store can replay a stale height after a chip wraps.
  const [measuredDims, setMeasuredDims] = useState<Record<string, { width: number; height: number }>>({});
  useEffect(() => {
    setMeasuredDims({});
  }, [project.id]);
  const heights = useMemo(() => {
    const map: Record<string, number> = {};
    for (const [id, dim] of Object.entries(measuredDims)) map[id] = dim.height;
    return map;
  }, [measuredDims]);

  // Card being dragged right now (committed to the project on release)
  const [dragPos, setDragPos] = useState<Record<string, { x: number; y: number }>>({});

  const positions = useMemo(() => {
    const placed = board ? board.positions : layout.positions;
    const items = cards.map(c => {
      const key = c.data.aliasOf ?? c.key;
      const saved = placed?.[c.key];
      // Legacy main-canvas coordinates were based on containment. Leave them
      // untouched in the project, without forcing exits back onto the left.
      const pinned = c.data.aliasOf
        ? layout.aliases?.find(a => a.id === c.key.slice('alias:'.length))
        : (board || saved?.flow) ? saved : undefined;
      const column: FlowColumn = columns.get(key) ?? 0;
      return {
        key: c.key, column, width: W[c.data.column], height: heights[c.key] ?? estimateHeight(c.data),
        singleNode: c.data.icon === 'node', pinned,
      };
    });
    const coords = buildFlowLayout(items, allRowLinks.map(l => ({
      from: l.from, to: l.to, kind: l.kind,
      fromRow: l.row?.side === 'in' ? l.row.index : undefined,
      toRow: l.row?.side === 'out' ? l.row.index : l.outRow,
    })));
    const pos = new Map(items.map(it => [it.key, { ...coords.get(it.key)!, h: it.height }]));
    // The card being dragged follows the pointer; the rest reflow once it is dropped
    for (const [key, at] of Object.entries(dragPos)) {
      const cur = pos.get(key);
      if (cur) pos.set(key, { ...cur, x: at.x, y: at.y });
    }
    return pos;
  }, [cards, heights, allRowLinks, layout, board, dragPos, columns]);

  const boxOf = useCallback(
    (key: string): CardBox | null => {
      const p = positions.get(key);
      const c = cards.find((x) => x.key === key);
      return p && c ? { key, x: p.x, y: p.y, w: W[c.data.column], h: p.h } : null;
    },
    [positions, cards],
  );

  // Lines are worked out from the config; with copies (分身) each one ends at the nearest copy
  const wires = useMemo(() => {
    const copies = new Map<string, string[]>();
    for (const c of cards) {
      if (c.data.aliasOf) copies.set(c.data.aliasOf, [...(copies.get(c.data.aliasOf) ?? []), c.key]);
    }
    return visLinks.filter(isExternalRowLink).map((l) => {
      // A policy may also offer REJECT. Keep selection traversal in terms of
      // membership, then orient its displayed arrow toward the stop.
      if (l.to === 'builtin:REJECT') {
        return { ...l, from: l.to, to: l.from, at: l.from, sems: l.sems ?? [l],
          row: l.row?.side === 'in' ? { ...l.row, side: 'out' as const } : l.row,
          kind: l.kind === 'optional' ? 'optional' as const : 'reject' as const };
      }
      // A line from a VPS row starts at that row's handle, which only the card itself has
      const extra = l.row?.side === 'out' || l.outRow != null ? undefined : copies.get(l.to);
      const src = boxOf(l.from);
      if (!extra || !src) return { ...l, at: l.to };
      const options = [l.to, ...extra].map(boxOf).filter((b): b is CardBox => Boolean(b));
      return { ...l, at: options.length ? nearestCopy(src, options).key : l.to };
    });
  }, [visLinks, cards, boxOf]);

  onAddAliasRef.current = (key: string) => {
    const b = boxOf(key);
    const at = b ? { x: b.x, y: b.y + b.h + 40 } : { x: COL_SOURCE, y: 48 };
    onChangeProject((p) => addOverviewAlias(p, key, at, generateUuid()));
  };

  // Search: cards holding a match, in order down the canvas
  const searchHits = useMemo(() => {
    if (!q) return [] as string[];
    return cards
      .filter((c) => !c.data.aliasOf)
      .filter((c) => c.data.hit || c.data.routes?.some((r) => r.hit) || c.data.groups?.some((g) => g.hit))
      .map((c) => c.key);
  }, [cards, q]);

  // Hover (or search): the cards, everything they are built from, and whatever uses them
  const hoveredRowInfo = useMemo(() => {
    if (!hovered || !hoveredRow || hoveredRow.key !== hovered) return null;
    const card = cards.find((c) => !c.data.aliasOf && c.key === hoveredRow.key);
    const row = card?.data.landingNodes?.[hoveredRow.row];
    if (!row) return null;
    if (row.chainId) {
      return { kind: 'chain' as const, key: hoveredRow.key, row: hoveredRow.row };
    }
    if (!row.exitName && row.referencedBy?.length) {
      const consumerKeys = [...new Set(row.referencedBy.map((r) => r.key))];
      return {
        kind: 'direct' as const,
        key: hoveredRow.key,
        row: hoveredRow.row,
        consumerKeys,
        consumerKeySet: new Set(consumerKeys),
      };
    }
    return null;
  }, [hovered, hoveredRow, cards]);

  const lit = useMemo(() => {
    if (hoveredRowInfo?.kind === 'direct') {
      return walkDirectLandingRow(visLinks, hoveredRowInfo.key, hoveredRowInfo.consumerKeys);
    }
    // A search hit on a VPS card that only matched some rows (chains) starts from just those rows
    const roots = hovered
      ? [hoveredRowInfo?.kind === 'chain' ? { key: hoveredRowInfo.key, row: hoveredRowInfo.row } : hovered]
      : searchHits.flatMap((key): (string | { key: string; row: number })[] => {
          const c = cards.find((x) => x.key === key);
          return c?.data.hitRows?.length && !c.data.hitSelf ? c.data.hitRows.map((row) => ({ key, row })) : [key];
        });
    if (roots.length === 0) return null;
    // A search answers "where does this go": only follow it downstream. Through a VPS card a path
    // keeps to its own landing row, so one chain does not light up every 前置 of that VPS.
    return walkRowLinks(visLinks, roots, Boolean(hovered));
  }, [hovered, hoveredRowInfo, searchHits, visLinks, cards]);

  // Agent edits: flash what changed, fade new cards in and removed ones out, without moving anything
  const [pulse, setPulse] = useState<{
    changes: OverviewChanges;
    ghosts: CardNode[];
    token: number;
    agent: boolean;
  } | null>(null);
  const shownNodesRef = useRef<CardNode[]>([]);
  const pulseTimer = useRef(0);
  const pulseSeq = useRef(0);
  const { active, locate } = useAgentSpotlight();
  const flash = useCallback((changes: OverviewChanges, ghosts: CardNode[] = [], agent = false) => {
    window.clearTimeout(pulseTimer.current);
    setPulse({ changes, ghosts, agent, token: ++pulseSeq.current });
    if (!agent) pulseTimer.current = window.setTimeout(() => setPulse(null), 5000);
  }, []);
  useEffect(() => {
    window.clearTimeout(pulseTimer.current);
    setPulse(null);
    if (!active || active.undone || !active.steps.length) return;
    // Coalesce contiguous writes, but never highlight intervening manual edits.
    const changes: OverviewChanges = {
      added: new Set(), changed: new Set(), removed: new Set(), routes: new Set(), links: new Set(), editedPolicies: new Set(),
    };
    for (let i = 0; i < active.steps.length; i++) {
      const { before } = active.steps[i];
      while (active.steps[i + 1]?.before === active.steps[i].after) i++;
      const { after } = active.steps[i];
      const now = findBoard(after, boardId);
      const delta = diffOverview(projectForBoard(before, boardId), projectForBoard(after, boardId), {
        disableStacking: now?.mode === 'sandbox', hideUnusedBuiltins: !now,
      }, expandedRoutes);
      for (const k of Object.keys(changes) as (keyof OverviewChanges)[]) {
        delta[k]?.forEach(value => changes[k]?.add(value));
      }
    }
    if (isEmptyChange(changes)) return;
    const ghosts = shownNodesRef.current
      .filter(n => changes.removed.has(n.data.aliasOf ?? n.id) && !n.id.startsWith('ghost:'))
      .map((n): CardNode => ({
        ...n, id: `ghost:${n.id}`, draggable: false, selectable: false, style: { pointerEvents: 'none' },
        data: { ...n.data, pulse: 'gone', handlesIn: 0, handlesOut: 0, dimmed: false },
      }));
    flash(changes, ghosts, true);
  }, [active, boardId, expandedRoutes, flash]);
  useEffect(() => () => window.clearTimeout(pulseTimer.current), []);

  // Click-to-wire: click any port dot (or an existing wire's endpoint / menu) to attach a live
  // cursor-following line, then click the target card or port to complete without holding mouse down.
  interface ClickWireAnchor {
    anchorNodeId: string;
    anchorKey: string;
    anchorHandleId: string | null;
    anchorSide: 'source' | 'target';
    replace?: {
      oldSourceKey: string;
      oldTargetKey: string;
      sharedTargetKeys?: string[];
    };
  }
  const [clickWireAnchor, setClickWireAnchor] = useState<ClickWireAnchor | null>(null);
  const [clickWireCursor, setClickWireCursor] = useState<{ x: number; y: number } | null>(null);
  const [clickWireViewportTick, setClickWireViewportTick] = useState(0);
  const clickWireAnchorRef = useRef<ClickWireAnchor | null>(null);
  clickWireAnchorRef.current = clickWireAnchor;
  const lastDragConnectAtRef = useRef(0);
  const clickWireHandleRef = useRef<NonNullable<CardWiring['onClickWireHandle']>>(() => {});
  const clickWireCardRef = useRef<NonNullable<CardWiring['onClickWireCard']>>(() => false);
  const stableClickWireHandle = useCallback<NonNullable<CardWiring['onClickWireHandle']>>(
    (nodeId, handleId, handleType, clientX, clientY) => {
      clickWireHandleRef.current(nodeId, handleId, handleType, clientX, clientY);
    },
    [],
  );
  const stableClickWireCard = useCallback<NonNullable<CardWiring['onClickWireCard']>>(
    (nodeId, chainId) => clickWireCardRef.current(nodeId, chainId),
    [],
  );

  useEffect(() => {
    setClickWireAnchor(null);
    setClickWireCursor(null);
  }, [board?.id]);

  useEffect(() => {
    if (!clickWireAnchor) return;
    const onMove = (e: PointerEvent) => {
      const rect = wrapperRef.current?.getBoundingClientRect();
      if (!rect) return;
      setClickWireCursor({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setClickWireAnchor(null);
        setClickWireCursor(null);
      }
    };
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setClickWireAnchor(null);
      setClickWireCursor(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('keydown', onKey, { capture: true });
    window.addEventListener('contextmenu', onContext, { capture: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('keydown', onKey, { capture: true });
      window.removeEventListener('contextmenu', onContext, { capture: true });
    };
  }, [clickWireAnchor]);

  // Keep both endpoints readable if the pointer is resting on a different path.
  const freshWires = useMemo(() => {
    const changes = pulse?.changes;
    return new Set(changes ? wires.filter(w => (w.sems ?? [w]).some(l =>
      changes.links.has(overviewLinkKey(l)))) : []);
  }, [pulse, wires]);

  const nodes = useMemo<CardNode[]>(() => {
    const endpoints = new Set<string>();
    for (const w of freshWires) {
      endpoints.add(w.at);
      endpoints.add(w.from);
    }
    // Visual edge flows left→right: provider (`w.at`) -> consumer (`w.from`).
    const inCount = new Map<string, number>();
    const outCount = new Map<string, number>();
    const rowInMap = new Map<string, Set<number>>();
    const rowOutMap = new Map<string, Set<number>>();
    // Options share an existing port. Adding one port per revealed wire would
    // resize the subscription and reflow the canvas while the pointer is over it.
    const optionalSources = new Set<string>();
    const optionalTargets = new Set<string>();
    for (const w of wires) {
      // A line on a VPS row uses that row's own handle on the VPS side, not one of the edge handles
      const provRow = w.row?.side === 'out' ? w.row.index : w.outRow;
      if (provRow != null) {
        const set = rowOutMap.get(w.at) ?? new Set<number>();
        set.add(provRow);
        rowOutMap.set(w.at, set);
      } else if (w.kind === 'optional') {
        optionalSources.add(w.at);
      } else {
        outCount.set(w.at, (outCount.get(w.at) ?? 0) + 1);
      }
      if (w.row?.side === 'in') {
        const set = rowInMap.get(w.from) ?? new Set<number>();
        set.add(w.row.index);
        rowInMap.set(w.from, set);
      } else if (w.kind === 'optional') {
        optionalTargets.add(w.from);
      } else {
        inCount.set(w.from, (inCount.get(w.from) ?? 0) + 1);
      }
    }
    const list = cards.map((c): CardNode => {
      const p = positions.get(c.key)!;
      const self = c.data.aliasOf ?? c.key;
      const ch = pulse?.changes;
      const rowChanged = Boolean(
        ch && c.data.landingNodes?.some((n) => n.chainId && (ch.added.has(`chain:${n.chainId}`) || ch.changed.has(`chain:${n.chainId}`))),
      );
      const routeChanged = (r: RouteChipData) => Boolean(ch?.routes.has(r.routeId));
      const standalone = c.data.icon === 'route';
      const chipChanged = c.data.routes?.some(routeChanged);
      const childPulse = Boolean(rowChanged || (!standalone && chipChanged) ||
        c.data.landingNodes?.some(row => row.routes?.some(routeChanged)));
      const cardPulse = ch?.added.has(self) ? 'new' : ch?.changed.has(self) ||
        (standalone && chipChanged) ? 'changed' : undefined;
      const groups = ch ? editedGroupSummary(c.data, ch) : '';
      const markRoute = (r: RouteChipData) => ({ ...r, pulse: ch?.routes.has(r.routeId) });
      const dim = measuredDims[c.key];
      let clickWireRole: CardWiring['clickWireRole'];
      let activeHandleId: string | null = null;
      if (clickWireAnchor) {
        if (c.key === clickWireAnchor.anchorNodeId || self === clickWireAnchor.anchorKey) {
          clickWireRole = 'anchor';
          activeHandleId = c.key === clickWireAnchor.anchorNodeId ? clickWireAnchor.anchorHandleId : null;
        } else if (
          (clickWireAnchor.anchorSide === 'source' && c.data.canConnectIn) ||
          (clickWireAnchor.anchorSide === 'target' && c.data.canConnectOut)
        ) {
          clickWireRole = 'target';
        } else {
          clickWireRole = 'inactive';
        }
      }
      const rIn = rowInMap.get(c.key);
      const rOut = rowOutMap.get(c.key);
      return {
        id: c.key,
        type: 'card',
        position: { x: p.x, y: p.y },
        initialWidth: W[c.data.column],
        initialHeight: p.h,
        ...(dim ? { measured: dim } : {}),
        draggable: !c.data.placeholder,
        data: {
          ...c.data,
          childPulse,
          dimmed: pulse?.agent
            ? !cardPulse && !childPulse
            : Boolean(lit && !lit.has(self) && !endpoints.has(c.key)),
          handlesIn: c.data.canConnectIn || optionalTargets.has(c.key) ? Math.max(1, inCount.get(c.key) ?? 0) : (inCount.get(c.key) ?? 0),
          handlesOut: c.data.canConnectOut || optionalSources.has(c.key) ? Math.max(1, outCount.get(c.key) ?? 0) : (outCount.get(c.key) ?? 0),
          wiredRowIn: rIn ? [...rIn] : undefined,
          wiredRowOut: rOut ? [...rOut] : undefined,
          clickWireRole,
          activeHandleId,
          onClickWireHandle: stableClickWireHandle,
          onClickWireCard: stableClickWireCard,
          pulse: cardPulse,
          pulseToken: pulse?.token,
          pulseLabel: groups ? `已修改 · ${groups}` : undefined,
          routes: ch ? c.data.routes?.map(markRoute) : c.data.routes,
          landingNodes: ch ? c.data.landingNodes?.map((n) => ({
            ...n,
            pulse: !!n.chainId && (ch.added.has(`chain:${n.chainId}`) || ch.changed.has(`chain:${n.chainId}`)),
            routes: n.routes?.map(markRoute),
          })) : c.data.landingNodes,
        },
      };
    });
    return pulse?.ghosts.length ? [...pulse.ghosts, ...list] : list;
  }, [
    cards,
    positions,
    measuredDims,
    lit,
    wires,
    freshWires,
    pulse,
    clickWireAnchor,
    stableClickWireHandle,
    stableClickWireCard,
  ]);
  useEffect(() => {
    shownNodesRef.current = nodes;
  }, [nodes]);

  const bypass = useMemo(() => {
    const boxes = new Map<string, CardBox>();
    for (const c of cards) {
      const p = positions.get(c.key);
      if (p) boxes.set(c.key, { key: c.key, ...p, w: W[c.data.column] });
    }
    return planBypassLanes(boxes, wires.filter(w => w.kind !== 'optional'));
  }, [positions, cards, wires]);

  const edges = useMemo<Edge[]>(() => {
    // Visual edges run left→right from provider (`w.at`, left) to consumer (`w.from`, right).
    // Order handles by the opposite card's vertical center so lines fan out without crossings.
    const yOf = (key: string) => {
      const p = positions.get(key);
      return p ? p.y + p.h / 2 : 0;
    };
    const rank = new Map<string, { in: number; out: number }>();
    const idOf = (w: (typeof wires)[number]) =>
      `${w.sems?.[0]?.from ?? w.from}->${w.sems?.[0]?.to ?? w.to}${w.row ? `#${w.row.side}${w.row.index}` : ''}${w.outRow != null ? `>${w.outRow}` : ''}`;
    // Use the nearest lane instead of the faraway card to order ports at each end.
    const portY = (wire: (typeof wires)[number], side: 'from' | 'at') => {
      const lanes = bypass.get(wire);
      if (lanes) {
        const index = side === 'at' ? 0 : lanes.size - 1;
        return [...lanes.values()][index];
      }
      return yOf(side === 'at' ? wire.from : wire.at);
    };
    const order = (side: 'from' | 'at') => {
      const groups = new Map<string, typeof wires>();
      for (const w of wires) {
        if (w.kind === 'optional') continue;
        // VPS row ends have their own handle: they take no slot among the card's edge handles
        if (side === 'at' && (w.row?.side === 'out' || w.outRow != null)) continue;
        if (side === 'from' && w.row?.side === 'in') continue;
        groups.set(w[side], [...(groups.get(w[side]) ?? []), w]);
      }
      for (const list of groups.values()) {
        [...list]
          .sort((a, b) => portY(a, side) - portY(b, side))
          .forEach((w, i) => {
            const r = rank.get(idOf(w)) ?? { in: 0, out: 0 };
            if (side === 'at') r.out = i;
            else r.in = i;
            rank.set(idOf(w), r);
          });
      }
    };
    order('at');
    order('from');
    return wires.map((w) => {
      let on = !pulse?.agent && lit ? lit.has(w.from) && lit.has(w.to) : false;
      if (on && hoveredRowInfo && lit) {
        if (hoveredRowInfo.kind === 'direct') {
          on = isDirectRowHoverEdgeLit(w, hoveredRowInfo.key, hoveredRowInfo.consumerKeySet, lit);
        } else if (hoveredRowInfo.kind === 'chain') {
          if (w.from === hoveredRowInfo.key && w.row?.side === 'in' && w.row.index !== hoveredRowInfo.row) on = false;
          if (w.to === hoveredRowInfo.key) {
            const provRow = w.row?.side === 'out' ? w.row.index : w.outRow;
            if (provRow !== hoveredRowInfo.row) on = false;
          }
        }
      }
      const r = rank.get(idOf(w)) ?? { in: 0, out: 0 };
      const fresh = freshWires.has(w);
      const isProxyTakeoverWire = isSandbox && w.from === 'builtin:PROXY';
      const optional = w.kind === 'optional';
      const lineKind = overviewLineKind(w);
      const lineStyle = topologyLineStyle(lineKind, w.kind === 'fallback');
      const isDrawn = optional || lineKind === 'reject' || w.from.startsWith('route:') || w.to === LOCAL_NET_KEY || w.to.startsWith('builtin:');
      return {
        id: `ov-${w.at}->${w.from}${w.row ? `#${w.row.side}${w.row.index}` : ''}${w.outRow != null ? `>${w.outRow}` : ''}`,
        source: w.at,
        target: w.from,
        sourceHandle:
          w.row?.side === 'out'
            ? `row-out-${w.row.index}`
            : w.outRow != null
              ? `row-out-${w.outRow}`
              : `out-${r.out}`,
        targetHandle: w.row?.side === 'in' ? `row-in-${w.row.index}` : `in-${r.in}`,
        // A 前置 → VPS row line stands for "these chains go via that 前置"
        data: { sems: w.sems, drawn: isDrawn, flow: w.kind, lineKind, lanes: bypass.get(w) },
        ...(isDrawn ? { reconnectable: false, selectable: false, focusable: false } : {}),
        type: 'default',
        interactionWidth: 20,
        ...(isProxyTakeoverWire
          ? {
              label: 'PROXY 默认线路',
              labelStyle: { fill: 'var(--accent)', fontSize: 10, fontWeight: 600 },
              labelShowBg: true,
              labelBgStyle: { fill: 'var(--bg-surface)', stroke: 'var(--accent)', strokeWidth: 1 },
              labelBgPadding: [6, 3] as [number, number],
              labelBgBorderRadius: 6,
            }
          : {}),
        markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 },
        className: ['topology-semantic', 'flow-' + lineKind, fresh && 'agent-edge-in', on && !optional && 'topology-lit'].filter(Boolean).join(' '),
        style: {
          ...lineStyle,
          opacity: pulse?.agent && !fresh ? 0.13 : lit && !on && !optional && !fresh ? 0.15 : lineStyle.opacity,
          cursor: isDrawn ? 'default' : 'pointer',
        },
      };
    });
  }, [wires, lit, hoveredRowInfo, positions, freshWires, isSandbox, bypass, pulse]);

  const { visible: visibleEdges, footer, inlineClass } = useTopologyLegend(edges);

  // Dragging a card: follow the pointer, then remember where it was left; also capture measured dims
  const handleNodesChange = useCallback<OnNodesChange<CardNode>>((changes) => {
    const moved: Record<string, { x: number; y: number }> = {};
    for (const ch of changes.getByType('position')) if (ch.position) moved[ch.id] = ch.position;
    if (Object.keys(moved).length) setDragPos((prev) => ({ ...prev, ...moved }));

    const dims = changes.getByType('dimensions');
    if (dims.length > 0) {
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
    }
  }, []);
  const handleNodeDragStop = useCallback(
    (_e: unknown, node: CardNode) => {
      const at = dragPos[node.id] ?? node.position;
      if (node.data.aliasOf) onChangeProject((p) => moveOverviewAlias(p, node.id.slice('alias:'.length), at));
      else onChangeProject((p) => setCardPosition(p, board?.id ?? null, node.id, { ...at, flow: true }));
      setDragPos((prev) => {
        const { [node.id]: _done, ...rest } = prev;
        return rest;
      });
    },
    [dragPos, onChangeProject, board],
  );
  const hasManualLayout = board
    ? Object.keys(board.positions ?? {}).length > 0
    : Object.values(layout.positions ?? {}).some(p => p.flow) || !!layout.exitOrder?.length;

  // Fit: whole graph when it fits, otherwise readable zoom anchored top-left
  const { fitView, getNodes, getNodesBounds, setViewport, setCenter, getZoom, getViewport, screenToFlowPosition } =
    useReactFlow();
  const nodesInitialized = useNodesInitialized();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const pickedCard = cards.find(({ data }) => !data.aliasOf && (data.selected || data.routes?.some(r => r.selected)
    || data.landingNodes?.some(n => n.selected || n.routes?.some(r => r.selected))))?.key;
  const selectedKey = useRef(pickedCard);
  selectedKey.current = pickedCard;

  const fit = useCallback(() => {
    const el = wrapperRef.current;
    const all = getNodes();
    if (!el || all.length === 0) return;
    if (el.clientWidth <= 80 || el.clientHeight <= 80) return;
    const b = getNodesBounds(all);
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || b.width <= 0 || b.height <= 0) return;
    const availW = el.clientWidth - FIT_PAD.x * 2;
    const top = FIT_PAD.top;
    const availH = el.clientHeight - top - FIT_PAD.bottom;
    if (availW <= 0 || availH <= 0) return;
    // Columns run left→right, so always fit the width (down to a readable floor); a tall picture scrolls
    const zoom = Math.max(READABLE_MIN_ZOOM, Math.min(availW / b.width, 1, Math.max(availH / b.height, 0.85)));
    let x =
      b.width * zoom <= availW ? FIT_PAD.x + (availW - b.width * zoom) / 2 - b.x * zoom : FIT_PAD.x - b.x * zoom;
    let y = b.height * zoom <= availH ? top + (availH - b.height * zoom) / 2 - b.y * zoom : top - b.y * zoom;
    // An explicit fit should keep the selected exit visible even at the zoom floor.
    const active = all.find(node => node.id === selectedKey.current);
    if (active) {
      const card = getNodesBounds([active]);
      x -= Math.max(0, x + (card.x + card.width) * zoom - FIT_PAD.x - availW);
      y -= Math.max(0, y + (card.y + card.height) * zoom - top - availH);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom)) return;
    void setViewport({ x, y, zoom });
  }, [getNodes, getNodesBounds, setViewport]);
  // "在此新建": the next card of that kind to appear is put where the user asked
  const placeRef = useRef<{ x: number; y: number; prefix: string; until: number } | null>(null);
  const placeNext = useCallback((prefix: string, at: { x: number; y: number }) => {
    placeRef.current = { ...at, prefix, until: Date.now() + 120_000 };
  }, []);
  const prevKeysRef = useRef<Set<string>>(new Set(keys));
  const boardIdRef = useRef(board?.id ?? null);
  boardIdRef.current = board?.id ?? null;
  // A card to bring into view once it is laid out (after switching 图层 to reach it)
  const pendingFocus = useRef<string | null>(null);
  const pendingApplyFlashRef = useRef<string[]>([]);

  // ---------- Interactive Port Wiring, Detach & Reconnect ----------

  const resolveCanonicalKey = useCallback(
    (nodeId: string | null | undefined): string | null => {
      if (!nodeId) return null;
      const card = cards.find((c) => c.key === nodeId);
      return card?.data.aliasOf ?? nodeId;
    },
    [cards],
  );
  /** What a line starts from: a VPS row's own dot stands for the chain made from that row */
  const resolveHandleKey = useCallback(
    (nodeId: string | null | undefined, handleId: string | null | undefined): string | null => {
      const m = /^row-(?:in|out)-(\d+)$/.exec(handleId ?? '');
      if (m) {
        const card = cards.find((c) => c.key === nodeId);
        const name = card?.data.landingNodes?.[Number(m[1])]?.name;
        const subId = card?.data.landingSubId;
        const chain = effectiveProject.chains.find(
          (c) => c.landing.kind === 'sub' && c.landing.subscriptionId === subId && c.landing.nodeName === name,
        );
        if (chain) return `chain:${chain.id}`;
      }
      return resolveCanonicalKey(nodeId);
    },
    [cards, effectiveProject.chains, resolveCanonicalKey],
  );

  /**
   * Provider → consumer a line stands for: a 前置 → VPS row line means 前置 → its chain(s).
   * `targetKeys` lists every chain behind a shared row line (same 前置, same landing node).
   */
  const edgeKeys = useCallback(
    (edge: Edge): { sourceKey: string | null; targetKey: string | null; targetKeys: string[] } => {
      const sems = (edge.data as { sems?: { from: string; to: string }[] } | undefined)?.sems;
      if (sems?.length) {
        return { sourceKey: sems[0].to, targetKey: sems[0].from, targetKeys: sems.map((l) => l.from) };
      }
      const targetKey = resolveCanonicalKey(edge.target);
      return { sourceKey: resolveCanonicalKey(edge.source), targetKey, targetKeys: targetKey ? [targetKey] : [] };
    },
    [resolveCanonicalKey],
  );

  const cardDisplayLabel = useCallback(
    (key: string): string => {
      const card = cards.find((c) => c.key === key) ?? allCards.find((c) => c.key === key);
      return card?.data.title ?? key;
    },
    [cards, allCards],
  );

  const [edgeMenu, setEdgeMenu] = useState<{
    edge: Edge;
    sourceLabel: string;
    targetLabel: string;
    left: number;
    top: number;
  } | null>(null);
  const edgeMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!edgeMenu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (!(e instanceof KeyboardEvent) && edgeMenuRef.current?.contains(e.target as globalThis.Node)) return;
      setEdgeMenu(null);
    };
    window.addEventListener('pointerdown', close, { capture: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, { capture: true });
      window.removeEventListener('keydown', close);
    };
  }, [edgeMenu]);
  useEffect(() => setEdgeMenu(null), [board?.id]);

  const openEdgeMenu = useCallback(
    (event: React.MouseEvent, edge: Edge) => {
      const rect = wrapperRef.current?.getBoundingClientRect();
      if (!rect) return;
      if ((edge.data as { drawn?: boolean } | undefined)?.drawn) return;
      setMenu(null);
      setCardMenu(null);
      setMoveMenu(null);
      setElsewhere(null);
      const keys = edgeKeys(edge);
      const srcKey = keys.sourceKey ?? edge.source;
      const dstKey = keys.targetKey ?? edge.target;
      setEdgeMenu({
        edge,
        sourceLabel: cardDisplayLabel(srcKey),
        targetLabel:
          keys.targetKeys.length > 1
            ? keys.targetKeys.map(cardDisplayLabel).join('、')
            : cardDisplayLabel(dstKey),
        left: Math.max(8, Math.min(event.clientX - rect.left - 76, rect.width - 202)),
        top: Math.max(8, Math.min(event.clientY - rect.top + 10, rect.height - 186)),
      });
    },
    [edgeKeys, cardDisplayLabel],
  );

  const detachEdge = useCallback(
    (edge: Edge) => {
      if ((edge.data as { drawn?: boolean } | undefined)?.drawn) return;
      const { sourceKey, targetKey, targetKeys } = edgeKeys(edge);
      if (!sourceKey || !targetKey) return;

      // One row line for several chains: disconnect each of them, as one undo step
      if (targetKeys.length > 1) {
        let anyChanged = false;
        commitEffective((p) => {
          let next = p;
          for (const t of targetKeys) {
            const r = disconnectOverviewWire(next, sourceKey, t);
            if (r.changed) {
              anyChanged = true;
              next = r.project;
            }
          }
          return next;
        });
        if (anyChanged) {
          showUndoToast(
            `已断开「${cardDisplayLabel(sourceKey)} → ${targetKeys.map(cardDisplayLabel).join('、')}」`,
            triggerUndo,
          );
        }
        return;
      }

      if (sourceKey === LOCAL_DEVICE_KEY) {
        if (board) {
          let summary = '';
          let changed = false;
          onChangeProject((p) => {
            const res = disconnectLocalEntry(p, board.id, targetKey);
            changed = res.changed;
            summary = res.summary;
            return res.project;
          });
          if (changed) showUndoToast(summary || `已断开「本机 → ${cardDisplayLabel(targetKey)}」`, triggerUndo);
        } else {
          setLocalTargetsOnAll((prev) => prev.filter((k) => k !== targetKey));
          showToast({ message: `已断开「本机 → ${cardDisplayLabel(targetKey)}」`, variant: 'info' });
        }
        return;
      }

      if (isSandbox && board && targetKey === 'builtin:PROXY') {
        onChangeProject((p) => setSandboxProxyTakeover(p, board.id, null));
        showUndoToast(`已取消 PROXY 默认线路「${cardDisplayLabel(sourceKey)}」`, triggerUndo);
        return;
      }

      if (targetKey.startsWith('stack:')) {
        const stackCard = overview.exits.find((ex) => ex.card.key === targetKey)?.card;
        if (stackCard && stackCard.kind === 'stack') {
          let anyChanged = false;
          commitEffective((p) => {
            let next = p;
            for (const pid of stackCard.policyIds) {
              const r = disconnectOverviewWire(next, sourceKey, `policy:${pid}`);
              if (r.changed) {
                anyChanged = true;
                next = r.project;
              }
            }
            return next;
          });
          if (anyChanged) {
            showUndoToast(
              `已断开「${cardDisplayLabel(sourceKey)} → ${cardDisplayLabel(targetKey)}」`,
              triggerUndo,
            );
          }
          return;
        }
      }

      let result: { changed: boolean; summary: string } = { changed: false, summary: '' };
      commitEffective((p) => {
        const res = disconnectOverviewWire(p, sourceKey, targetKey);
        result = { changed: res.changed, summary: res.summary };
        return res.project;
      });
      if (result.changed) {
        showUndoToast(result.summary, triggerUndo);
      } else if (targetKey.startsWith('chain:') && sourceKey.startsWith('sub:')) {
        showToast({
          message: '要更换落地节点，请点击线路卡片，在右侧「属性」中选择新节点。',
          variant: 'info',
        });
      }
    },
    [edgeKeys, board, isSandbox, onChangeProject, cardDisplayLabel, triggerUndo, overview.exits, commitEffective],
  );

  const initiateWireConnect = useCallback(
    (
      sourceKey: string,
      targetKey: string,
      replaceWire?: { oldSourceKey: string; oldTargetKey: string },
    ) => {
      if (!sourceKey || !targetKey || sourceKey === targetKey) return;

      if (sourceKey === LOCAL_NET_KEY || targetKey === LOCAL_NET_KEY) {
        showToast({
          message: '请将分流拖到「直连」卡片。',
          variant: 'info',
        });
        return;
      }

      if (sourceKey.startsWith('stack:') || targetKey.startsWith('stack:')) {
        showToast({
          message: '请先展开卡片，选择一条组合线路。',
          variant: 'info',
        });
        return;
      }

      // 0. Sandbox PROXY takeover wire: policy|chain -> builtin:PROXY
      if (isSandbox && board && targetKey === 'builtin:PROXY') {
        if (sourceKey.startsWith('policy:') || sourceKey.startsWith('chain:')) {
          const exitRef: ExitRef = sourceKey.startsWith('policy:')
            ? { kind: 'policy', policyId: sourceKey.slice('policy:'.length) }
            : { kind: 'chain', chainId: sourceKey.slice('chain:'.length) };
          onChangeProject((p) => setSandboxProxyTakeover(p, board.id, exitRef));
          showUndoToast(
            `应用后 PROXY 将改走「${cardDisplayLabel(sourceKey)}」`,
            triggerUndo,
          );
        } else {
          showToast({
            message: '请将线路连到 PROXY 卡片。',
            variant: 'info',
          });
        }
        return;
      }

      // If reconnecting away from a sandbox PROXY takeover wire, clear takeover atomically with the new connection
      const clearingTakeover = Boolean(isSandbox && board && replaceWire?.oldTargetKey === 'builtin:PROXY');
      const effectiveReplace = clearingTakeover ? undefined : replaceWire;

      // 1. Local device entry connections
      if (sourceKey === LOCAL_DEVICE_KEY) {
        if (targetKey.startsWith('sub:') && targetKey !== MANUAL_KEY) {
          const targetSubId = targetKey.slice('sub:'.length);
          const targetSub = effectiveProject.subscriptions.find((s) => s.id === targetSubId);
          if (targetSub?.kind === 'landing') {
            // Direct landing VPS mode: open ConnectionConfigModal to create a real via:DIRECT Chain
            setPendingWire({
              connection: { kind: 'local-to-landing', targetSubId },
              replaceWire,
            });
            return;
          }
        }
        if (board) {
          let result: ConnectWireResult | null = null;
          onChangeProject((p) => {
            if (replaceWire) {
              const res = reconnectOverviewWire(
                p,
                replaceWire.oldSourceKey,
                replaceWire.oldTargetKey,
                sourceKey,
                targetKey,
                { boardId: board.id },
              );
              result = res;
              return res.project;
            }
            const res = connectLocalEntry(p, board.id, targetKey);
            result = {
              project: res.project,
              changed: res.changed,
              createdCardKeys: [],
              summary: res.summary,
              ...(!res.changed && !res.summary ? { error: '本机入口无法连接到这张卡片，请选择订阅或线路' } : {}),
            };
            return res.project;
          });
          const res = result as ConnectWireResult | null;
          if (res?.error) showToast({ message: res.error, variant: 'warning' });
          else if (res?.changed) showUndoToast(res.summary, triggerUndo);
          else if (res?.summary) showToast({ message: res.summary, variant: 'info' });
        } else {
          setLocalTargetsOnAll((prev) => {
            const cleaned = replaceWire ? prev.filter((k) => k !== replaceWire.oldTargetKey) : prev;
            return cleaned.includes(targetKey) ? cleaned : [...cleaned, targetKey];
          });
          showToast({ message: `已连接「本机 → ${cardDisplayLabel(targetKey)}」`, variant: 'success' });
        }
        return;
      }

      // 2. Subscription source connections -> open ConnectionConfigModal
      if (sourceKey.startsWith('sub:') && sourceKey !== MANUAL_KEY) {
        const sourceSubId = sourceKey.slice('sub:'.length);
        const srcSub = effectiveProject.subscriptions.find((s) => s.id === sourceSubId);
        if (targetKey.startsWith('sub:') && targetKey !== MANUAL_KEY) {
          const targetSubId = targetKey.slice('sub:'.length);
          if (sourceSubId === targetSubId) return;
          setPendingWire({
            connection: { kind: 'sub-to-landing', sourceSubId, targetSubId },
            replaceWire,
          });
          return;
        }
        if (targetKey.startsWith('chain:')) {
          setPendingWire({
            connection: { kind: 'sub-to-chain', sourceSubId, targetChainId: targetKey.slice('chain:'.length) },
            replaceWire,
          });
          return;
        }
        if (targetKey.startsWith('policy:')) {
          const targetPolicyId = targetKey.slice('policy:'.length);
          setPendingWire({
            connection:
              srcSub?.kind === 'landing'
                ? { kind: 'landing-to-policy', sourceSubId, targetPolicyId }
                : { kind: 'sub-to-policy', sourceSubId, targetPolicyId },
            replaceWire,
          });
          return;
        }
      }

      // 3. Policy -> Landing VPS subscription -> open ConnectionConfigModal
      if (sourceKey.startsWith('policy:') && targetKey.startsWith('sub:') && targetKey !== MANUAL_KEY) {
        setPendingWire({
          connection: {
            kind: 'policy-to-landing',
            sourcePolicyId: sourceKey.slice('policy:'.length),
            targetSubId: targetKey.slice('sub:'.length),
          },
          replaceWire,
        });
        return;
      }

      // 4. Chain -> Policy: if target policy already has >=1 other chain, open multi-chain fallback modal (#92)
      if (sourceKey.startsWith('chain:') && targetKey.startsWith('policy:')) {
        const sourceChainId = sourceKey.slice('chain:'.length);
        const targetPolicyId = targetKey.slice('policy:'.length);
        const existingChains = getPolicyChainMembers(effectiveProject, targetPolicyId);
        if (existingChains.some((c) => c.id !== sourceChainId)) {
          setPendingWire({
            connection: { kind: 'chain-to-policy-fallback', sourceChainId, targetPolicyId },
            replaceWire,
          });
          return;
        }
      }

      // 5. Direct connection / reconnection
      let wireRes: ConnectWireResult | null = null;
      if (clearingTakeover && board) {
        onChangeProject((p) => {
          const cleared = setSandboxProxyTakeover(p, board.id, null);
          const next = commitOnBoard(cleared, board.id, (eff) => {
            const res = connectOverviewCards(eff, sourceKey, targetKey, { boardId: board.id });
            wireRes = res;
            return res.project;
          });
          return wireRes?.error ? p : next;
        });
      } else {
        commitEffective((p) => {
          const res = effectiveReplace
            ? reconnectOverviewWire(
                p,
                effectiveReplace.oldSourceKey,
                effectiveReplace.oldTargetKey,
                sourceKey,
                targetKey,
                { boardId: board?.id ?? null },
              )
            : connectOverviewCards(p, sourceKey, targetKey, { boardId: board?.id ?? null });
          wireRes = res;
          return res.project;
        });
      }
      const res = wireRes as ConnectWireResult | null;
      if (res?.error) {
        showToast({ message: res.error, variant: 'warning' });
      } else if (res?.changed) {
        showUndoToast(res.summary, triggerUndo);
      } else if (res?.summary) {
        showToast({ message: res.summary, variant: 'info' });
      }
    },
    [effectiveProject, board, isSandbox, onChangeProject, commitEffective, triggerUndo, cardDisplayLabel],
  );

  const eventClientPoint = (ev: MouseEvent | TouchEvent | React.MouseEvent): { x: number; y: number } | null => {
    if ('touches' in ev) {
      const t = ev.changedTouches?.[0] ?? ev.touches?.[0];
      return t ? { x: t.clientX, y: t.clientY } : null;
    }
    return { x: ev.clientX, y: ev.clientY };
  };

  const completeClickWireTo = useCallback(
    (otherNodeId: string, chainId?: string): boolean => {
      const cw = clickWireAnchorRef.current;
      if (!cw) return false;
      setClickWireAnchor(null);
      setClickWireCursor(null);
      const otherKey = chainId ? `chain:${chainId}` : resolveCanonicalKey(otherNodeId);
      if (!otherKey || otherKey === cw.anchorKey) return true;
      const sourceKey = cw.anchorSide === 'source' ? cw.anchorKey : otherKey;
      const targetKey = cw.anchorSide === 'source' ? otherKey : cw.anchorKey;
      if (cw.replace?.sharedTargetKeys && cw.replace.sharedTargetKeys.length > 1) {
        const { oldSourceKey, sharedTargetKeys } = cw.replace;
        if (sourceKey === oldSourceKey) return true;
        let anyChanged = false;
        commitEffective((p) => {
          let next = p;
          for (const t of sharedTargetKeys) {
            const r = reconnectOverviewWire(next, oldSourceKey, t, sourceKey, t);
            if (r.changed) {
              anyChanged = true;
              next = r.project;
            }
          }
          return next;
        });
        if (anyChanged) {
          showUndoToast(
            `已把 ${sharedTargetKeys.map(cardDisplayLabel).join('、')} 的前置换成「${cardDisplayLabel(sourceKey)}」`,
            triggerUndo,
          );
        }
        return true;
      }
      if (cw.replace) {
        if (sourceKey === cw.replace.oldSourceKey && targetKey === cw.replace.oldTargetKey) return true;
        initiateWireConnect(sourceKey, targetKey, {
          oldSourceKey: cw.replace.oldSourceKey,
          oldTargetKey: cw.replace.oldTargetKey,
        });
      } else {
        initiateWireConnect(sourceKey, targetKey);
      }
      return true;
    },
    [resolveCanonicalKey, initiateWireConnect, commitEffective, cardDisplayLabel, triggerUndo],
  );

  const startClickRewire = useCallback(
    (edge: Edge, anchorSide: 'source' | 'target', clientX: number, clientY: number) => {
      const { sourceKey: oldSourceKey, targetKey: oldTargetKey, targetKeys } = edgeKeys(edge);
      if (!oldSourceKey || !oldTargetKey) return;
      if (targetKeys.length > 1 && anchorSide === 'source') {
        showToast({
          message: `${targetKeys.length} 条线路共用此连接，请分别更换落地节点。`,
          variant: 'info',
        });
        return;
      }
      const rect = wrapperRef.current?.getBoundingClientRect();
      if (!rect) return;
      setMenu(null);
      setCardMenu(null);
      setEdgeMenu(null);
      setMoveMenu(null);
      setElsewhere(null);
      setClickWireAnchor({
        anchorNodeId: anchorSide === 'source' ? edge.source : edge.target,
        anchorKey: anchorSide === 'source' ? oldSourceKey : oldTargetKey,
        anchorHandleId: (anchorSide === 'source' ? edge.sourceHandle : edge.targetHandle) ?? null,
        anchorSide,
        replace: {
          oldSourceKey,
          oldTargetKey,
          ...(targetKeys.length > 1 ? { sharedTargetKeys: targetKeys } : {}),
        },
      });
      setClickWireCursor({ x: clientX - rect.left, y: clientY - rect.top });
    },
    [edgeKeys],
  );

  clickWireHandleRef.current = (nodeId, handleId, handleType, clientX, clientY) => {
    if (Date.now() - lastDragConnectAtRef.current < 250) return;
    if (clickWireAnchorRef.current) {
      completeClickWireTo(nodeId);
      return;
    }
    const anchorKey = resolveHandleKey(nodeId, handleId);
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!anchorKey || !rect) return;
    setMenu(null);
    setCardMenu(null);
    setEdgeMenu(null);
    setMoveMenu(null);
    setElsewhere(null);
    setClickWireAnchor({
      anchorNodeId: nodeId,
      anchorKey,
      anchorHandleId: handleId,
      anchorSide: handleType,
    });
    setClickWireCursor({ x: clientX - rect.left, y: clientY - rect.top });
  };

  clickWireCardRef.current = (nodeId, chainId) => {
    if (!clickWireAnchorRef.current) return false;
    return completeClickWireTo(nodeId, chainId);
  };

  const handleConnect = useCallback(
    (connection: Connection) => {
      lastDragConnectAtRef.current = Date.now();
      setClickWireAnchor(null);
      setClickWireCursor(null);
      const sourceKey = resolveHandleKey(connection.source, connection.sourceHandle);
      const targetKey = resolveHandleKey(connection.target, connection.targetHandle);
      if (!sourceKey || !targetKey) return;
      initiateWireConnect(sourceKey, targetKey);
    },
    [resolveHandleKey, resolveCanonicalKey, initiateWireConnect],
  );

  const edgeReconnectSuccessfulRef = useRef(true);
  const reconnectDownRef = useRef<{ x: number; y: number } | null>(null);
  const handleReconnectStart = useCallback(
    (event: React.MouseEvent, _edge: Edge, _handleType: HandleType) => {
      edgeReconnectSuccessfulRef.current = false;
      reconnectDownRef.current = { x: event.clientX, y: event.clientY };
      setEdgeMenu(null);
      setClickWireAnchor(null);
      setClickWireCursor(null);
    },
    [],
  );
  const handleReconnect: OnReconnect<Edge> = useCallback(
    (oldEdge, newConnection) => {
      edgeReconnectSuccessfulRef.current = true;
      lastDragConnectAtRef.current = Date.now();
      const { sourceKey: oldSourceKey, targetKey: oldTargetKey, targetKeys } = edgeKeys(oldEdge);
      // A row line shared by several chains: moving its 前置 end moves all of them to the new 前置;
      // moving the row end has no single meaning, so it is left to each chain card
      if (targetKeys.length > 1 && oldSourceKey) {
        const keepsRow =
          newConnection.target === oldEdge.target && newConnection.targetHandle === oldEdge.targetHandle;
        const newSource = resolveHandleKey(newConnection.source, newConnection.sourceHandle);
        if (!keepsRow || !newSource) {
          showToast({
            message: `${targetKeys.length} 条线路共用此连接，请分别更换落地节点。`,
            variant: 'info',
          });
          return;
        }
        if (newSource === oldSourceKey) return;
        let anyChanged = false;
        commitEffective((p) => {
          let next = p;
          for (const t of targetKeys) {
            const r = reconnectOverviewWire(next, oldSourceKey, t, newSource, t);
            if (r.changed) {
              anyChanged = true;
              next = r.project;
            }
          }
          return next;
        });
        if (anyChanged) {
          showUndoToast(
            `已把 ${targetKeys.map(cardDisplayLabel).join('、')} 的前置换成「${cardDisplayLabel(newSource)}」`,
            triggerUndo,
          );
        }
        return;
      }
      // An end left where it was keeps meaning what it meant (a VPS row end still means its chain)
      // (on a VPS card each row is its own chain: a different row's dot is a different source)
      const newSourceKey =
        newConnection.source === oldEdge.source && newConnection.sourceHandle === oldEdge.sourceHandle
          ? oldSourceKey
          : resolveHandleKey(newConnection.source, newConnection.sourceHandle);
      const newTargetKey =
        newConnection.target === oldEdge.target && newConnection.targetHandle === oldEdge.targetHandle
          ? oldTargetKey
          : resolveHandleKey(newConnection.target, newConnection.targetHandle);
      if (!oldSourceKey || !oldTargetKey || !newSourceKey || !newTargetKey) return;
      if (oldSourceKey === newSourceKey && oldTargetKey === newTargetKey) return;
      initiateWireConnect(newSourceKey, newTargetKey, { oldSourceKey, oldTargetKey });
    },
    [edgeKeys, resolveCanonicalKey, resolveHandleKey, initiateWireConnect, commitEffective, cardDisplayLabel, triggerUndo],
  );
  const handleReconnectEnd = useCallback(
    (
      event: MouseEvent | TouchEvent,
      edge: Edge,
      handleType: HandleType,
      _connectionState: FinalConnectionState,
    ) => {
      const pt = eventClientPoint(event);
      const down = reconnectDownRef.current;
      reconnectDownRef.current = null;
      if (!edgeReconnectSuccessfulRef.current) {
        const dist = pt && down ? Math.hypot(pt.x - down.x, pt.y - down.y) : Number.POSITIVE_INFINITY;
        if (dist < 10 && pt) {
          // Clicking an existing wire's endpoint picks it up onto the cursor instead of deleting it
          lastDragConnectAtRef.current = Date.now();
          startClickRewire(edge, handleType, pt.x, pt.y);
        } else {
          detachEdge(edge);
        }
      }
      edgeReconnectSuccessfulRef.current = true;
    },
    [detachEdge, startClickRewire],
  );

  const handleConfirmWireConfig = useCallback(
    (result: ConnectionConfigResult) => {
      if (!pendingWire) return;
      const { connection, replaceWire } = pendingWire;
      setPendingWire(null);
      const keywordGroups = parseCustomKeywordsInput(result.customKeywords);

      let wireRes: ConnectWireResult | null = null;
      let guideDragChain = false;
      const clearingTakeover = Boolean(isSandbox && board && replaceWire?.oldTargetKey === 'builtin:PROXY');
      const effectiveReplace = clearingTakeover ? undefined : replaceWire;
      const runCommit = (updater: (eff: Project) => Project) => {
        if (clearingTakeover && board) {
          onChangeProject((p) => {
            const cleared = setSandboxProxyTakeover(p, board.id, null);
            const next = commitOnBoard(cleared, board.id, updater);
            return wireRes?.error ? p : next;
          });
        } else {
          commitEffective(updater);
        }
      };

      if (connection.kind === 'local-to-landing') {
        guideDragChain = true;
        runCommit((p) => {
          let base = p;
          if (effectiveReplace && effectiveReplace.oldSourceKey === LOCAL_DEVICE_KEY && board) {
            base = disconnectLocalEntry(base, board.id, effectiveReplace.oldTargetKey).project;
          }
          const res = connectLocalDirectLanding(base, board?.id ?? null, connection.targetSubId, {
            landingNodeName: result.landingNodeName ?? '',
            chainName: result.chainName,
          });
          wireRes = res;
          return res.error ? p : res.project;
        });
        const resLocal = wireRes as ConnectWireResult | null;
        if (!board && showLocalOnAll && resLocal && !resLocal.error && resLocal.createdCardKeys[0]) {
          const chainKey = resLocal.createdCardKeys[0];
          setLocalTargetsOnAll((prev) => {
            const cleaned =
              effectiveReplace?.oldSourceKey === LOCAL_DEVICE_KEY
                ? prev.filter((k) => k !== effectiveReplace.oldTargetKey)
                : prev;
            return cleaned.includes(chainKey) ? cleaned : [...cleaned, chainKey];
          });
        }
      } else if (connection.kind === 'chain-to-policy-fallback' && result.multiChainFallback) {
        runCommit((p) => {
          let base = p;
          if (effectiveReplace) {
            const disc = disconnectOverviewWire(base, effectiveReplace.oldSourceKey, effectiveReplace.oldTargetKey);
            if (disc.changed) base = disc.project;
          }
          const res = applyMultiChainFallback(base, connection.targetPolicyId, result.multiChainFallback!);
          wireRes = res;
          return res.error ? p : res.project;
        });
      } else {
        let sourceKey = '';
        let targetKey = '';
        let opts: ConnectWireOptions = { boardId: board?.id ?? null };

        if (connection.kind === 'sub-to-landing') {
          guideDragChain = true;
          sourceKey = `sub:${connection.sourceSubId}`;
          targetKey = `sub:${connection.targetSubId}`;
          opts = {
            landing: {
              landingNodeName: result.landingNodeName ?? '',
              frontRegions: result.frontRegions,
              frontKeywordGroups: keywordGroups,
              frontStrategy: result.frontStrategy,
              frontPolicyName: result.frontPolicyName,
              chainName: result.chainName,
              ...(result.reuseFrontPolicyId ? { reuseFrontPolicyId: result.reuseFrontPolicyId } : {}),
            },
          };
        } else if (connection.kind === 'policy-to-landing') {
          guideDragChain = true;
          sourceKey = `policy:${connection.sourcePolicyId}`;
          targetKey = `sub:${connection.targetSubId}`;
          opts = {
            landingNodeName: result.landingNodeName,
            chainName: result.chainName,
          };
        } else if (connection.kind === 'sub-to-chain') {
          sourceKey = `sub:${connection.sourceSubId}`;
          targetKey = `chain:${connection.targetChainId}`;
          opts = {
            front: {
              frontRegions: result.frontRegions,
              frontKeywordGroups: keywordGroups,
              frontStrategy: result.frontStrategy,
              frontPolicyName: result.frontPolicyName,
              ...(result.reuseFrontPolicyId ? { reuseFrontPolicyId: result.reuseFrontPolicyId } : {}),
            },
          };
        } else if (connection.kind === 'landing-to-policy') {
          sourceKey = `sub:${connection.sourceSubId}`;
          targetKey = `policy:${connection.targetPolicyId}`;
          opts = result.useChainId
            ? { useChainId: result.useChainId }
            : {
                landingNodeName: result.landingNodeName,
                chainName: result.chainName,
                chainVia: result.chainVia,
              };
        } else if (connection.kind === 'sub-to-policy') {
          sourceKey = `sub:${connection.sourceSubId}`;
          targetKey = `policy:${connection.targetPolicyId}`;
          const srcSub = effectiveProject.subscriptions.find((s) => s.id === connection.sourceSubId);
          if (srcSub?.kind === 'landing') {
            opts = result.useChainId
              ? { useChainId: result.useChainId }
              : {
                  landingNodeName: result.landingNodeName,
                  chainName: result.chainName,
                  chainVia: result.chainVia,
                };
          } else {
            opts = {
              front: {
                frontRegions: result.frontRegions,
                frontKeywordGroups: keywordGroups,
                frontStrategy: result.frontStrategy,
              },
            };
          }
        }

        runCommit((p) => {
          const res = effectiveReplace
            ? reconnectOverviewWire(
                p,
                effectiveReplace.oldSourceKey,
                effectiveReplace.oldTargetKey,
                sourceKey,
                targetKey,
                opts,
              )
            : connectOverviewCards(p, sourceKey, targetKey, opts);
          wireRes = res;
          return res.project;
        });
      }

      const res = wireRes as ConnectWireResult | null;
      if (!res) return;
      if (res.error) {
        showToast({ message: res.error, variant: 'warning' });
        return;
      }
      if (res.changed) {
        const msg = guideDragChain
          ? `${res.summary} · 从右侧圆点拖入组合线路`
          : res.summary;
        showUndoToast(msg, triggerUndo);
        if (res.createdCardKeys.length > 0) {
          const lastKey = res.createdCardKeys[res.createdCardKeys.length - 1];
          pendingApplyFlashRef.current = res.createdCardKeys;
          pendingFocus.current = lastKey;
        }
      } else if (res.summary) {
        showToast({ message: res.summary, variant: 'info' });
      }
    },
    [pendingWire, isSandbox, onChangeProject, commitEffective, board, showLocalOnAll, effectiveProject.subscriptions, triggerUndo],
  );

  const handleApplySplit = useCallback(
    (input: SplitRouteInput) => {
      let result: SplitRouteResult | null = null;
      commitEffective((p) => {
        result = splitRouteSubset(p, input);
        return result.project;
      });
      const applied = result as SplitRouteResult | null;
      if (!applied || !applied.subsetRouteId) return;
      if (applied.addedRuleSetId && onRefreshRuleSet) {
        void onRefreshRuleSet(applied.addedRuleSetId);
      }
      if (applied.createdPolicyId) {
        onSelect({ kind: 'policy', id: applied.createdPolicyId });
      } else {
        onSelect({ kind: 'route', id: applied.subsetRouteId });
      }
      showUndoToast(applied.summary, triggerUndo);
      if (applied.exitCardKey) {
        pendingApplyFlashRef.current = [applied.exitCardKey];
        pendingFocus.current = applied.exitCardKey;
      }
    },
    [commitEffective, onRefreshRuleSet, onSelect, triggerUndo],
  );
  // Card changes may place a new card, but must not move the viewport.
  useEffect(() => {
    const prev = prevKeysRef.current;
    prevKeysRef.current = new Set(keys);
    const added = keys.filter((k) => !prev.has(k));
    const place = placeRef.current;
    if (place && Date.now() < place.until) {
      const k = added.find((x) => x.startsWith(place.prefix));
      if (k) {
        placeRef.current = null;
        onChangeProject((p) => setCardPosition(p, boardIdRef.current, k, { x: place.x, y: place.y, flow: true }));
        return;
      }
    }
  }, [keys, onChangeProject]);

  // Right-click (or double-click) on empty canvas: quick creation & layout menu
  const [menu, setMenu] = useState<{ left: number; top: number; at: { x: number; y: number } } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [cardMenu, setCardMenu] = useState<{ cardKey: string; left: number; top: number } | null>(null);
  const cardMenuRef = useRef<HTMLDivElement>(null);
  openCardMenuRef.current = (cardKey, x, y) => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMenu(null);
    setMoveMenu(null);
    setEdgeMenu(null);
    setCardMenu({
      cardKey,
      left: Math.max(8, Math.min(x - rect.left, rect.width - 210)),
      top: Math.max(8, Math.min(y - rect.top, rect.height - 200)),
    });
  };
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (!(e instanceof KeyboardEvent) && menuRef.current?.contains(e.target as globalThis.Node)) return;
      setMenu(null);
    };
    window.addEventListener('pointerdown', close, { capture: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, { capture: true });
      window.removeEventListener('keydown', close);
    };
  }, [menu]);
  useEffect(() => {
    if (!cardMenu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (!(e instanceof KeyboardEvent) && cardMenuRef.current?.contains(e.target as globalThis.Node)) return;
      setCardMenu(null);
    };
    window.addEventListener('pointerdown', close, { capture: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, { capture: true });
      window.removeEventListener('keydown', close);
    };
  }, [cardMenu]);
  const handleAutoLayout = useCallback(() => {
    if (hasManualLayout) {
      onChangeProject((p) => clearCardPositions(p, board?.id ?? null));
    }
    window.setTimeout(fit, hasManualLayout ? 200 : 40);
  }, [hasManualLayout, onChangeProject, board, fit]);
  const openCanvasMenuAt = useCallback(
    (clientX: number, clientY: number) => {
      const wrapper = wrapperRef.current;
      if (!wrapper) return;
      const rect = wrapper.getBoundingClientRect();
      setCardMenu(null);
      setMoveMenu(null);
      setEdgeMenu(null);
      setMenu({
        left: Math.max(8, Math.min(clientX - rect.left, rect.width - 250)),
        top: Math.max(8, Math.min(clientY - rect.top, rect.height - 380)),
        at: screenToFlowPosition({ x: clientX, y: clientY }),
      });
    },
    [screenToFlowPosition],
  );
  const freeLandingNodes = useMemo(
    () =>
      effectiveProject.subscriptions
        .filter((sub) => sub.kind === 'landing')
        .flatMap((sub) =>
          (sub.cache?.nodes ?? [])
            .filter(
              (n) =>
                !isInfoNodeName(n.name) &&
                !effectiveProject.chains.some(
                  (c) =>
                    c.landing.kind === 'sub' && c.landing.subscriptionId === sub.id && c.landing.nodeName === n.name,
                ),
            )
            .map((n) => ({ subId: sub.id, node: n.name })),
        ),
    [effectiveProject.subscriptions, effectiveProject.chains],
  );
  // 「移到…」: a chip's exit picked from a list (right-click, or long press on touch screens)
  const [moveMenu, setMoveMenu] = useState<{ routeId: string; left: number; top: number } | null>(null);
  const [moveFilter, setMoveFilter] = useState('');
  const moveMenuRef = useRef<HTMLDivElement>(null);
  openMoveRef.current = (routeId, x, y) => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMoveFilter('');
    setEdgeMenu(null);
    setCardMenu(null);
    setMenu(null);
    setMoveMenu({
      routeId,
      left: Math.max(8, Math.min(x - rect.left, rect.width - 250)),
      top: Math.max(8, Math.min(y - rect.top, rect.height - 455)),
    });
  };
  useEffect(() => {
    if (!moveMenu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (!(e instanceof KeyboardEvent) && moveMenuRef.current?.contains(e.target as globalThis.Node)) return;
      setMoveMenu(null);
    };
    window.addEventListener('pointerdown', close, { capture: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, { capture: true });
      window.removeEventListener('keydown', close);
    };
  }, [moveMenu]);
  const exitOptions = useMemo(() => {
    const out: { key: string; label: string; group: string; exit: ExitRef }[] = [];
    for (const p of effectiveProject.policies) {
      if (!p.autoForRouteId)
        out.push({ key: `policy:${p.id}`, label: p.name, group: '组合线路', exit: { kind: 'policy', policyId: p.id } });
    }
    for (const c of effectiveProject.chains)
      out.push({ key: `chain:${c.id}`, label: c.name, group: '线路', exit: { kind: 'chain', chainId: c.id } });
    for (const name of ['DIRECT', 'PROXY', 'REJECT'] as const) {
      out.push({
        key: `builtin:${name}`,
        label: `${BUILTIN_LABEL[name]}（${name}）`,
        group: '内置',
        exit: { kind: 'builtin', name },
      });
    }
    return out;
  }, [effectiveProject.policies, effectiveProject.chains]);
  const currentExitKey = (routeId: string) => {
    const t =
      routeId === '__FINAL__'
        ? effectiveProject.final
        : effectiveProject.routes.find((r) => r.id === routeId)?.target;
    if (!t) return '';
    if (t.kind === 'policy') return `policy:${t.policyId}`;
    if (t.kind === 'chain') return `chain:${t.chainId}`;
    if (t.kind === 'builtin') return `builtin:${t.name}`;
    return '';
  };

  const aliasable = useMemo(
    () => cards.filter((c) => c.data.onAddAlias).map((c) => ({ key: c.key, title: c.data.title })),
    [cards],
  );
  // Only entering a board warrants an automatic fit. A dock resize, or a
  // remeasurement after editing cards, must preserve the exact pan and zoom.
  const lastFittedBoard = useRef<string | null | undefined>(undefined);
  const currentBoard = board?.id ?? null;
  const ready = nodesInitialized && Object.keys(heights).length > 0;
  useEffect(() => {
    if (!ready || lastFittedBoard.current === currentBoard) return;
    const frame = requestAnimationFrame(() => {
      lastFittedBoard.current = currentBoard;
      if (!pendingFocus.current) fit();
    });
    return () => cancelAnimationFrame(frame);
  }, [currentBoard, ready, fit]);

  const focusCard = useCallback(
    (wanted: string) => {
      // a chain drawn as a VPS row: go to that VPS card
      const chainId = wanted.startsWith('chain:') ? wanted.slice('chain:'.length) : null;
      const key =
        positions.has(wanted) || !chainId
          ? wanted
          : (cards.find((c) => c.data.landingNodes?.some((n) => n.chainId === chainId))?.key ?? wanted);
      const p = positions.get(key);
      const card = cards.find((c) => c.key === key);
      if (!p || !card) return;
      const zoom = Math.max(getZoom(), 0.9);
      void setCenter(p.x + W[card.data.column] / 2, p.y + p.h / 2, {
        zoom,
        duration: 250,
      });
    },
    [positions, cards, setCenter, getZoom],
  );

  // Only an explicit request to locate the group may move the viewport.
  const located = useRef(0);
  useEffect(() => {
    if (!locate || located.current === locate || !ready || !pulse?.agent) return;
    const endpoints = new Set([...freshWires].flatMap(w => [w.at, w.from]));
    const targets = nodes.filter(n => n.data.pulse !== 'gone' && (n.data.pulse || n.data.childPulse || endpoints.has(n.id)));
    if (!targets.length) {
      if (board && !isSandbox && allCards.some(c => pulse.changes.added.has(c.key) || pulse.changes.changed.has(c.key) ||
        c.data.routes?.some(r => pulse.changes.routes.has(r.routeId)))) {
        setBoardId(null);
      }
      return;
    }
    const frame = requestAnimationFrame(() => {
      located.current = locate;
      void fitView({ nodes: targets.map(n => ({ id: n.id })), duration: 250, padding: '5%', maxZoom: 1.25 });
    });
    return () => cancelAnimationFrame(frame);
  }, [locate, ready, nodes, fitView, freshWires, pulse, board, setBoardId, allCards, isSandbox]);

  // Jump to a card, switching 图层 first when it is not on the one shown; it flashes once it is there
  const goToCard = useCallback(
    (key: string, toBoard: string | null | undefined) => {
      const ring = () =>
        flash({ added: new Set(), removed: new Set(), changed: new Set([key]), routes: new Set(), links: new Set() });
      if (toBoard === undefined || toBoard === (board?.id ?? null)) {
        focusCard(key);
        window.setTimeout(ring, 260);
        return;
      }
      pendingFocus.current = key;
      setBoardId(toBoard);
    },
    [board, focusCard, flash, setBoardId],
  );
  useEffect(() => {
    const rawKey = pendingFocus.current;
    if (!rawKey) return;
    const resolveDisplayedKey = (k: string): string | null => {
      if (positions.has(k)) return k;
      if (k.startsWith('policy:')) {
        const pid = k.slice('policy:'.length);
        const stacked = cards.find((c) => c.data.groups?.some((g) => g.id === pid));
        if (stacked && positions.has(stacked.key)) return stacked.key;
      }
      // a chain drawn as a VPS row: that VPS card
      if (k.startsWith('chain:')) {
        const cid = k.slice('chain:'.length);
        const vps = cards.find((c) => c.data.landingNodes?.some((n) => n.chainId === cid));
        if (vps && positions.has(vps.key)) return vps.key;
      }
      return null;
    };
    const key = resolveDisplayedKey(rawKey);
    // Measured, so the layout around it is final
    if (!key || heights[key] === undefined) return;
    // Wait for the layer's cards to settle (heights get measured); a re-run reschedules
    const t = window.setTimeout(() => {
      if (pendingFocus.current !== rawKey) return;
      pendingFocus.current = null;
      const batch = pendingApplyFlashRef.current;
      pendingApplyFlashRef.current = [];
      const flashKeys = new Set<string>([key]);
      for (const bk of batch) {
        const resolved = resolveDisplayedKey(bk);
        if (resolved) flashKeys.add(resolved);
      }
      focusCard(key);
      window.setTimeout(
        () =>
          flash({ added: new Set(), removed: new Set(), changed: flashKeys, routes: new Set(), links: new Set() }),
        260,
      );
    }, 120);
    return () => window.clearTimeout(t);
  }, [positions, heights, cards, focusCard, flash]);

  // 「↗ N」 on a 图层 card: the connected cards that are not on it
  const [elsewhere, setElsewhere] = useState<{
    from: string;
    keys: string[];
    left: number;
    top: number;
  } | null>(null);
  const elsewhereRef = useRef<HTMLDivElement>(null);
  openElsewhereRef.current = (from, keys, x, y) => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    setElsewhere({
      from,
      keys,
      left: Math.max(8, Math.min(x - rect.left, rect.width - 280)),
      top: Math.max(8, Math.min(y - rect.top + 8, rect.height - 260)),
    });
  };
  useEffect(() => {
    if (!elsewhere) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (!(e instanceof KeyboardEvent) && elsewhereRef.current?.contains(e.target as globalThis.Node)) return;
      setElsewhere(null);
    };
    window.addEventListener('pointerdown', close, { capture: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, { capture: true });
      window.removeEventListener('keydown', close);
    };
  }, [elsewhere]);
  useEffect(() => setElsewhere(null), [board?.id]);
  /** Another 图层 a card is on (not the one shown), else 「主图层」 (null). */
  const layerOf = useCallback(
    (key: string) => (layout.boards ?? []).find((b) => b.id !== board?.id && b.cards.includes(key)) ?? null,
    [layout.boards, board],
  );

  // 图层 management (sandbox draft layers + view layers)
  const addable = useMemo<PickableCard[]>(() => {
    if (!board) return [];
    const onSet = new Set(board.cards);
    if (!isSandbox) {
      const items: PickableCard[] = allCards
        .filter((c) => !c.data.aliasOf && !c.data.placeholder && !onSet.has(c.key))
        .map((c) => ({ key: c.key, title: c.data.title, column: c.data.column }));
      if (!onSet.has(LOCAL_DEVICE_KEY)) {
        items.unshift({ key: LOCAL_DEVICE_KEY, title: '本机流量入口', column: 'source' });
      }
      return items;
    }

    // On a sandbox layer: let the user pull ANY existing main-project subscription, policy,
    // chain, or builtin cleanly (individual canonical keys, no old tangled wires!)
    const items: PickableCard[] = [];
    const seen = new Set<string>();
    const push = (item: PickableCard) => {
      if (onSet.has(item.key) || seen.has(item.key)) return;
      seen.add(item.key);
      items.push(item);
    };

    const routeTargetKeys = new Set<string>();
    for (const r of project.routes) {
      if (r.target.kind === 'policy') routeTargetKeys.add(`policy:${r.target.policyId}`);
      else if (r.target.kind === 'chain') routeTargetKeys.add(`chain:${r.target.chainId}`);
    }
    if (project.final.kind === 'policy') routeTargetKeys.add(`policy:${project.final.policyId}`);
    else if (project.final.kind === 'chain') routeTargetKeys.add(`chain:${project.final.chainId}`);

    push({ key: LOCAL_DEVICE_KEY, title: '本机流量入口', column: 'source' });
    for (const s of project.subscriptions) {
      push({
        key: `sub:${s.id}`,
        title: `${s.name}（${s.kind === 'landing' ? '落地' : '机场'}）`,
        column: 'source',
      });
    }
    if (project.manualNodes.length > 0) {
      push({ key: MANUAL_KEY, title: '手动节点', column: 'source' });
    }
    for (const c of effectiveProject.chains) {
      push({
        key: `chain:${c.id}`,
        title: c.name,
        column: routeTargetKeys.has(`chain:${c.id}`) ? 'exit' : 'inner',
      });
    }
    for (const c of project.chains) {
      push({
        key: `chain:${c.id}`,
        title: c.name,
        column: routeTargetKeys.has(`chain:${c.id}`) ? 'exit' : 'inner',
      });
    }
    for (const p of effectiveProject.policies) {
      if (p.autoForRouteId) continue;
      push({
        key: `policy:${p.id}`,
        title: p.name,
        column: routeTargetKeys.has(`policy:${p.id}`) ? 'exit' : 'inner',
      });
    }
    for (const p of project.policies) {
      if (p.autoForRouteId) continue;
      push({
        key: `policy:${p.id}`,
        title: p.name,
        column: routeTargetKeys.has(`policy:${p.id}`) ? 'exit' : 'inner',
      });
    }
    for (const name of ['PROXY', 'DIRECT', 'REJECT'] as const) {
      push({
        key: `builtin:${name}`,
        title: name === 'PROXY' ? 'PROXY（客户端当前节点）' : `${BUILTIN_LABEL[name]}（${name}）`,
        column: 'exit',
      });
    }
    return items;
  }, [allCards, board, isSandbox, project, effectiveProject]);

  const createSandboxLayer = () => {
    const id = generateUuid();
    const name = nextBoardName(project, '草稿');
    onChangeProject((p) => createSandboxBoard(p, { id, name }));
    setBoardId(id);
  };
  const createViewLayer = () => {
    const id = generateUuid();
    onChangeProject((p) => addBoard(p, { id, name: nextBoardName(p) }));
    setBoardId(id);
    setPanel('cards');
  };
  const deleteLayer = (id: string) => {
    const gone = findBoard(project, id);
    if (!gone) return;
    const targetProjectId = project.id;
    const index = (layout.boards ?? []).findIndex((b) => b.id === id);
    onChangeProject((p) => removeBoard(p, id));
    setBoardId(null);
    // Undo puts only the layer back, keeping whatever changed since
    showUndoToast(`已删除图层「${gone.name}」（主图层配置不变）`, () => {
      let restored = false;
      onChangeProject((p) => {
        if (p.id !== targetProjectId) return p;
        restored = true;
        return restoreBoard(p, gone, index);
      });
      if (restored) setBoardId(id);
    });
  };
  // "Netflix 走哪": each matching route with the exit it lands on
  const routeResults = useMemo(() => {
    if (!q) return [];
    const out: {
      routeId: string;
      name: string;
      exit: string;
      cardKey: string;
      isFinal: boolean;
    }[] = [];
    for (const c of cards) {
      // routes that use a chain drawn as a VPS row
      for (const n of c.data.landingNodes ?? []) {
        for (const r of n.routes ?? []) {
          if (r.hit) out.push({ routeId: r.routeId, name: r.name, exit: n.exitName ?? n.name, cardKey: c.key, isFinal: r.isFinal });
        }
      }
      for (const r of c.data.routes ?? []) {
        if (!r.hit) continue;
        let exit = c.data.title;
        if (c.data.groups || c.data.icon === 'route') {
          const target = r.isFinal
            ? effectiveProject.final
            : effectiveProject.routes.find((x) => x.id === r.routeId)?.target;
          if (target) exit = lineLabel(effectiveProject, target);
        }
        out.push({
          routeId: r.routeId,
          name: r.name,
          exit,
          cardKey: c.key,
          isFinal: r.isFinal,
        });
      }
    }
    return out;
  }, [cards, q, effectiveProject]);

  const hasLocalEntryVisible = board ? board.cards.includes(LOCAL_DEVICE_KEY) : showLocalOnAll;

  return (
    <div className="flex h-full w-full flex-col bg-[var(--bg-app)]">
      <div
        ref={wrapperRef}
        className="relative min-h-0 flex-1 bg-[var(--bg-app)]"
        onContextMenu={(e) => {
          if (!(e.target as HTMLElement).closest('.react-flow__pane')) return;
          e.preventDefault();
          openCanvasMenuAt(e.clientX, e.clientY);
        }}
        onDoubleClick={(e) => {
          if (!(e.target as HTMLElement).closest('.react-flow__pane')) return;
          openCanvasMenuAt(e.clientX, e.clientY);
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes(LANDING_MIME)) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={(e) => {
          const raw = e.dataTransfer.getData(LANDING_MIME);
          if (!raw) return;
          e.preventDefault();
          let parsed: { subId?: unknown; node?: unknown };
          try {
            parsed = JSON.parse(raw) as { subId?: unknown; node?: unknown };
          } catch {
            return;
          }
          if (typeof parsed.subId !== 'string' || !parsed.subId || typeof parsed.node !== 'string') {
            return;
          }
          placeNext('chain:', screenToFlowPosition({ x: e.clientX, y: e.clientY }));
          onCreateChainFromNode(parsed.subId, parsed.node);
        }}
      >
        <ReactFlow
          className={'topology-overview ' + (pulse?.agent ? 'agent-spotlight ' : '') + inlineClass}
          nodes={nodes}
          edges={visibleEdges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onPaneClick={() => {
            dismissAgent();
            if (clickWireAnchorRef.current) {
              setClickWireAnchor(null);
              setClickWireCursor(null);
              return;
            }
            setMenu(null);
            setCardMenu(null);
            setMoveMenu(null);
            setEdgeMenu(null);
            setElsewhere(null);
            setPanel(null);
            setQuery('');
            onSelect(null);
          }}
          onMove={() => {
            if (clickWireAnchorRef.current) setClickWireViewportTick((t) => t + 1);
          }}
          onNodeMouseEnter={(_e, n: CardNode) => setHovered(n.data.aliasOf ?? n.id)}
          onNodeMouseLeave={() => {
            setHovered(null);
            setHoveredRow(null);
          }}
          onNodesChange={handleNodesChange}
          onNodeDragStop={handleNodeDragStop}
          onConnect={handleConnect}
          connectOnClick={false}
          onReconnectStart={handleReconnectStart}
          onReconnect={handleReconnect}
          onReconnectEnd={handleReconnectEnd}
          onEdgeClick={openEdgeMenu}
          onEdgeContextMenu={(e, edge) => {
            e.stopPropagation();
            e.preventDefault();
            if (edge.data?.drawn) {
              openLineStyle({ id: lineKey(edge), x: e.clientX, y: e.clientY });
            } else {
              openEdgeMenu(e, edge);
            }
          }}
          nodesConnectable
          edgesReconnectable
          reconnectRadius={22}
          connectionLineStyle={{ stroke: 'var(--accent)', strokeWidth: 2, strokeDasharray: '4 3' }}
          nodesDraggable
          selectNodesOnDrag={false}
          nodeDragThreshold={4}
          minZoom={0.2}
          maxZoom={2}
          zoomOnDoubleClick={false}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={24} size={1.15} color="var(--map-dot)" />
      </ReactFlow>
      <TopologyTools
        command={command}
        onLayout={handleAutoLayout}
        onFocus={() => {
          const d = getDefaultLine(effectiveProject);
          const defaultCard = cards.find(({ data }) =>
            (data.dropExit && sameExitRef(d, data.dropExit))
            || (d.kind === 'policy' && data.groups?.some(g => g.id === d.policyId))
            || (d.kind === 'chain' && data.landingNodes?.some(n => n.chainId === d.chainId)));
          const key = pickedCard ?? defaultCard?.key;
          if (key) focusCard(key);
          else fit();
        }}
        onPanel={name => {
          setQuery('');
          if (name === 'cards' && !board) {
            setPanel(null);
            const rect = wrapperRef.current?.getBoundingClientRect();
            if (rect) openCanvasMenuAt(rect.left + 24, rect.top + 32);
          } else setPanel(name);
        }}
      />
      {panel && (
        <div ref={panelRef} className="topology-popover" role="dialog"
          aria-label={panel === 'layers' ? '管理图层' : panel === 'cards' ? '添加卡片' : '搜索拓扑'}>
          {panel === 'layers' ? (
            <LayerBar
              boards={layout.boards ?? []}
              activeId={board?.id ?? null}
              onSwitch={setBoardId}
              onCreateSandbox={createSandboxLayer}
              onCreateView={createViewLayer}
              onRename={(id, name) => onChangeProject((p) => renameBoard(p, id, name))}
              onDelete={deleteLayer}
              addable={addable}
              onAddCards={(keys) =>
                board &&
                onChangeProject((p) =>
                  isSandbox ? addCardsToSandbox(p, board.id, keys) : addCardsToBoard(p, board.id, keys),
                )
              }
            />
          ) : panel === 'cards' && board ? (
            <div className="w-72">
              <CardPickList items={addable} maxHeight={360}
                onPick={(key) => onChangeProject(p => isSandbox
                  ? addCardsToSandbox(p, board.id, [key]) : addCardsToBoard(p, board.id, [key]))}
                onPickAll={(keys) => {
                  onChangeProject(p => isSandbox
                    ? addCardsToSandbox(p, board.id, keys) : addCardsToBoard(p, board.id, keys));
                  setPanel(null);
                }}
              />
            </div>
          ) : (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && searchHits[0]) focusCard(routeResults[0]?.cardKey ?? searchHits[0]);
                  if (e.key === 'Escape') { setPanel(null); setQuery(''); }
                }}
                placeholder="搜索分流、线路…"
                className="w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pl-7 pr-6 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  title="清除"
                  onClick={() => setQuery('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
              {q && (
                <div className="absolute right-0 top-full z-30 mt-1.5 w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[12px]">
                  {searchHits.length === 0 ? (
                    <div className="px-3 py-1.5 text-[var(--text-muted)]">没有匹配的分流或线路</div>
                  ) : routeResults.length === 0 ? (
                    <div className="px-3 py-1.5 text-[var(--text-muted)]">
                      匹配 {searchHits.length} 张卡片，已在画布中高亮
                    </div>
                  ) : (
                    <>
                      {routeResults.slice(0, 6).map((r) => (
                        <button
                          key={r.routeId}
                          type="button"
                          onClick={() => {
                            focusCard(r.cardKey);
                            if (!r.isFinal) onSelect({ kind: 'route', id: r.routeId });
                          }}
                          className="flex w-full items-center gap-1.5 px-3 py-1 text-left hover:bg-[var(--bg-subtle)]"
                        >
                          <span className="truncate text-[var(--text-primary)]">{r.name}</span>
                          <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                          <span className="truncate text-[var(--text-muted)]">{r.exit}</span>
                        </button>
                      ))}
                      {routeResults.length > 6 && (
                        <div className="px-3 py-1 text-[var(--text-muted)]">
                          另有 {routeResults.length - 6} 条，见画布高亮
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          <button type="button" className="topology-popover-close" aria-label="关闭" onClick={() => {
            setPanel(null);
            setQuery('');
          }}><X size={14} /></button>
        </div>
      )}
      {menu && (
        <div
          ref={menuRef}
          className="absolute z-30 w-56 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[12px]"
          style={{ left: menu.left, top: menu.top }}
        >
          <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
            新建
          </div>
          {(
            [
              {
                label: '新建分流',
                run: () => onAddRoute(null),
              },
              {
                label: '新建组合线路',
                run: () => {
                  placeNext('policy:', menu.at);
                  onCreatePolicy();
                },
              },
              { label: '设置主备线路…', run: () => setAggregateAt(menu.at) },
              ...(onOpenLandingSetup
                ? [
                    {
                      label: '配置 VPS 线路…',
                      run: () => onOpenLandingSetup(),
                    },
                  ]
                : freeLandingNodes.slice(0, 4).map((n) => ({
                    label: `新建线路：${n.node}`,
                    run: () => {
                      placeNext('chain:', menu.at);
                      onCreateChainFromNode(n.subId, n.node);
                    },
                  }))),
              {
                label: '添加订阅',
                run: () => {
                  placeNext('sub:', menu.at);
                  onAddSubscription();
                },
              },
            ] as { label: string; run: () => void }[]
          ).map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                setMenu(null);
                item.run();
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span className="truncate">{item.label}</span>
            </button>
          ))}
          <div className="my-1 border-t border-[var(--border-subtle)]" />
          <button
            type="button"
            onClick={() => {
              setMenu(null);
              handleAutoLayout();
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <span>自动排版</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMenu(null);
              fit();
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <LocateFixed className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <span>适应画布</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const at = menu.at;
              setMenu(null);
              if (board) {
                onChangeProject((p) =>
                  hasLocalEntryVisible
                    ? removeCardFromBoard(p, board.id, LOCAL_DEVICE_KEY)
                    : addCardsToBoard(p, board.id, [LOCAL_DEVICE_KEY], at),
                );
              } else {
                setShowLocalOnAll((v) => !v);
              }
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span>{hasLocalEntryVisible ? '隐藏「本机流量入口」' : '显示「本机流量入口」'}</span>
          </button>
          {board && (
            <>
              <div className="mt-1 border-t border-[var(--border-subtle)] px-3 pb-1 pt-1.5 text-[10px] font-medium text-[var(--text-muted)]">
                {isSandbox ? '添加订阅或组合线路' : '把已有卡片放到这里'}
              </div>
              <CardPickList
                items={addable}
                maxHeight={160}
                onPick={(key) => {
                  const at = menu.at;
                  setMenu(null);
                  onChangeProject((p) =>
                    isSandbox
                      ? addCardsToSandbox(p, board.id, [key], at)
                      : addCardsToBoard(p, board.id, [key], at),
                  );
                }}
              />
            </>
          )}
          {aliasable.length > 0 && (
            <>
              <div className="mt-1 border-t border-[var(--border-subtle)] px-3 pb-1 pt-1.5 text-[10px] font-medium text-[var(--text-muted)]">
                再显示一张相同卡片
              </div>
              <div className="max-h-36 overflow-auto">
                {aliasable.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => {
                      setMenu(null);
                      onChangeProject((p) => addOverviewAlias(p, c.key, menu.at, generateUuid()));
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                  >
                    <Copy className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{c.title}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {aggregateAt && <AggregateDialog project={effectiveProject} sandbox={isSandbox}
        close={() => setAggregateAt(null)} save={(id, update, takeover) => {
          onChangeProject(p => {
            let next = commitOnBoard(p, board?.id ?? null, update);
            const key = 'policy:' + id;
            if (board && !isSandbox) next = addCardsToBoard(next, board.id, [key]);
            if (board && isSandbox && takeover) next = setSandboxProxyTakeover(next, board.id, {kind:'policy',policyId:id});
            return setCardPosition(next, board?.id ?? null, key, { ...aggregateAt, flow: true });
          });
          onSelect({kind:'policy',id});
          showUndoToast('已创建故障转移线路', triggerUndo);
        }}/>}
      {bulkSource && <ReferenceDialog project={effectiveProject} initial={bulkSource} mode="replace"
        commit={commitEffective} undo={triggerUndo} close={() => setBulkSource(null)}/>}
      {cardMenu && (() => {
        const targetCard = cards.find((c) => c.key === cardMenu.cardKey);
        // a chain drawn as a VPS row: its own exit actions
        const rowChainId = cardMenu.cardKey.startsWith('chain:') ? cardMenu.cardKey.slice('chain:'.length) : null;
        const row = !targetCard && rowChainId
          ? cards.flatMap((c) => c.data.landingNodes ?? []).find((n) => n.chainId === rowChainId)
          : undefined;
        if (!targetCard && !row) return null;
        const source: ExitRef | null = targetCard?.data.dropExit ?? (rowChainId ? { kind: 'chain', chainId: rowChainId } : null);
        const d: Partial<CardBase> & { title: string } = targetCard
          ? targetCard.data
          : { title: row!.exitName ?? row!.name, onAddRoute: row!.onAddRoute, onSplitRoute: row!.onSplitRoute };
        return (
          <div
            ref={cardMenuRef}
            className="absolute z-30 w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[12px]"
            style={{ left: cardMenu.left, top: cardMenu.top }}
          >
            <div className="truncate px-3 py-1 text-[11px] font-medium text-[var(--text-muted)]">{d.title}</div>
            {source && <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--bg-subtle)]"
              onClick={() => { setCardMenu(null); setBulkSource(source); }}>
              <ArrowRight size={14}/>批量更换线路…
            </button>}
            {d.onAddRoute && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onAddRoute?.();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>使用此线路新建分流</span>
              </button>
            )}
            {d.onSplitRoute && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onSplitRoute?.();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]/70"
              >
                <Split className="h-3.5 w-3.5 shrink-0" />
                <span>为部分规则另选线路…</span>
              </button>
            )}
            {d.onToggleProxyTakeover && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onToggleProxyTakeover?.();
                }}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--bg-subtle)] ${
                  d.proxyTakeover ? 'text-[var(--danger)]' : 'font-medium text-[var(--accent)]'
                }`}
              >
                <Shield className="h-3.5 w-3.5 shrink-0" />
                <span>{d.proxyTakeover ? '取消 PROXY 默认线路' : '设为 PROXY 默认线路'}</span>
              </button>
            )}
            {d.onRefresh && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onRefresh?.();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                <RefreshCw className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>更新订阅节点</span>
              </button>
            )}
            {d.onAddAlias && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onAddAlias?.();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                <Copy className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>再显示一张相同卡片</span>
              </button>
            )}
            {d.onRemoveFromBoard && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onRemoveFromBoard?.();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                <X className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>从当前图层移除</span>
              </button>
            )}
            {d.onRemoveAlias && (
              <button
                type="button"
                onClick={() => {
                  setCardMenu(null);
                  d.onRemoveAlias?.();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                <X className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>移除重复显示的卡片</span>
              </button>
            )}
          </div>
        );
      })()}
      {elsewhere && (
        <div
          ref={elsewhereRef}
          className="absolute z-30 w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[12px]"
          style={{ left: elsewhere.left, top: elsewhere.top }}
        >
          <div className="px-3 py-1 text-[11px] text-[var(--text-muted)]">其他图层的关联卡片</div>
          {elsewhere.keys.map((key) => {
            const c = allCards.find((x) => x.key === key);
            if (!c) return null;
            const other = layerOf(key);
            return (
              <div key={key} className="flex items-center gap-1.5 px-3 py-1 hover:bg-[var(--bg-subtle)]">
                <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" title={c.data.title}>
                  {c.data.title}
                </span>
                <button
                  type="button"
                  title={`切换到「${other?.name ?? '主图层'}」并定位到这张卡片`}
                  onClick={() => {
                    setElsewhere(null);
                    goToCard(key, other?.id ?? null);
                  }}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  去「{other?.name ?? '主图层'}」
                </button>
                <button
                  type="button"
                  title="把这张卡片也放到当前图层"
                  onClick={() => {
                    if (board) onChangeProject((p) => addCardsToBoard(p, board.id, [key]));
                    setElsewhere((cur) => {
                      if (!cur) return cur;
                      const keys = cur.keys.filter((k) => k !== key);
                      return keys.length ? { ...cur, keys } : null;
                    });
                  }}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-app)] hover:text-[var(--text-primary)]"
                >
                  放进来
                </button>
              </div>
            );
          })}
          {elsewhere.keys.length > 1 && (
            <button
              type="button"
              onClick={() => {
                if (board) onChangeProject((p) => addCardsToBoard(p, board.id, elsewhere.keys));
                setElsewhere(null);
              }}
              className="mt-1 w-full border-t border-[var(--border-subtle)] px-3 pb-0.5 pt-1.5 text-left text-[var(--accent)] hover:bg-[var(--bg-subtle)]"
            >
              全部放进来（{elsewhere.keys.length} 张）
            </button>
          )}
        </div>
      )}
      {clickWireAnchor && clickWireCursor && (() => {
        // Read live anchor port screen position so panning/zooming keeps the wire locked to the dot
        void clickWireViewportTick;
        const wrap = wrapperRef.current;
        if (!wrap) return null;
        const wrapRect = wrap.getBoundingClientRect();
        const escNode = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(clickWireAnchor.anchorNodeId) : clickWireAnchor.anchorNodeId;
        const escHandle =
          clickWireAnchor.anchorHandleId && typeof CSS !== 'undefined' && CSS.escape
            ? CSS.escape(clickWireAnchor.anchorHandleId)
            : clickWireAnchor.anchorHandleId;
        const el =
          (escHandle
            ? wrap.querySelector<HTMLElement>(`.react-flow__handle[data-nodeid="${escNode}"][data-handleid="${escHandle}"]`)
            : null) ??
          wrap.querySelector<HTMLElement>(`.react-flow__handle[data-nodeid="${escNode}"].${clickWireAnchor.anchorSide}`) ??
          wrap.querySelector<HTMLElement>(`.react-flow__node[data-id="${escNode}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const startX = el.classList.contains('react-flow__handle')
          ? r.left + r.width / 2 - wrapRect.left
          : (clickWireAnchor.anchorSide === 'source' ? r.right : r.left) - wrapRect.left;
        const startY = r.top + r.height / 2 - wrapRect.top;
        const forward = clickWireAnchor.anchorSide === 'source';
        const [path] = getBezierPath({
          sourceX: forward ? startX : clickWireCursor.x,
          sourceY: forward ? startY : clickWireCursor.y,
          sourcePosition: Position.Right,
          targetX: forward ? clickWireCursor.x : startX,
          targetY: forward ? clickWireCursor.y : startY,
          targetPosition: Position.Left,
        });
        return (
          <>
            <svg
              aria-hidden
              className="pointer-events-none absolute inset-0 z-20 h-full w-full overflow-visible"
            >
              <path
                d={path}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={6}
                strokeOpacity={0.18}
                strokeLinecap="round"
              />
              <path
                d={path}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={2.2}
                strokeDasharray="6 4"
                strokeLinecap="round"
              />
              <circle cx={startX} cy={startY} r={4.5} fill="var(--accent)" />
              <circle
                cx={clickWireCursor.x}
                cy={clickWireCursor.y}
                r={4.5}
                fill="var(--bg-surface)"
                stroke="var(--accent)"
                strokeWidth={2}
              />
            </svg>
            <div className="pointer-events-none absolute left-1/2 top-3 z-30 -translate-x-1/2 rounded-full border border-[var(--accent)]/40 bg-[var(--bg-surface)]/95 px-3 py-1 text-[11px] font-medium text-[var(--text-primary)] backdrop-blur-xs">
              <span className="text-[var(--accent)]">
                {clickWireAnchor.replace ? '改接连线中' : '连线中'}
              </span>
              ：点击目标{forward ? '卡片（接入左侧）' : '上游卡片（接入右侧）'}即可完成 · 右键或 Esc 取消
            </div>
          </>
        );
      })()}
      {edgeMenu && (() => {
        const keys = edgeKeys(edgeMenu.edge);
        const canMoveTarget = keys.targetKeys.length <= 1;
        const canMoveSource = keys.sourceKey !== LOCAL_DEVICE_KEY;
        return (
          <div
            ref={edgeMenuRef}
            className="absolute z-30 w-48 space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[12px]"
            style={{ left: edgeMenu.left, top: edgeMenu.top }}
          >
            <div className="truncate px-2 pb-0.5 text-[10px] text-[var(--text-muted)]" title={`${edgeMenu.sourceLabel} → ${edgeMenu.targetLabel}`}>
              {edgeMenu.sourceLabel} → {edgeMenu.targetLabel}
            </div>
            <button
              type="button"
              onClick={(e) => {
                setEdgeMenu(null);
                openLineStyle({ id: lineKey(edgeMenu.edge), x: e.clientX, y: e.clientY });
              }}
              className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
            >
              <Spline className="h-3.5 w-3.5 shrink-0" />
              连线样式
            </button>
            {canMoveTarget && (
              <button
                type="button"
                onClick={(e) => {
                  const targetEdge = edgeMenu.edge;
                  setEdgeMenu(null);
                  startClickRewire(targetEdge, 'source', e.clientX, e.clientY);
                }}
                className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
              >
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
                <span>重新选择连接目标</span>
              </button>
            )}
            {canMoveSource && (
              <button
                type="button"
                onClick={(e) => {
                  const targetEdge = edgeMenu.edge;
                  setEdgeMenu(null);
                  startClickRewire(targetEdge, 'target', e.clientX, e.clientY);
                }}
                className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
              >
                <Link2 className="h-3.5 w-3.5 shrink-0" />
                <span>改接上游（跟鼠标选）</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const targetEdge = edgeMenu.edge;
                setEdgeMenu(null);
                detachEdge(targetEdge);
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--danger)]/10 px-2.5 py-1.5 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger)] hover:text-white"
            >
              <Unlink className="h-3.5 w-3.5" />
              <span>断开连线</span>
            </button>
          </div>
        );
      })()}
      {moveMenu && (
        <div
          ref={moveMenuRef}
          className="absolute z-30 max-h-[calc(100%-16px)] w-60 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 text-[13px]"
          style={{ left: moveMenu.left, top: moveMenu.top }}
        >
          <button type="button"
            className="flex w-full items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 text-left text-[12px] hover:bg-[var(--bg-subtle)]"
            onClick={() => {
              const id = moveMenu.routeId;
              setMoveMenu(null);
              onChangeProject(p => setRouteExpanded(p, boardId, id, !expandedRoutes?.includes(id)));
            }}>
            <Layers size={14} />
            {expandedRoutes?.includes(moveMenu.routeId) ? '收回为标签' : '展开为卡片'}
          </button>
          <div className="px-3 py-1 text-[11px] text-[var(--text-muted)]">
            将「
            {moveMenu.routeId === '__FINAL__'
              ? 'FINAL'
              : (effectiveProject.routes.find((r) => r.id === moveMenu.routeId)?.name ?? '分流')}
            」移到…
          </div>
          {moveMenu.routeId !== '__FINAL__' && (
            <>
              <button
                type="button"
                onClick={() => {
                  const routeObj = effectiveProject.routes.find((r) => r.id === moveMenu.routeId);
                  const rid = moveMenu.routeId;
                  setMoveMenu(null);
                  setSplitModal({
                    parentRouteId: rid,
                    exitRef: routeObj?.target ?? null,
                  });
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]/70"
              >
                <Split className="h-3.5 w-3.5 shrink-0" />
                <span>为部分规则另选线路…</span>
              </button>
              <div className="my-1 border-t border-[var(--border-subtle)]" />
            </>
          )}
          {exitOptions.length > 8 && (
            <div className="px-2 pb-1">
              <input
                value={moveFilter}
                onChange={(e) => setMoveFilter(e.target.value)}
                placeholder="筛选线路…"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          )}
          <div className="max-h-72 overflow-auto">
            {exitOptions
              .filter((o) => !moveFilter.trim() || o.label.toLowerCase().includes(moveFilter.trim().toLowerCase()))
              .map((o) => {
                const current = o.key === currentExitKey(moveMenu.routeId);
                return (
                  <button
                    key={o.key}
                    type="button"
                    disabled={current}
                    onClick={() => {
                      handleDropRoute(moveMenu.routeId, o.exit);
                      setMoveMenu(null);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:cursor-default disabled:text-[var(--text-muted)] disabled:hover:bg-transparent"
                  >
                    <span className="w-10 shrink-0 whitespace-nowrap text-[11px] text-[var(--text-muted)]">
                      {o.group}
                    </span>
                    <span className="flex-1 truncate">{o.label}</span>
                    {current && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />}
                  </button>
                );
              })}
          </div>
        </div>
      )}
      </div>

      {footer}
      {editingFront && (
        <FilterDialog
          quickRegions
          title="筛选前置节点"
          description={
            <div className="mt-1 break-words text-[var(--text-muted)]">
              <p>{editingFront.policy.name} → {editingFront.chain.name}</p>
              {sharedFront && <p className="mt-1 text-[var(--accent)]">当前前置已共享，保存后将创建独立前置。</p>}
            </div>
          }
          project={effectiveProject}
          filter={editingFront.filter}
          saveLabel={isSandbox ? '保存到草稿' : '保存筛选'}
          onSave={(filter) => {
            let changed = false;
            commitEffective((p) => {
              const next = saveChainFront(p, project, editingFront, filter);
              changed = next !== p;
              return next;
            });
            if (changed) showUndoToast(`已更新「${editingFront.chain.name}」的前置筛选`, triggerUndo);
            else showToast({ variant: 'warning', message: '线路或前置已变化，请重新打开筛选。' });
          }}
          onClose={() => setEditingFront(null)}
        />
      )}
      <ConnectionConfigModal
        open={Boolean(pendingWire)}
        pending={pendingWire?.connection ?? null}
        project={effectiveProject}
        onClose={() => setPendingWire(null)}
        onConfirm={handleConfirmWireConfig}
      />

      <SplitRouteModal
        open={Boolean(splitModal)}
        project={effectiveProject}
        previewTarget={previewTarget}
        ruleSetCache={ruleSetCache}
        initialParentRouteId={splitModal?.parentRouteId}
        initialExitRef={splitModal?.exitRef}
        onClose={() => setSplitModal(null)}
        onApplySplit={handleApplySplit}
        onOpenLandingSetup={
          onOpenLandingSetup
            ? () => {
                setSplitModal(null);
                onOpenLandingSetup();
              }
            : undefined
        }
      />

    </div>
  );
};
