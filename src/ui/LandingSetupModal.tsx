import { exitNameWarning } from '@shared/model/exitNames';
import { usableNodeCount } from '@shared/subscription/cache';
import { displayLineName, displayNotice } from './displayLabels';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import './landing.css';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronRight,
  SlidersHorizontal,
  GitBranch,
  Globe,
  Plus,
  Search,
  Server,
  X,
} from 'lucide-react';
import { matchNodesByFilter } from '@shared/compile/filters';
import { resolveExitRefName } from '@shared/compile/names';
import { GITHUB_RULESET_CATALOG } from '@shared/github-catalog';
import { deriveRuleSetShortName } from '@shared/model/defaults';
import {
  buildFrontFilterForRegions,
  suggestedRelay,
  LANDING_FRONT_REGIONS,
  getAvailableFrontRegions,
  suggestFrontPolicyName,
  suggestLandingExitName,
  type ApplyLandingSetupInput,
  type LandingQuickNewRoute,
} from '@shared/model/landingSetup';
import { parseRuleBatch, ruleFromValue, ruleSetFromUrl } from '@shared/model/ruleInput';
import type { ExitRef, NodeRef, PolicyType, Project, Route } from '@shared/model/types';
import { isInfoNodeName } from '@shared/shadowrocket-spec';

export interface LandingSetupModalProps {
  open: boolean;
  project: Project;
  initialLanding?: NodeRef | null;
  isDraft?: boolean;
  onClose: () => void;
  onApply: (inputs: ApplyLandingSetupInput[]) => string | void;
  onRequestAddSubscription?: () => void;
}

interface LandingOption {
  key: string;
  ref: NodeRef;
  name: string;
  protocol: string;
  groupLabel: string;
  isLandingSub: boolean;
  isInfo: boolean;
  existingChainName?: string;
}

function nodeRefKey(ref: NodeRef): string {
  return ref.kind === 'sub' ? `sub:${ref.subscriptionId}:${ref.nodeName}` : `manual:${ref.manualNodeId}`;
}

function serializeVia(ref: ExitRef): string {
  if (ref.kind === 'policy') return `policy:${ref.policyId}`;
  if (ref.kind === 'chain') return `chain:${ref.chainId}`;
  if (ref.kind === 'builtin') return `builtin:${ref.name}`;
  return `node:${nodeRefKey(ref.node)}`;
}

function parseVia(raw: string): ExitRef | null {
  if (raw.startsWith('policy:')) return { kind: 'policy', policyId: raw.slice('policy:'.length) };
  if (raw.startsWith('chain:')) return { kind: 'chain', chainId: raw.slice('chain:'.length) };
  if (raw.startsWith('builtin:')) {
    const name = raw.slice('builtin:'.length);
    if (name === 'DIRECT' || name === 'PROXY' || name === 'REJECT') {
      return { kind: 'builtin', name };
    }
    return null;
  }
  if (raw.startsWith('node:sub:')) {
    const rest = raw.slice('node:sub:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return null;
    return {
      kind: 'node',
      node: { kind: 'sub', subscriptionId: rest.slice(0, sep), nodeName: rest.slice(sep + 1) },
    };
  }
  if (raw.startsWith('node:manual:')) {
    return { kind: 'node', node: { kind: 'manual', manualNodeId: raw.slice('node:manual:'.length) } };
  }
  return null;
}

function formatRouteSummary(project: Project, r: Route): string {
  if (r.matches.length === 0) return '无匹配条件';
  const first = r.matches[0];
  let head = '';
  if (first.kind === 'ruleset') {
    const rs = project.settings.ruleSets.find((x) => x.id === first.ruleSetId);
    head = `规则集 ${rs?.name ?? first.ruleSetId}`;
  } else if (first.kind === 'preset') {
    head = first.preset === 'lan' ? '局域网直连' : '国内流量';
  } else if (first.kind === 'rule') {
    head = first.value;
  } else {
    head = first.line;
  }
  return r.matches.length > 1 ? `${head} 等 ${r.matches.length} 项` : head;
}

type Draft = {
  mode: 'airport' | 'existing' | 'direct';
  via: string;
  exitName: string;
  frontName?: string;
  strategy: Extract<PolicyType, 'fallback' | 'url-test' | 'select'>;
  airports: string[];
  regions: string[];
  fixed?: string[];
  routes: Set<string>;
  groups: Set<string>;
  extra: LandingQuickNewRoute[];
};
function frontNodes(project: Project, draft: Draft) {
  const filter = buildFrontFilterForRegions(draft.airports, draft.regions);
  return project.subscriptions
    .filter((s) => draft.airports.includes(s.id))
    .flatMap((s) =>
      matchNodesByFilter(s.cache?.nodes ?? [], filter)
        .filter((n) => !isInfoNodeName(n.name))
        .map((n) => {
          const ref: NodeRef = { kind: 'sub', subscriptionId: s.id, nodeName: n.name };
          return { key: nodeRefKey(ref), name: n.name, protocol: n.type, source: s.name, ref };
        }),
    );
}

function viaMembers(project: Project, via: ExitRef | null) {
  const list = new Map<string, { name: string; source: string }>();
  const seen = new Set<string>();
  function visit(ref: ExitRef) {
    if (ref.kind !== 'policy') {
      list.set(serializeVia(ref), {
        name: displayLineName(project, ref) ?? '原线路不可用',
        source: ref.kind === 'chain' ? '中转线路' : '',
      });
      return;
    }
    if (seen.has(ref.policyId)) return;
    seen.add(ref.policyId);
    for (const m of project.policies.find((p) => p.id === ref.policyId)?.members ?? []) {
      if (m.kind !== 'filter') {
        visit(m);
        continue;
      }
      for (const s of project.subscriptions.filter((sub) => m.filter.subscriptionIds.includes(sub.id))) {
        for (const n of matchNodesByFilter(s.cache?.nodes ?? [], m.filter)) {
          if (!isInfoNodeName(n.name))
            list.set('node:sub:' + s.id + ':' + n.name, { name: n.name, source: s.name });
        }
      }
    }
  }
  if (via) visit(via);
  return [...list.values()];
}

function frontText(d: Draft) {
  if (d.mode === 'direct') return '直连';
  if (d.mode === 'existing') return '已有前置';
  if (d.fixed) return '固定 ' + d.fixed.length + ' 个节点';
  return (
    d.regions.map((code) => LANDING_FRONT_REGIONS.find((r) => r.code === code)?.label).join('、') ||
    '所有地区'
  );
}

function makeInput(project: Project, opt: LandingOption, d: Draft): ApplyLandingSetupInput {
  const input: ApplyLandingSetupInput = {
    landing: opt.ref,
    connectionMode: d.mode === 'direct' ? 'direct' : 'chain',
    exitName: d.exitName.trim() || suggestLandingExitName(opt.name),
    routeIds: [...d.routes],
    policyIds: [...d.groups],
    newRoutes: d.extra,
  };
  const warning = d.mode !== 'direct' && exitNameWarning(input.exitName ?? d.exitName);
  if (warning) throw new Error(warning);
  if (d.mode === 'direct') {
    if (!d.routes.size && !d.groups.size && !d.extra.length) throw new Error('请至少选择一条分流或组合线路');
  } else if (d.mode === 'existing') {
    const via = parseVia(d.via);
    if (!via || !resolveExitRefName(project, via)) throw new Error('请选择前置线路或节点');
    input.front = { mode: 'existing', via };
  } else {
    const name = d.frontName?.trim() || suggestFrontPolicyName(d.regions);
    const frontWarning = exitNameWarning(name);
    if (frontWarning) throw new Error(frontWarning);
    const pool = frontNodes(project, d);
    const selected = pool.filter((n) => !d.fixed || d.fixed.includes(n.key));
    if (!selected.length) throw new Error('所选地区没有可用中转节点');
    if (d.fixed && selected.length !== d.fixed.length) throw new Error('节点已变化，请重新选择');
    input.front = d.fixed
      ? { mode: 'new-nodes', name, policyType: d.strategy, nodes: selected.map((n) => n.ref) }
      : {
          mode: 'new-filter',
          name,
          policyType: d.strategy,
          subscriptionIds: d.airports,
          regionCodes: d.regions,
        };
  }
  return input;
}
export const LandingSetupModal: React.FC<LandingSetupModalProps> = ({
  open,
  project,
  initialLanding,
  isDraft = false,
  onClose,
  onApply,
  onRequestAddSubscription,
}) => {
  const airportSubs = useMemo(
    () => project.subscriptions.filter((s) => s.kind === 'airport'),
    [project.subscriptions],
  );
  const landingSubs = useMemo(
    () => project.subscriptions.filter((s) => s.kind === 'landing'),
    [project.subscriptions],
  );

  // Build candidate landing node list (landing subs first, then manual nodes, then airport fallback)
  const allLandingOptions = useMemo<LandingOption[]>(() => {
    const opts: LandingOption[] = [];
    const chainByLandingKey = new Map<string, string>();
    for (const c of project.chains) {
      chainByLandingKey.set(nodeRefKey(c.landing), c.name);
    }

    for (const sub of landingSubs) {
      for (const n of sub.cache?.nodes ?? []) {
        const ref: NodeRef = { kind: 'sub', subscriptionId: sub.id, nodeName: n.name };
        const key = nodeRefKey(ref);
        opts.push({
          key,
          ref,
          name: n.name,
          protocol: n.type,
          groupLabel: `落地订阅 · ${sub.name}`,
          isLandingSub: true,
          isInfo: isInfoNodeName(n.name),
          existingChainName: chainByLandingKey.get(key),
        });
      }
    }

    for (const mn of project.manualNodes) {
      const ref: NodeRef = { kind: 'manual', manualNodeId: mn.id };
      const key = nodeRefKey(ref);
      opts.push({
        key,
        ref,
        name: mn.name,
        protocol: mn.meta.type,
        groupLabel: '手动节点',
        isLandingSub: true,
        isInfo: false,
        existingChainName: chainByLandingKey.get(key),
      });
    }

    // If user has no landing subs/manual nodes at all, let them pick from regular subscriptions
    if (opts.length === 0) {
      for (const sub of airportSubs) {
        for (const n of sub.cache?.nodes ?? []) {
          const ref: NodeRef = { kind: 'sub', subscriptionId: sub.id, nodeName: n.name };
          const key = nodeRefKey(ref);
          opts.push({
            key,
            ref,
            name: n.name,
            protocol: n.type,
            groupLabel: `订阅 · ${sub.name}`,
            isLandingSub: false,
            isInfo: isInfoNodeName(n.name),
            existingChainName: chainByLandingKey.get(key),
          });
        }
      }
    }

    return opts;
  }, [project.chains, project.manualNodes, landingSubs, airportSubs]);

  const existingFrontPolicies = useMemo(
    () => project.policies.filter((p) => !p.autoForRouteId && p.role === 'front'),
    [project.policies],
  );
  const existingOtherPolicies = useMemo(
    () => project.policies.filter((p) => !p.autoForRouteId && p.role !== 'front'),
    [project.policies],
  );
  const options = allLandingOptions.filter((o) => !o.isInfo);
  const defaults = (opt?: LandingOption): Draft => {
    const region = opt && suggestedRelay(opt.name);
    const existing = existingFrontPolicies[0] ?? existingOtherPolicies[0];
    return {
      mode: /直连|直連/.test(opt?.name ?? '')
        ? 'direct'
        : airportSubs.length
          ? 'airport'
          : existing
            ? 'existing'
            : 'direct',
      via: existing ? serializeVia({ kind: 'policy', policyId: existing.id }) : '',
      exitName: opt ? suggestLandingExitName(opt.name) : '',
      strategy: 'fallback',
      airports: airportSubs.map((s) => s.id),
      regions: region ? [region] : [],
      routes: new Set(),
      groups: new Set(),
      extra: [],
    };
  };
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [selectedKey, setSelectedKey] = useState('');
  const [included, setIncluded] = useState<string[]>([]);
  const [tab, setTab] = useState<'nodes' | 'routes' | 'settings'>('nodes');
  const [routeSearch, setRouteSearch] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [multi, setMulti] = useState(false);
  const selectedOption = options.find((o) => o.key === selectedKey);
  const d = drafts[selectedKey] ?? defaults(selectedOption);
  const connectionMode = d.mode === 'direct' ? 'direct' : 'chain';
  const { routes: selectedRouteIds, groups: selectedPolicyIds, extra: newRoutes } = d;
  const totalBound = selectedRouteIds.size + selectedPolicyIds.size + newRoutes.length;
  const boundLabel = totalBound + ' 项';
  const availableRegions = getAvailableFrontRegions(project, d.airports);
  const regions = LANDING_FRONT_REGIONS.filter(
    (r) => d.regions.includes(r.code) || availableRegions.some((a) => a.code === r.code),
  );
  const pool = frontNodes(project, d);
  const shown = pool.filter((n) => n.name.toLowerCase().includes(search.trim().toLowerCase()));
  const checked = d.fixed ?? pool.map((n) => n.key);
  const front = d.mode === 'existing' ? parseVia(d.via) : null;

  useEffect(() => {
    if (!open) return;
    const initial = initialLanding && nodeRefKey(initialLanding);
    const first =
      options.find((o) => o.key === initial) ??
      pairs[0] ??
      options.find((o) => !o.existingChainName) ??
      options[0];
    setDrafts({});
    setSelectedKey(first?.key ?? '');
    setIncluded(first ? [first.key] : []);
    setTab('nodes');
    setSearch('');
    setRouteSearch('');
    setError('');
    setMulti(false);
  }, [open, project.id]);

  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open, onClose]);

  function focus(key: string) {
    setSelectedKey(key);
    setSearch('');
    setRouteSearch('');
    setError('');
    setTab('nodes');
    setMulti((drafts[key]?.regions.length ?? 0) > 1);
  }
  function include(key: string, value: boolean) {
    setIncluded((prev) => (value ? [...new Set([...prev, key])] : prev.filter((k) => k !== key)));
    if (value) focus(key);
    else if (selectedKey === key) focus(included.find((k) => k !== key) ?? key);
    setError('');
  }
  function edit(patch: Partial<Draft>) {
    setError('');
    setDrafts((prev) => ({ ...prev, [selectedKey]: { ...(prev[selectedKey] ?? d), ...patch } }));
    setIncluded((prev) => (prev.includes(selectedKey) ? prev : [...prev, selectedKey]));
  }
  const setter =
    <K extends keyof Draft>(key: K) =>
    (v: React.SetStateAction<Draft[K]>) => {
      edit({ [key]: typeof v === 'function' ? v(d[key]) : v });
    };
  const setSelectedRouteIds = setter('routes');
  const setSelectedPolicyIds = setter('groups');
  const setNewRoutes = setter('extra');
  const pairs = options.filter(
    (o) =>
      o.isLandingSub &&
      !o.existingChainName &&
      /中转|中轉|前置|relay/i.test(o.name) &&
      suggestedRelay(o.name),
  );
  function matchPairs() {
    const next = { ...drafts };
    for (const opt of pairs) {
      next[opt.key] = {
        ...(next[opt.key] ?? defaults(opt)),
        mode: 'airport',
        regions: [suggestedRelay(opt.name)!],
        fixed: undefined,
        frontName: undefined,
      };
    }
    setDrafts(next);
    setIncluded([...new Set([...included.filter((key) => drafts[key]), ...pairs.map((o) => o.key)])]);
    focus(pairs[0].key);
    setMulti(false);
  }
  function submit() {
    try {
      if (!included.length) return;
      const inputs = included.map((key) => {
        const opt = options.find((o) => o.key === key);
        if (!opt) throw new Error('落地节点已变化，请重新打开配置');
        try {
          return makeInput(project, opt, drafts[key] ?? defaults(opt));
        } catch (e) {
          focus(key);
          if ((drafts[key] ?? defaults(opt)).mode === 'direct') setTab('routes');
          throw new Error(opt.name + ' · ' + (e as Error).message);
        }
      });
      const message = onApply(inputs);
      if (message) setError(message);
      else onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  // Quick-add new route candidate from routeSearch
  const quickNewRouteCandidate = useMemo<LandingQuickNewRoute | null>(() => {
    const raw = routeSearch.trim();
    if (!raw) return null;

    const fromUrl = ruleSetFromUrl(raw);
    if (fromUrl) {
      return {
        name: fromUrl.entry.name,
        matches: [{ kind: 'ruleset', ruleSetId: fromUrl.entry.id }],
        ensureRuleSet: fromUrl.entry,
      };
    }

    const batch = parseRuleBatch(raw);
    if (batch.rules.length > 0) {
      const first = batch.rules[0];
      return {
        name: batch.rules.length === 1 ? first.value : `${first.value} 等 ${batch.rules.length} 条`,
        matches: batch.rules,
      };
    }

    const single = ruleFromValue(raw);
    if (single && (single.type !== 'DOMAIN-SUFFIX' || single.value.includes('.'))) {
      return { name: single.value, matches: [single] };
    }

    // Exact/strong catalog match when no existing route matches
    const q = raw.toLowerCase();
    const cat = GITHUB_RULESET_CATALOG.find((c) => c.name.toLowerCase() === q || c.id.toLowerCase() === q);
    if (cat) {
      const shortName = deriveRuleSetShortName(cat.name);
      return {
        name: shortName,
        matches: [{ kind: 'ruleset', ruleSetId: cat.id }],
        ensureRuleSet: {
          id: cat.id,
          name: shortName,
          category: cat.category,
          shadowrocketUrl: cat.url,
          ...(cat.mihomo ? { mihomo: { ...cat.mihomo } } : {}),
        },
      };
    }

    return null;
  }, [routeSearch]);

  // Groups the new exit can join instead of routes being pulled out of them (e.g. an 「AI」 select group)
  const groupRouteCounts = useMemo(() => {
    const out = new Map<string, number>();
    for (const r of project.routes) {
      if (r.exceptionOf || r.target.kind !== 'policy') continue;
      out.set(r.target.policyId, (out.get(r.target.policyId) ?? 0) + 1);
    }
    if (project.final.kind === 'policy') {
      out.set(project.final.policyId, (out.get(project.final.policyId) ?? 0) + 1);
    }
    return out;
  }, [project.routes, project.final]);
  const joinableGroups = useMemo(
    () =>
      project.policies.filter((pol) => pol.role !== 'front' && !pol.autoForRouteId && !pol.defaultProxy),
    [project.policies],
  );
  const joinableGroupIds = useMemo(() => new Set(joinableGroups.map((g) => g.id)), [joinableGroups]);
  const filteredGroups = useMemo(() => {
    const q = routeSearch.trim().toLowerCase();
    if (!q) return joinableGroups.filter((g) => groupRouteCounts.has(g.id));
    return joinableGroups.filter((g) => g.name.toLowerCase().includes(q));
  }, [joinableGroups, groupRouteCounts, routeSearch]);

  const filteredRoutes = useMemo(() => {
    const q = routeSearch.trim().toLowerCase();
    const base = project.routes.filter((r) => !r.exceptionOf);
    if (!q) return base;
    return base.filter((r) => {
      if (r.name.toLowerCase().includes(q)) return true;
      const exitLabel = (resolveExitRefName(project, r.target) ?? '').toLowerCase();
      if (exitLabel.includes(q)) return true;
      return formatRouteSummary(project, r).toLowerCase().includes(q);
    });
  }, [project, routeSearch]);

  const handleToggleRoute = (routeId: string) => {
    setSelectedRouteIds((prev) => {
      const next = new Set(prev);
      if (next.has(routeId)) next.delete(routeId);
      else next.add(routeId);
      return next;
    });
  };

  const handleTogglePolicy = (policyId: string) => {
    setSelectedPolicyIds((prev) => {
      const next = new Set(prev);
      if (next.has(policyId)) next.delete(policyId);
      else next.add(policyId);
      return next;
    });
  };

  // A route that goes to a group: keep the route on its group and put the new exit into the group instead
  const handleJoinGroupInstead = (routeId: string, policyId: string) => {
    setSelectedRouteIds((prev) => {
      const next = new Set(prev);
      next.delete(routeId);
      return next;
    });
    setSelectedPolicyIds((prev) => new Set(prev).add(policyId));
  };

  const handleQueueNewRoute = () => {
    if (!quickNewRouteCandidate) return;
    setNewRoutes((prev) => [...prev, quickNewRouteCandidate]);
    setRouteSearch('');
  };

  if (!open) return null;
  const direct = d.mode === 'direct';
  const viaLabel = direct
    ? '直连'
    : front
      ? displayLineName(project, front)
      : d.fixed?.length === 1
        ? pool.find((n) => n.key === d.fixed?.[0])?.name
        : (d.frontName?.trim() || suggestFrontPolicyName(d.regions)) + ' · ' + checked.length + ' 个节点';
  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/30 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div role="dialog" aria-label="配置 VPS 线路" aria-modal="true" className="landing-editor">
        <header>
          <h2>配置 VPS 线路</h2>
          <span className="text-[var(--text-muted)]">已选 {included.length} 个落地节点</span>
          <button className="ml-auto" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {!options.length ? (
          <div className="grid place-content-center justify-items-center gap-3">
            <Server size={24} />
            暂无可用落地节点
            {onRequestAddSubscription && (
              <button
                className="ld-link"
                onClick={() => {
                  onClose();
                  onRequestAddSubscription();
                }}
              >
                添加订阅
              </button>
            )}
          </div>
        ) : (
          <div className="ld-body">
            <aside>
              <div className="ld-title">
                <strong>VPS 落地节点</strong>
                {pairs.length > 1 && !!airportSubs.length && (
                  <button
                    className="ld-link"
                    title="按中转地区匹配机场节点"
                    onClick={matchPairs}
                  >
                    按地区配对
                  </button>
                )}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {options.map((opt) => {
                  const item = drafts[opt.key] ?? defaults(opt);
                  const via = parseVia(item.via);
                  const label =
                    item.mode === 'existing' && via ? displayLineName(project, via) : frontText(item);
                  return (
                    <div key={opt.key} className="ld-landing" data-active={opt.key === selectedKey}>
                      <input
                        type="checkbox"
                        checked={included.includes(opt.key)}
                        onChange={(e) => include(opt.key, e.target.checked)}
                        aria-label={'配置 ' + opt.name}
                      />
                      <button
                        className="min-w-0 flex-1 text-left"
                        title={opt.groupLabel + ' · ' + opt.protocol}
                        onClick={() => include(opt.key, true)}
                      >
                        <span className="block truncate font-medium">{opt.name}</span>
                        <span className="mt-1 block truncate text-xs text-[var(--text-muted)]">
                          {opt.existingChainName ? '已有线路 · ' : ''}
                          {included.includes(opt.key)
                            ? label
                            : landingSubs.length > 1
                              ? opt.groupLabel
                              : opt.protocol.toUpperCase()}
                        </span>
                      </button>
                      {opt.key === selectedKey && <ChevronRight size={15} />}
                    </div>
                  );
                })}
              </div>
            </aside>
            <main>
              <nav>
                <button aria-pressed={tab === 'nodes'} onClick={() => setTab('nodes')}>
                  连接方式
                </button>
                <button aria-pressed={tab === 'routes'} onClick={() => setTab('routes')}>
                  分流与线路{totalBound ? ' · ' + totalBound : ''}
                </button>
                {!direct && (
                  <button aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>
                    <SlidersHorizontal size={13} />
                    设置
                  </button>
                )}
              </nav>
              {tab === 'nodes' ? (
                <>
                  <div className="ld-segment">
                    {(['airport', 'existing', 'direct'] as const).map((mode, i) => (
                      <button key={mode} aria-pressed={mode === d.mode} onClick={() => edit({ mode })}>
                        {['通过机场中转', '使用已有节点或组', '直连 VPS'][i]}
                      </button>
                    ))}
                  </div>
                  {direct ? (
                    <div className="grid flex-1 place-content-center justify-items-center gap-3 text-[var(--text-muted)]">
                      <Server size={23} />
                      本机直接连接所选 VPS，不经过机场中转
                      <button className="ld-link" onClick={() => setTab('routes')}>
                        选择分流或线路 →
                      </button>
                    </div>
                  ) : d.mode === 'existing' ? (
                    <>
                      <select
                        aria-label="已有前置"
                        value={d.via}
                        onChange={(e) => edit({ via: e.target.value })}
                        className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      >
                        <option value="">选择中转节点或线路…</option>
                        {existingFrontPolicies.length > 0 && (
                          <optgroup label="前置线路（推荐）">
                            {existingFrontPolicies.map((pol) => (
                              <option
                                key={pol.id}
                                value={serializeVia({ kind: 'policy', policyId: pol.id })}
                              >
                                {pol.name}（{POLICY_TYPE_LABEL[pol.type]}）
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {existingOtherPolicies.length > 0 && (
                          <optgroup label="其他组合线路">
                            {existingOtherPolicies.map((pol) => (
                              <option
                                key={pol.id}
                                value={serializeVia({ kind: 'policy', policyId: pol.id })}
                              >
                                {pol.name}（{POLICY_TYPE_LABEL[pol.type]}）
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {airportSubs.some((s) => usableNodeCount(s.cache?.nodes) > 0) && (
                          <optgroup label="单个机场节点">
                            {airportSubs.flatMap((sub) =>
                              (sub.cache?.nodes ?? [])
                                .filter((n) => !isInfoNodeName(n.name))
                                .map((n) => (
                                  <option
                                    key={`${sub.id}:${n.name}`}
                                    value={serializeVia({
                                      kind: 'node',
                                      node: {
                                        kind: 'sub',
                                        subscriptionId: sub.id,
                                        nodeName: n.name,
                                      },
                                    })}
                                  >
                                    {sub.name} / {n.name}
                                  </option>
                                )),
                            )}
                          </optgroup>
                        )}
                      </select>
                      <div className="ld-list">
                        {viaMembers(project, front).map((m, i) => (
                          <div className="ld-node" key={i}>
                            <span className="truncate">{m.name}</span>
                            <small>{m.source}</small>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="ld-regions">
                        <button
                          aria-pressed={!d.regions.length}
                          onClick={() => edit({ regions: [], fixed: undefined })}
                        >
                          全部
                        </button>
                        {regions.map((r) => {
                          const active = d.regions.includes(r.code);
                          return (
                            <button
                              key={r.code}
                              aria-pressed={active}
                              onClick={() => {
                                const regions = multi
                                  ? active
                                    ? d.regions.filter((c) => c !== r.code)
                                    : [...d.regions, r.code]
                                  : [r.code];
                                if (!active || multi) edit({ regions, fixed: undefined });
                                setSearch('');
                              }}
                            >
                              {r.label}
                            </button>
                          );
                        })}
                        <button
                          className="ml-auto"
                          aria-pressed={multi}
                          onClick={() => {
                            if (multi && d.regions.length > 1)
                              edit({ regions: d.regions.slice(0, 1), fixed: undefined });
                            setMulti(!multi);
                          }}
                        >
                          {multi ? '✓ 多选' : '多选'}
                        </button>
                      </div>
                      <div className="ld-title gap-2">
                        <label className="ld-search">
                          <Search size={14} />
                          <input
                            value={search}
                            placeholder="搜索节点"
                            onChange={(e) => setSearch(e.target.value)}
                          />
                        </label>
                        <span className="text-xs text-[var(--text-muted)]">
                          {d.fixed ? '手动指定' : '随订阅更新'} · {checked.length} 个节点
                        </span>
                        {d.fixed ? (
                          <button className="ld-link" onClick={() => edit({ fixed: undefined })}>
                            跟随订阅
                          </button>
                        ) : (
                          <button className="ld-link" onClick={() => edit({ fixed: [] })}>
                            清空
                          </button>
                        )}
                      </div>
                      <div className="ld-list" key={selectedKey + d.regions.join()}>
                        {shown.map((n) => (
                          <div key={n.key} className="ld-node">
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                              <input
                                type="checkbox"
                                checked={checked.includes(n.key)}
                                onChange={(e) =>
                                  edit({
                                    fixed: e.target.checked
                                      ? [...checked, n.key]
                                      : checked.filter((k) => k !== n.key),
                                  })
                                }
                              />
                              <span className="truncate" title={n.name + ' · ' + n.source}>
                                {n.name}
                              </span>
                              <small>
                                {airportSubs.length > 1 ? n.source + ' · ' : ''}
                                {n.protocol.toUpperCase()}
                              </small>
                            </label>
                            <button
                              className="ld-link"
                              title={'只选 ' + n.name}
                              onClick={() => edit({ fixed: [n.key] })}
                            >
                              只选
                            </button>
                          </div>
                        ))}
                        {!shown.length && (
                          <div className="p-6 text-center text-[var(--text-muted)]">
                            {search
                              ? '没有符合搜索的节点'
                              : !airportSubs.length
                                ? '暂无机场订阅。请选择「使用已有节点或组」或「直连 VPS」。'
                                : '没有匹配的节点，请调整地区或刷新订阅'}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              ) : tab === 'settings' ? (
                <div className="ld-settings">
                  <label>
                    线路名称
                    <input value={d.exitName} onChange={(e) => edit({ exitName: e.target.value })} />
                  </label>
                  {d.mode === 'airport' && (
                    <>
                      <label>
                        前置组名称
                        <input
                          value={d.frontName ?? suggestFrontPolicyName(d.regions)}
                          onChange={(e) => edit({ frontName: e.target.value })}
                        />
                      </label>
                      <label>
                        节点选择方式
                        <select
                          value={d.strategy}
                          onChange={(e) => edit({ strategy: e.target.value as Draft['strategy'] })}
                        >
                          <option value="fallback">故障转移</option>
                          <option value="url-test">自动测速</option>
                          <option value="select">手动选择</option>
                        </select>
                      </label>
                      <strong>机场订阅</strong>
                      {airportSubs.map((s) => (
                        <label key={s.id}>
                          <input
                            type="checkbox"
                            checked={d.airports.includes(s.id)}
                            onChange={(e) =>
                              edit({
                                airports: e.target.checked
                                  ? [...d.airports, s.id]
                                  : d.airports.filter((id) => id !== s.id),
                                fixed: undefined,
                              })
                            }
                          />
                          {s.name}
                        </label>
                      ))}
                    </>
                  )}
                </div>
              ) : (
                <section className="flex min-h-0 flex-1 flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      使用此线路的分流和组合线路
                      <span className="font-normal text-[var(--text-muted)]">
                        {connectionMode === 'direct' ? '（至少选 1 条）' : '（可选，之后也能随时改）'}
                      </span>
                    </div>
                    {totalBound > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedRouteIds(new Set());
                          setSelectedPolicyIds(new Set());
                          setNewRoutes([]);
                        }}
                        className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        已选 {boundLabel} · 清空
                      </button>
                    )}
                  </div>

                  {/* Search existing routes OR type a new domain/rule/ruleset link */}
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={routeSearch}
                      onChange={(e) => setRouteSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (
                          e.key === 'Enter' &&
                          quickNewRouteCandidate &&
                          filteredRoutes.length === 0 &&
                          filteredGroups.length === 0
                        ) {
                          e.preventDefault();
                          handleQueueNewRoute();
                        }
                      }}
                      placeholder="搜索分流、线路，或输入新域名…"
                      className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>

                  {quickNewRouteCandidate && (
                    <button
                      type="button"
                      onClick={handleQueueNewRoute}
                      className="flex w-full items-center justify-between gap-2 rounded-md border border-dashed border-[var(--accent)] bg-[var(--accent-soft)] px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:opacity-90"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="truncate">
                          新建分流「<strong>{quickNewRouteCandidate.name}</strong>」并使用此线路
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] text-[var(--accent)]">点击加入</span>
                    </button>
                  )}

                  {newRoutes.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {newRoutes.map((nr, idx) => (
                        <span
                          key={`${nr.name}-${idx}`}
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
                        >
                          <Globe className="h-3 w-3 text-[var(--accent)]" />
                          <span>新建：{nr.name}</span>
                          <button
                            type="button"
                            onClick={() => setNewRoutes((prev) => prev.filter((_, i) => i !== idx))}
                            className="rounded-full p-0.5 text-[var(--text-muted)] hover:text-[var(--danger)]"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] divide-y divide-[var(--border-subtle)]">
                    {filteredGroups.map((g) => {
                      const checked = selectedPolicyIds.has(g.id);
                      const used = groupRouteCounts.get(g.id) ?? 0;
                      return (
                        <label
                          key={`policy-${g.id}`}
                          className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs transition-colors ${
                            checked ? 'bg-[var(--accent-soft)]/60' : 'hover:bg-[var(--bg-subtle)]/60'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => handleTogglePolicy(g.id)}
                              className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                            />
                            <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              加入组合线路「{g.name}」
                            </span>
                            <span className="truncate text-[11px] text-[var(--text-muted)]">
                              {used > 0 ? `${used} 条分流在用` : '暂无分流在用'}
                            </span>
                          </div>
                          <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {g.type === 'select' ? '设为默认选项' : '排在第一位'}
                          </span>
                        </label>
                      );
                    })}
                    {filteredRoutes.map((r) => {
                      const checked = selectedRouteIds.has(r.id);
                      const curExit = displayLineName(project, r.target) ?? '未知';
                      const viaGroupId =
                        r.target.kind === 'policy' && joinableGroupIds.has(r.target.policyId)
                          ? r.target.policyId
                          : null;
                      return (
                        <label
                          key={r.id}
                          className={`flex cursor-pointer flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-1.5 text-xs transition-colors ${
                            checked ? 'bg-[var(--accent-soft)]/60' : 'hover:bg-[var(--bg-subtle)]/60'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => handleToggleRoute(r.id)}
                              className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                            />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {r.name}
                            </span>
                            <span className="truncate text-[11px] text-[var(--text-muted)]">
                              {formatRouteSummary(project, r)}
                            </span>
                          </div>
                          <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            当前：{curExit}
                          </span>
                          {checked && viaGroupId && (
                            <div className="flex w-full items-center justify-between gap-2 pl-5 text-[11px] text-[var(--warning)]">
                              <span className="min-w-0 truncate">
                                此分流将改走新线路，跳过「{curExit}」
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault();
                                  handleJoinGroupInstead(r.id, viaGroupId);
                                }}
                                className="shrink-0 rounded px-1.5 py-0.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                              >
                                改为加入「{curExit}」
                              </button>
                            </div>
                          )}
                        </label>
                      );
                    })}
                    {(!routeSearch.trim() ||
                      'final 兜底 默认'.includes(routeSearch.trim().toLowerCase())) && (
                      <label
                        className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs transition-colors ${
                          selectedRouteIds.has('__FINAL__')
                            ? 'bg-[var(--accent-soft)]/60'
                            : 'hover:bg-[var(--bg-subtle)]/60'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={selectedRouteIds.has('__FINAL__')}
                            onChange={() => handleToggleRoute('__FINAL__')}
                            className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                          />
                          <span className="font-medium text-[var(--text-primary)]">
                            其他（FINAL）
                          </span>
                        </div>
                        <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          当前：{displayLineName(project, project.final) ?? '未知'}
                        </span>
                      </label>
                    )}
                    {filteredRoutes.length === 0 && filteredGroups.length === 0 && routeSearch.trim() && (
                      <div className="px-3 py-3 text-center text-[11px] text-[var(--text-muted)]">
                        没有匹配的已有分流
                        {quickNewRouteCandidate ? '，可点上方「新建分流」直接加入' : ''}
                      </div>
                    )}
                  </div>
                </section>
              )}
            </main>
          </div>
        )}
        <footer>
          {error ? (
            <div
              role="alert"
              className="flex min-w-0 flex-1 items-center gap-2 text-xs text-[var(--danger)]"
            >
              <AlertCircle size={15} className="shrink-0" />
              {displayNotice(error)}
            </div>
          ) : (
            selectedOption &&
            included.includes(selectedKey) && (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate text-[var(--accent)]">{viaLabel || '请选择中转节点'}</span>
                <ArrowRight size={14} className="shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{selectedOption.name}</span>
              </div>
            )
          )}
          <button className="ml-auto" onClick={onClose}>
            取消
          </button>
          <button className="ld-primary" disabled={!included.length} onClick={submit}>
            <Check size={15} />
            {isDraft ? '添加到草稿' : '应用到主图层'}
          </button>
        </footer>
      </div>
    </div>
  );
};
