import { exitNameWarning } from '@shared/model/exitNames';
import { displayLineName, builtinLineLabels } from './displayLabels';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  FileCode2,
  GitBranch,
  Globe,
  Layers,
  ListFilter,
  Plus,
  Search,
  Server,
  Shield,
  Split,
  X,
} from 'lucide-react';
import { parseRuleSet, sameExitRef } from '@shared/analysis/index';
import { catalogToRuleSetEntry } from '@shared/compile/rulesets';
import { GITHUB_RULESET_CATALOG } from '@shared/github-catalog';
import { deriveRuleSetShortName } from '@shared/model/defaults';
import { parseRuleBatch, ruleFromValue, ruleSetFromUrl } from '@shared/model/ruleInput';
import type { SplitRouteInput } from '@shared/model/routeSplit';
import type {
  CompileTarget,
  ExitRef,
  PolicyType,
  Project,
  Route,
  RouteMatch,
  RuleSetEntry,
  RuleType,
} from '@shared/model/types';
import { isInfoNodeName } from '@shared/shadowrocket-spec';
import type { CatalogRuleSet } from '@shared/types';
import type { RuleSetCacheMap } from '@/lib/projectStore';

export interface SplitRouteModalProps {
  open: boolean;
  project: Project;
  previewTarget: CompileTarget;
  ruleSetCache: RuleSetCacheMap;
  /** Optional route being split (e.g. 'AI 服务'). If omitted, user can pick which route (or create a standalone subset above a policy's routes). */
  initialParentRouteId?: string | null;
  /** Optional exit being split (filters/preselects parent route). */
  initialExitRef?: ExitRef | null;
  onClose: () => void;
  onApplySplit: (input: SplitRouteInput) => void;
  onOpenLandingSetup?: () => void;
}

interface QuickServicePreset {
  id: string;
  label: string;
  catalogId: string;
  fallbackDomains: string[];
}

const QUICK_SERVICE_PRESETS: readonly QuickServicePreset[] = [
  {
    id: 'gemini',
    label: 'Gemini',
    catalogId: 'bm7-gemini',
    fallbackDomains: [
      'gemini.google.com',
      'aistudio.google.com',
      'generativelanguage.googleapis.com',
      'makersuite.google.com',
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    catalogId: 'bm7-openai',
    fallbackDomains: ['openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com'],
  },
  {
    id: 'claude',
    label: 'Claude',
    catalogId: 'bm7-claude',
    fallbackDomains: ['claude.ai', 'anthropic.com', 'claude.com'],
  },
  {
    id: 'youtube',
    label: 'YouTube',
    catalogId: 'bm7-youtube',
    fallbackDomains: ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com'],
  },
  {
    id: 'netflix',
    label: 'Netflix',
    catalogId: 'bm7-netflix',
    fallbackDomains: ['netflix.com', 'nflxvideo.net', 'nflxso.net', 'nflximg.net'],
  },
  {
    id: 'github',
    label: 'GitHub',
    catalogId: 'bm7-github',
    fallbackDomains: ['github.com', 'githubusercontent.com', 'githubassets.com'],
  },
  {
    id: 'telegram',
    label: 'Telegram',
    catalogId: 'bm7-telegram',
    fallbackDomains: ['telegram.org', 't.me', 'tdesktop.com'],
  },
  {
    id: 'tiktok',
    label: 'TikTok',
    catalogId: 'bm7-tiktok',
    fallbackDomains: ['tiktok.com', 'tiktokv.com', 'tiktokcdn.com'],
  },
];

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

type Tab1Selection =
  | { kind: 'catalog'; catalog: CatalogRuleSet; suggestedName: string }
  | { kind: 'url'; entry: RuleSetEntry; suggestedName: string }
  | { kind: 'manual'; moveMatchIndex?: number; matches: RouteMatch[]; label: string; suggestedName: string };

interface ParsedParentEntry {
  key: string;
  sourceLabel: string;
  type: RuleType;
  value: string;
  noResolve?: boolean;
  raw: string;
}

interface ExitChoice {
  key: string;
  section: 'chain' | 'policy' | 'node' | 'builtin';
  sectionLabel: string;
  label: string;
  sublabel?: string;
  ref: ExitRef;
}

function serializeExitRef(ref: ExitRef): string {
  if (ref.kind === 'builtin') return `builtin:${ref.name}`;
  if (ref.kind === 'policy') return `policy:${ref.policyId}`;
  if (ref.kind === 'chain') return `chain:${ref.chainId}`;
  return ref.node.kind === 'sub'
    ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
    : `node:manual:${ref.node.manualNodeId}`;
}

function buildExitChoices(project: Project): ExitChoice[] {
  const out: ExitChoice[] = [];

  // 1. Chains (highlighted first)
  for (const c of project.chains) {
    const landingLabel =
      c.landing.kind === 'sub'
        ? c.landing.nodeName
        : project.manualNodes.find((m) => m.id === (c.landing as { manualNodeId: string }).manualNodeId)
            ?.name ?? '手动节点';
    const viaLabel = displayLineName(project, c.via) ?? builtinLineLabels.DIRECT;
    out.push({
      key: `chain:${c.id}`,
      section: 'chain',
      sectionLabel: '中转线路',
      label: c.name,
      sublabel: `${viaLabel} → ${landingLabel}`,
      ref: { kind: 'chain', chainId: c.id },
    });
  }

  // 2. Policies (non-auto)
  for (const p of project.policies) {
    if (p.autoForRouteId) continue;
    out.push({
      key: `policy:${p.id}`,
      section: 'policy',
      sectionLabel: '组合线路',
      label: p.name,
      sublabel: `${POLICY_TYPE_LABEL[p.type]}（${p.type}）`,
      ref: { kind: 'policy', policyId: p.id },
    });
  }

  // 3. Individual nodes (filtering out info pseudo-nodes via isInfoNodeName)
  for (const sub of project.subscriptions) {
    for (const node of sub.cache?.nodes ?? []) {
      if (isInfoNodeName(node.name)) continue;
      out.push({
        key: `node:sub:${sub.id}:${node.name}`,
        section: 'node',
        sectionLabel: '单个节点',
        label: node.name,
        sublabel: `${sub.kind === 'landing' ? '落地' : '机场'} · ${sub.name} · ${node.type}`,
        ref: {
          kind: 'node',
          node: { kind: 'sub', subscriptionId: sub.id, nodeName: node.name },
        },
      });
    }
  }
  for (const mn of project.manualNodes) {
    out.push({
      key: `node:manual:${mn.id}`,
      section: 'node',
      sectionLabel: '单个节点',
      label: mn.name,
      sublabel: `手动节点 · ${mn.meta.type}`,
      ref: { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } },
    });
  }

  // 4. Builtin exits
  out.push(
    {
      key: 'builtin:PROXY',
      section: 'builtin',
      sectionLabel: '内置线路',
      label: builtinLineLabels.PROXY,
      sublabel: '跟随客户端选择',
      ref: { kind: 'builtin', name: 'PROXY' },
    },
    {
      key: 'builtin:DIRECT',
      section: 'builtin',
      sectionLabel: '内置线路',
      label: builtinLineLabels.DIRECT,
      sublabel: '不经过代理直接连接',
      ref: { kind: 'builtin', name: 'DIRECT' },
    },
    {
      key: 'builtin:REJECT',
      section: 'builtin',
      sectionLabel: '内置线路',
      label: builtinLineLabels.REJECT,
      sublabel: '拦截连接',
      ref: { kind: 'builtin', name: 'REJECT' },
    },
  );

  return out;
}

function resolveDisplayUrl(rs: RuleSetEntry, target: CompileTarget): string {
  if (target === 'mihomo') {
    return rs.mihomo?.url ?? rs.shadowrocketUrl ?? '';
  }
  return rs.shadowrocketUrl ?? rs.mihomo?.url ?? '';
}

function lookupCacheEntry(rs: RuleSetEntry, target: CompileTarget, cache: RuleSetCacheMap) {
  const keys = [
    rs.id,
    resolveDisplayUrl(rs, target),
    rs.shadowrocketUrl,
    rs.mihomo?.url,
    rs.pin?.originalShadowrocketUrl,
    rs.pin?.originalMihomoUrl,
  ];
  for (const k of keys) {
    if (!k) continue;
    if (cache[k]) return cache[k];
  }
  return undefined;
}

function formatRouteBrief(project: Project, route: Route): string {
  if (route.matches.length === 0) return '无匹配项';
  const first = route.matches[0];
  let head = '';
  if (first.kind === 'ruleset') {
    const rs = project.settings.ruleSets.find((r) => r.id === first.ruleSetId);
    head = rs?.name ?? first.ruleSetId;
  } else if (first.kind === 'preset') {
    head = first.preset === 'lan' ? '局域网直连' : '国内流量';
  } else if (first.kind === 'rule') {
    head = first.value;
  } else {
    head = first.line;
  }
  return route.matches.length > 1 ? `${head} 等 ${route.matches.length} 项` : head;
}

const MAX_VISIBLE_PARSED_ROWS = 200;

export const SplitRouteModal: React.FC<SplitRouteModalProps> = ({
  open,
  project,
  previewTarget,
  ruleSetCache,
  initialParentRouteId,
  initialExitRef,
  onClose,
  onApplySplit,
  onOpenLandingSetup,
}) => {
  const [parentRouteId, setParentRouteId] = useState<string>('');
  const [parentTargetKey, setParentTargetKey] = useState<string>('');
  const [parentTargetChanged, setParentTargetChanged] = useState(false);

  const [activeTab, setActiveTab] = useState<'ruleset' | 'entries'>('ruleset');
  const [tab1Query, setTab1Query] = useState('');
  const [tab1Selection, setTab1Selection] = useState<Tab1Selection | null>(null);

  const [entrySearch, setEntrySearch] = useState('');
  const [selectedEntryKeys, setSelectedEntryKeys] = useState<Set<string>>(new Set());

  const [subsetName, setSubsetName] = useState('');
  const [subsetNameTouched, setSubsetNameTouched] = useState(false);

  const [exitMode, setExitMode] = useState<'dedicated-policy' | 'direct'>('dedicated-policy');
  const [dedicatedPolicyName, setDedicatedPolicyName] = useState('');
  const [dedicatedPolicyNameTouched, setDedicatedPolicyNameTouched] = useState(false);
  const [dedicatedPolicyType, setDedicatedPolicyType] = useState<PolicyType>('select');

  const [subsetExitKey, setSubsetExitKey] = useState('builtin:PROXY');
  const [exitSearch, setExitSearch] = useState('');

  const exitChoices = useMemo(() => buildExitChoices(project), [project]);

  const candidateParentRoutes = useMemo(() => {
    const base = project.routes.filter((r) => !r.exceptionOf);
    const extraExceptionIds = new Set<string>();
    for (const id of [initialParentRouteId, parentRouteId]) {
      if (!id) continue;
      const r = project.routes.find((x) => x.id === id);
      if (r?.exceptionOf) extraExceptionIds.add(r.id);
    }
    if (initialExitRef) {
      for (const r of project.routes) {
        if (r.exceptionOf && sameExitRef(r.target, initialExitRef)) {
          extraExceptionIds.add(r.id);
        }
      }
    }
    const extraExceptions = project.routes.filter((r) => extraExceptionIds.has(r.id));
    const combined = [...extraExceptions, ...base];
    if (!initialExitRef) return combined;
    const matching = combined.filter((r) => sameExitRef(r.target, initialExitRef));
    const rest = combined.filter((r) => !sameExitRef(r.target, initialExitRef));
    return [...matching, ...rest];
  }, [project.routes, initialParentRouteId, parentRouteId, initialExitRef]);

  const selectedParentRoute = useMemo(
    () => project.routes.find((r) => r.id === parentRouteId) ?? null,
    [project.routes, parentRouteId],
  );

  // Reset form state when modal opens
  useEffect(() => {
    if (!open) return;

    let defaultParent: Route | null = null;
    if (initialParentRouteId) {
      defaultParent = project.routes.find((r) => r.id === initialParentRouteId) ?? null;
    }
    if (!defaultParent && initialExitRef) {
      defaultParent =
        project.routes.find((r) => !r.exceptionOf && sameExitRef(r.target, initialExitRef)) ??
        project.routes.find((r) => sameExitRef(r.target, initialExitRef)) ??
        null;
    }
    if (!defaultParent) {
      defaultParent = candidateParentRoutes[0] ?? null;
    }

    setParentRouteId(defaultParent?.id ?? '');
    setParentTargetKey(defaultParent ? serializeExitRef(defaultParent.target) : '');
    setParentTargetChanged(false);

    setActiveTab('ruleset');
    setTab1Query('');
    setTab1Selection(null);
    setEntrySearch('');
    setSelectedEntryKeys(new Set());

    setSubsetName('');
    setSubsetNameTouched(false);

    setExitMode('dedicated-policy');
    setDedicatedPolicyName('');
    setDedicatedPolicyNameTouched(false);
    setDedicatedPolicyType('select');

    // Default target for split subset: pick a different chain/policy than parent if available
    const parentExitSerialized = defaultParent ? serializeExitRef(defaultParent.target) : '';
    const preferredChain =
      exitChoices.find((c) => c.section === 'chain' && c.key !== parentExitSerialized) ??
      exitChoices.find((c) => c.section === 'chain');
    const preferredOther =
      preferredChain ??
      exitChoices.find((c) => c.section === 'policy' && c.key !== parentExitSerialized) ??
      exitChoices.find((c) => c.section === 'node') ??
      exitChoices.find((c) => c.key === 'builtin:PROXY') ??
      exitChoices[0];

    setSubsetExitKey(preferredOther?.key ?? 'builtin:PROXY');
    setExitSearch('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialParentRouteId, initialExitRef]);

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

  // Sync parentTargetKey when user picks a different parent route
  const handleSelectParentRoute = (nextId: string) => {
    setParentRouteId(nextId);
    if (tab1Selection?.kind === 'manual' && tab1Selection.moveMatchIndex !== undefined) setTab1Selection(null);
    const r = project.routes.find((x) => x.id === nextId) ?? null;
    setParentTargetKey(r ? serializeExitRef(r.target) : '');
    setParentTargetChanged(false);
    setSelectedEntryKeys(new Set());
  };

  // Tab 1: detect pasted URL or comma-separated domains/rules from tab1Query
  const detectedTab1Input = useMemo<Tab1Selection | null>(() => {
    const raw = tab1Query.trim();
    if (!raw) return null;

    const fromUrl = ruleSetFromUrl(raw);
    if (fromUrl) {
      if (fromUrl.catalog) {
        return {
          kind: 'catalog',
          catalog: fromUrl.catalog,
          suggestedName: deriveRuleSetShortName(fromUrl.catalog.name),
        };
      }
      return {
        kind: 'url',
        entry: fromUrl.entry,
        suggestedName: fromUrl.entry.name,
      };
    }

    const batch = parseRuleBatch(raw);
    if (batch.rules.length >= 2 && (batch.unknown.length === 0 || /[,，、;；\n]/.test(raw))) {
      const first = batch.rules[0];
      return {
        kind: 'manual',
        matches: batch.rules,
        label: `${batch.rules.length} 条规则（${batch.rules
          .slice(0, 2)
          .map((r) => r.value)
          .join(', ')}${batch.rules.length > 2 ? '…' : ''}）`,
        suggestedName:
          batch.rules.length === 1 ? first.value : `${first.value} 等 ${batch.rules.length} 条`,
      };
    }

    if (batch.rules.length === 1 && batch.unknown.length === 0) {
      const only = batch.rules[0];
      return {
        kind: 'manual',
        matches: [only],
        label: `${only.type}, ${only.value}`,
        suggestedName: only.value,
      };
    }

    const single = ruleFromValue(raw);
    if (single && (single.type !== 'DOMAIN-SUFFIX' || single.value.includes('.'))) {
      return {
        kind: 'manual',
        matches: [single],
        label: `${single.type}, ${single.value}`,
        suggestedName: single.value,
      };
    }

    return null;
  }, [tab1Query]);

  // Filtered GitHub catalog list for Tab 1
  const filteredCatalog = useMemo(() => {
    const q = tab1Query.trim().toLowerCase();
    if (!q) return GITHUB_RULESET_CATALOG;
    return GITHUB_RULESET_CATALOG.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q),
    );
  }, [tab1Query]);

  // Tab 2: parse parent route's ruleset(s) via parseRuleSet + inline rules
  const parentEntriesInfo = useMemo(() => {
    const entries: ParsedParentEntry[] = [];
    const seen = new Set<string>();
    let missingCacheCount = 0;
    let totalRuleSets = 0;

    if (!selectedParentRoute) {
      return { entries, missingCacheCount, totalRuleSets };
    }

    for (const m of selectedParentRoute.matches) {
      if (m.kind === 'rule') {
        const key = `${m.type}:${m.value.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({
          key,
          sourceLabel: '行内规则',
          type: m.type,
          value: m.value,
          ...(m.noResolve ? { noResolve: true } : {}),
          raw: `${m.type},${m.value}${m.noResolve ? ',no-resolve' : ''}`,
        });
      } else if (m.kind === 'ruleset') {
        totalRuleSets += 1;
        const rs = project.settings.ruleSets.find((r) => r.id === m.ruleSetId);
        if (!rs) continue;
        const cached = lookupCacheEntry(rs, previewTarget, ruleSetCache);
        if (!cached?.text) {
          missingCacheCount += 1;
          continue;
        }
        const url = resolveDisplayUrl(rs, previewTarget);
        const parsed = parseRuleSet(cached.text, {
          target: previewTarget,
          url,
          ...(previewTarget === 'mihomo' && rs.mihomo
            ? { format: rs.mihomo.format, behavior: rs.mihomo.behavior }
            : {}),
        });
        for (const line of parsed.entries) {
          const typeUpper = line.type.toUpperCase();
          if (!VALID_RULE_TYPES.has(typeUpper) || !line.value) continue;
          const key = `${typeUpper}:${line.value.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const noResolve = line.options.some((o) => o.toLowerCase() === 'no-resolve');
          entries.push({
            key,
            sourceLabel: rs.name,
            type: typeUpper as RuleType,
            value: line.value,
            ...(noResolve ? { noResolve: true } : {}),
            raw: line.raw,
          });
        }
      }
    }

    return { entries, missingCacheCount, totalRuleSets };
  }, [selectedParentRoute, project.settings.ruleSets, previewTarget, ruleSetCache]);

  const filteredParentEntries = useMemo(() => {
    const q = entrySearch.trim().toLowerCase();
    if (!q) return parentEntriesInfo.entries;
    return parentEntriesInfo.entries.filter(
      (e) =>
        e.value.toLowerCase().includes(q) ||
        e.raw.toLowerCase().includes(q) ||
        e.type.toLowerCase().includes(q) ||
        e.sourceLabel.toLowerCase().includes(q),
    );
  }, [parentEntriesInfo.entries, entrySearch]);

  const allFilteredSelected =
    filteredParentEntries.length > 0 &&
    filteredParentEntries.every((e) => selectedEntryKeys.has(e.key));

  const someFilteredSelected =
    filteredParentEntries.some((e) => selectedEntryKeys.has(e.key)) && !allFilteredSelected;

  const handleToggleAllFilteredEntries = () => {
    setSelectedEntryKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const e of filteredParentEntries) next.delete(e.key);
      } else {
        for (const e of filteredParentEntries) next.add(e.key);
      }
      return next;
    });
    if (!subsetNameTouched && entrySearch.trim()) {
      const q = entrySearch.trim();
      const titled = /^[a-z]+$/i.test(q) ? q.charAt(0).toUpperCase() + q.slice(1) : q;
      setSubsetName(titled);
      if (!dedicatedPolicyNameTouched) setDedicatedPolicyName(titled);
    }
  };

  const handleToggleSingleEntry = (entry: ParsedParentEntry) => {
    setSelectedEntryKeys((prev) => {
      const next = new Set(prev);
      if (next.has(entry.key)) next.delete(entry.key);
      else next.add(entry.key);
      return next;
    });
    if (!subsetNameTouched && !subsetName.trim()) {
      const fallback = entrySearch.trim() || entry.value;
      const titled = /^[a-z]+$/i.test(fallback)
        ? fallback.charAt(0).toUpperCase() + fallback.slice(1)
        : fallback;
      setSubsetName(titled);
      if (!dedicatedPolicyNameTouched) setDedicatedPolicyName(titled);
    }
  };

  const applyTab1Selection = (sel: Tab1Selection) => {
    setTab1Selection(sel);
    if (!subsetNameTouched) {
      setSubsetName(sel.suggestedName);
    }
    if (!dedicatedPolicyNameTouched) {
      setDedicatedPolicyName(sel.suggestedName);
    }
  };

  const handlePickPreset = (preset: QuickServicePreset) => {
    const catalog = GITHUB_RULESET_CATALOG.find((c) => c.id === preset.catalogId);
    if (catalog) {
      applyTab1Selection({
        kind: 'catalog',
        catalog,
        suggestedName: preset.label,
      });
      return;
    }
    // Fallback to accurate domain rules if preset isn't in catalog
    const matches: RouteMatch[] = preset.fallbackDomains.map((d) => ({
      kind: 'rule',
      type: 'DOMAIN-SUFFIX',
      value: d,
    }));
    applyTab1Selection({
      kind: 'manual',
      matches,
      label: `${preset.label} 常用域名（${matches.length} 条）`,
      suggestedName: preset.label,
    });
  };

  // Effective Tab 1 selection (if user typed valid URL/domains without explicitly clicking "use")
  const effectiveTab1Selection = tab1Selection ?? detectedTab1Input;

  // Compute resolved subset matches & optional RuleSetEntry
  const resolvedSubsetPayload = useMemo<{
    matches: RouteMatch[];
    ruleSetEntry?: RuleSetEntry;
    summaryLabel: string;
  }>(() => {
    if (activeTab === 'ruleset') {
      if (!effectiveTab1Selection) {
        return { matches: [], summaryLabel: '未选择规则集或域名' };
      }
      if (effectiveTab1Selection.kind === 'catalog') {
        const entry = catalogToRuleSetEntry(
          effectiveTab1Selection.catalog,
          project.settings.ruleSets.map((r) => r.name),
        );
        return {
          matches: [{ kind: 'ruleset', ruleSetId: entry.id }],
          ruleSetEntry: entry,
          summaryLabel: `规则集「${effectiveTab1Selection.suggestedName}」`,
        };
      }
      if (effectiveTab1Selection.kind === 'url') {
        return {
          matches: [{ kind: 'ruleset', ruleSetId: effectiveTab1Selection.entry.id }],
          ruleSetEntry: effectiveTab1Selection.entry,
          summaryLabel: `自定义规则集「${effectiveTab1Selection.entry.name}」`,
        };
      }
      return {
        matches: effectiveTab1Selection.matches,
        summaryLabel: effectiveTab1Selection.label,
      };
    }

    // Tab 2: picked entries from parent ruleset
    const picked = parentEntriesInfo.entries.filter((e) => selectedEntryKeys.has(e.key));
    return {
      matches: picked.map((e) => ({
        kind: 'rule',
        type: e.type,
        value: e.value,
        ...(e.noResolve ? { noResolve: true } : {}),
      })),
      summaryLabel:
        picked.length > 0 ? `已选原分流中的 ${picked.length} 条规则` : '未勾选任何条目',
    };
  }, [
    activeTab,
    effectiveTab1Selection,
    project.settings.ruleSets,
    parentEntriesInfo.entries,
    selectedEntryKeys,
  ]);

  // Filtered exit choices
  const groupedExitChoices = useMemo(() => {
    const q = exitSearch.trim().toLowerCase();
    const filtered = q
      ? exitChoices.filter(
          (c) =>
            c.label.toLowerCase().includes(q) ||
            (c.sublabel?.toLowerCase().includes(q) ?? false) ||
            c.sectionLabel.toLowerCase().includes(q),
        )
      : exitChoices;

    const order: ExitChoice['section'][] = ['chain', 'policy', 'node', 'builtin'];
    return order
      .map((sec) => ({
        section: sec,
        label: filtered.find((f) => f.section === sec)?.sectionLabel ?? '',
        items: filtered.filter((f) => f.section === sec),
      }))
      .filter((g) => g.items.length > 0);
  }, [exitChoices, exitSearch]);

  const chosenSubsetExit = useMemo(
    () => exitChoices.find((c) => c.key === subsetExitKey) ?? null,
    [exitChoices, subsetExitKey],
  );

  const chosenParentExit = useMemo(
    () => exitChoices.find((c) => c.key === parentTargetKey) ?? null,
    [exitChoices, parentTargetKey],
  );

  const derivedSubsetName =
    subsetName.trim() ||
    (activeTab === 'ruleset' ? effectiveTab1Selection?.suggestedName : '') ||
    (entrySearch.trim() ? entrySearch.trim() : '') ||
    '新分流';

  const derivedDedicatedPolicyName = dedicatedPolicyName.trim() || derivedSubsetName;

  const validationError = useMemo(() => {
    if (resolvedSubsetPayload.matches.length === 0) {
      return activeTab === 'ruleset'
        ? '请选择服务、规则集或输入域名。'
        : '请至少选择一条规则。';
    }
    if (!chosenSubsetExit) {
      return '请为所选规则选择线路';
    }
    if (exitMode === 'dedicated-policy') return exitNameWarning(derivedDedicatedPolicyName) ?? null;
    return null;
  }, [resolvedSubsetPayload.matches.length, activeTab, chosenSubsetExit, exitMode, derivedDedicatedPolicyName]);

  const handleSubmit = () => {
    if (validationError || !chosenSubsetExit) return;

    const input: SplitRouteInput = {
      ...(selectedParentRoute ? { parentRouteId: selectedParentRoute.id } : {}),
      subsetName: derivedSubsetName,
      subsetMatches: resolvedSubsetPayload.matches,
      ...(activeTab === 'ruleset' && effectiveTab1Selection?.kind === 'manual'
        ? { moveMatchIndex: effectiveTab1Selection.moveMatchIndex } : {}),
      ...(resolvedSubsetPayload.ruleSetEntry
        ? { ruleSetEntry: resolvedSubsetPayload.ruleSetEntry }
        : {}),
      subsetTarget: chosenSubsetExit.ref,
      exitMode,
      ...(exitMode === 'dedicated-policy'
        ? {
            dedicatedPolicyName: derivedDedicatedPolicyName,
            dedicatedPolicyType,
          }
        : {}),
      ...(selectedParentRoute &&
      parentTargetChanged &&
      chosenParentExit &&
      !sameExitRef(selectedParentRoute.target, chosenParentExit.ref)
        ? { parentTarget: chosenParentExit.ref }
        : {}),
    };

    onApplySplit(input);
    onClose();
  };

  if (!open) return null;

  const visibleParentEntries = filteredParentEntries.slice(0, MAX_VISIBLE_PARSED_ROWS);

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
        aria-label="为部分规则另选线路"
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
              <Split className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                为部分规则另选线路
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                例如，只有 Gemini 使用日本线路。
              </p>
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
          {/* Top 2-Branch Visual Diagram Preview */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-[var(--text-muted)]">
                拆分后的走向
              </span>
              <div className="flex items-center gap-1.5 text-[11px]">
                <span className="text-[var(--text-muted)]">原分流</span>
                <select
                  value={parentRouteId}
                  onChange={(e) => handleSelectParentRoute(e.target.value)}
                  className="max-w-[240px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  {candidateParentRoutes.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                      {r.exceptionOf ? '（例外）' : ''}（当前：
                      {displayLineName(project, r.target) ?? '未知'}）
                    </option>
                  ))}
                  <option value="">新建置顶分流，不关联原分流</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {/* Branch B (Highlighted top-priority split subset) */}
              <div className="rounded-lg border-2 border-[var(--accent)] bg-[var(--accent-soft)] p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--text-primary)]">
                    <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-medium text-white">
                      先匹配
                    </span>
                    <span className="truncate">{derivedSubsetName}</span>
                  </span>
                  <span className="shrink-0 text-[10px] text-[var(--accent)]">
                    {selectedParentRoute ? `优先于「${selectedParentRoute.name}」` : '置顶规则'}
                  </span>
                </div>
                <div className="mt-1 truncate text-[11px] text-[var(--text-muted)]">
                  {resolvedSubsetPayload.summaryLabel}
                </div>
                <div className="mt-2 flex items-center gap-1.5 rounded-md bg-[var(--bg-surface)] px-2 py-1 text-[11px]">
                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                  <span className="truncate font-medium text-[var(--accent)]">
                    {exitMode === 'dedicated-policy'
                      ? `独立线路「${derivedDedicatedPolicyName}」→ ${chosenSubsetExit?.label ?? '未选'}`
                      : chosenSubsetExit?.label ?? '未选新线路'}
                  </span>
                </div>
              </div>

              {/* Branch A (Remaining parent route) */}
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                    {selectedParentRoute
                      ? selectedParentRoute.name
                      : '其余已有规则（保持不变）'}
                  </span>
                  <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                    其余流量
                  </span>
                </div>
                <div className="mt-1 truncate text-[11px] text-[var(--text-muted)]">
                  {selectedParentRoute
                    ? formatRouteBrief(project, selectedParentRoute)
                    : '规则顺序和线路不变'}
                </div>
                {selectedParentRoute ? (
                  <div className="mt-2 flex items-center gap-1.5">
                    <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                    <select
                      aria-label="其余流量的线路"
                      value={parentTargetKey}
                      onChange={(e) => {
                        const nextKey = e.target.value;
                        setParentTargetKey(nextKey);
                        setParentTargetChanged(
                          nextKey !== serializeExitRef(selectedParentRoute.target),
                        );
                      }}
                      className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    >
                      {(() => {
                        const currentKey = serializeExitRef(selectedParentRoute.target);
                        if (exitChoices.some((c) => c.key === currentKey)) return null;
                        return (
                          <option value={currentKey}>
                            当前线路 · {displayLineName(project, selectedParentRoute.target) ?? '自定义线路'}
                          </option>
                        );
                      })()}
                      {exitChoices.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.sectionLabel} · {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="mt-2 flex items-center gap-1.5 rounded-md bg-[var(--bg-app)] px-2 py-1 text-[11px] text-[var(--text-muted)]">
                    <ArrowRight className="h-3 w-3 shrink-0" />
                    <span>保留各自线路</span>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Step 1: Define Split Subset (2 Tabs) */}
          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setActiveTab('ruleset')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition-colors ${
                    activeTab === 'ruleset'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5" />
                  按服务或域名添加
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('entries')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition-colors ${
                    activeTab === 'entries'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <ListFilter className="h-3.5 w-3.5" />
                  从原分流中选择
                  {parentEntriesInfo.entries.length > 0 && (
                    <span className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[10px] text-[var(--text-muted)]">
                      {parentEntriesInfo.entries.length}
                    </span>
                  )}
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <label className="text-[11px] text-[var(--text-muted)]">新分流名称</label>
                <input
                  type="text"
                  value={subsetName}
                  onChange={(e) => {
                    const v = e.target.value;
                    setSubsetName(v);
                    setSubsetNameTouched(true);
                    if (!dedicatedPolicyNameTouched) setDedicatedPolicyName(v);
                  }}
                  placeholder={derivedSubsetName}
                  className="w-36 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            </div>

            {activeTab === 'ruleset' ? (
              <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
                {selectedParentRoute && selectedParentRoute.matches.filter(m => m.kind === 'ruleset').length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-0.5 text-[11px] text-[var(--text-muted)]">从原分流拆出</span>
                    {selectedParentRoute.matches.map((match, index) => {
                      if (match.kind !== 'ruleset') return null;
                      const entry = project.settings.ruleSets.find(rs => rs.id === match.ruleSetId);
                      if (!entry) return null;
                      return <button type="button" key={index}
                        aria-pressed={tab1Selection?.kind === 'manual' && tab1Selection.moveMatchIndex === index}
                        className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-xs hover:border-[var(--accent)] aria-pressed:text-[var(--accent)]"
                        onClick={() => {
                          applyTab1Selection({ kind: 'manual', matches: [match], moveMatchIndex: index,
                            label: entry.name, suggestedName: entry.name });
                          setExitMode('direct');
                          setSubsetExitKey(serializeExitRef(selectedParentRoute.target));
                        }}>{entry.name}</button>;
                    })}
                  </div>
                )}
                {/* Quick Service Preset Pills */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-0.5 text-[11px] text-[var(--text-muted)]">常用服务：</span>
                  {QUICK_SERVICE_PRESETS.map((preset) => {
                    const active =
                      tab1Selection?.kind === 'catalog' &&
                      tab1Selection.catalog.id === preset.catalogId;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => handlePickPreset(preset)}
                        className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent)]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>

                {/* Search catalog OR paste URL / manual domains */}
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={tab1Query}
                    onChange={(e) => setTab1Query(e.target.value)}
                    onPaste={(e) => {
                      const text = e.clipboardData.getData('text');
                      if (!/[\r\n]/.test(text)) return;
                      e.preventDefault();
                      const joined = text
                        .split(/\r?\n/)
                        .map((l) => l.trim())
                        .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'))
                        .join(', ');
                      setTab1Query(joined);
                    }}
                    placeholder="搜索规则集、粘贴 GitHub 链接，或输入域名（多个用逗号分隔）"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  {tab1Query && (
                    <button
                      type="button"
                      onClick={() => setTab1Query('')}
                      aria-label="清空输入"
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {/* Detected custom URL or manual domain batch */}
                {detectedTab1Input && (
                  <button
                    type="button"
                    onClick={() => applyTab1Selection(detectedTab1Input)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                      tab1Selection === detectedTab1Input ||
                      (!tab1Selection && effectiveTab1Selection === detectedTab1Input)
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-dashed border-[var(--accent)] bg-[var(--bg-surface)] hover:bg-[var(--accent-soft)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)]">
                          {detectedTab1Input.kind === 'manual'
                            ? `使用手动输入：${detectedTab1Input.label}`
                            : detectedTab1Input.kind === 'url'
                              ? `使用自定义规则集链接：${detectedTab1Input.entry.name}`
                              : `匹配到内置规则集：${detectedTab1Input.catalog.name}`}
                        </div>
                      </div>
                    </div>
                    <span className="shrink-0 text-[11px] font-medium text-[var(--accent)]">
                      {tab1Selection === detectedTab1Input || !tab1Selection ? '已选用' : '点击切换'}
                    </span>
                  </button>
                )}

                {/* Active selection pill bar */}
                {tab1Selection && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11px]">
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      已选条件：{resolvedSubsetPayload.summaryLabel}
                    </span>
                    <button
                      type="button"
                      onClick={() => setTab1Selection(null)}
                      className="shrink-0 text-[var(--text-muted)] hover:text-[var(--danger)]"
                    >
                      清除
                    </button>
                  </div>
                )}

                {/* Searchable full GitHub catalog */}
                <div className="max-h-40 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                  {filteredCatalog.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
                      未匹配到内置规则集
                      {detectedTab1Input
                        ? '，已自动识别上方输入的规则/链接'
                        : '，可直接输入域名（如 gemini.google.com）或粘贴 GitHub .list 链接'}
                    </div>
                  ) : (
                    filteredCatalog.map((cat) => {
                      const active =
                        tab1Selection?.kind === 'catalog' && tab1Selection.catalog.id === cat.id;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() =>
                            applyTab1Selection({
                              kind: 'catalog',
                              catalog: cat,
                              suggestedName: deriveRuleSetShortName(cat.name),
                            })
                          }
                          className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors ${
                            active
                              ? 'bg-[var(--accent-soft)]'
                              : 'hover:bg-[var(--bg-subtle)]'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-xs">
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {cat.name}
                              </span>
                              <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {cat.category}
                              </span>
                            </div>
                            <div className="truncate text-[10px] text-[var(--text-muted)]">
                              {cat.description}
                            </div>
                          </div>
                          {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              /* Tab 2: Pick entries from parent ruleset(s) */
              <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
                {parentEntriesInfo.entries.length === 0 ? (
                  <div className="py-5 text-center text-xs text-[var(--text-muted)]">
                    {!selectedParentRoute ? (
                      '请先在上方选择原分流。'
                    ) : parentEntriesInfo.missingCacheCount > 0 ? (
                      <>
                        原分流使用的规则集还没下载。
                        <br />
                        请先在右侧「规则集」中下载，或切换到「按服务或域名添加」。
                      </>
                    ) : (
                      '原分流中没有可选的规则，请切换到「按服务或域名添加」。'
                    )}
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative min-w-[200px] flex-1">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                        <input
                          type="text"
                          value={entrySearch}
                          onChange={(e) => setEntrySearch(e.target.value)}
                          placeholder="搜索原分流中的规则，如 gemini"
                          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)]">
                        <input
                          type="checkbox"
                          checked={allFilteredSelected}
                          ref={(el) => {
                            if (el) el.indeterminate = someFilteredSelected;
                          }}
                          onChange={handleToggleAllFilteredEntries}
                          className="h-3.5 w-3.5 accent-[var(--accent)]"
                        />
                        <span>全选匹配项 ({filteredParentEntries.length} 条)</span>
                      </label>
                      {selectedEntryKeys.size > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedEntryKeys(new Set())}
                          className="text-[11px] text-[var(--text-muted)] hover:text-[var(--danger)]"
                        >
                          已选 {selectedEntryKeys.size} 条 · 清空
                        </button>
                      )}
                    </div>

                    <div className="max-h-44 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                      {visibleParentEntries.length === 0 ? (
                        <div className="px-3 py-5 text-center text-[11px] text-[var(--text-muted)]">
                          没有包含「{entrySearch}」的规则条目
                        </div>
                      ) : (
                        visibleParentEntries.map((entry) => {
                          const checked = selectedEntryKeys.has(entry.key);
                          return (
                            <label
                              key={entry.key}
                              className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs transition-colors ${
                                checked ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => handleToggleSingleEntry(entry)}
                                  className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                                />
                                <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  {entry.type}
                                </span>
                                <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                                  {entry.value}
                                </span>
                              </div>
                              <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                                {entry.sourceLabel}
                              </span>
                            </label>
                          );
                        })
                      )}
                    </div>
                    {filteredParentEntries.length > MAX_VISIBLE_PARSED_ROWS && (
                      <div className="text-[10px] text-[var(--text-muted)]">
                        显示前 {MAX_VISIBLE_PARSED_ROWS} 条，「全选匹配项」会选中全部 {filteredParentEntries.length} 条。
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </section>

          {/* Step 2: Exit Creation Mode (Dedicated Policy vs Direct Binding) */}
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
              线路设置
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setExitMode('dedicated-policy')}
                className={`rounded-lg border p-2.5 text-left transition-colors ${
                  exitMode === 'dedicated-policy'
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <span className="flex items-center gap-1.5">
                    <span>建独立线路</span>
                    <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-medium text-white">
                      推荐
                    </span>
                  </span>
                  {exitMode === 'dedicated-policy' && (
                    <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                  )}
                </div>
                <p className="mt-1 text-[11px] leading-snug text-[var(--text-muted)]">
                  可在画布上单独更换节点。
                </p>
              </button>

              <button
                type="button"
                onClick={() => setExitMode('direct')}
                className={`rounded-lg border p-2.5 text-left transition-colors ${
                  exitMode === 'direct'
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--text-muted)]/50'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <span>使用已有线路</span>
                  {exitMode === 'direct' && (
                    <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                  )}
                </div>
                <p className="mt-1 text-[11px] leading-snug text-[var(--text-muted)]">
                  使用下方选中的线路或节点。
                </p>
              </button>
            </div>

            {exitMode === 'dedicated-policy' && (
              <div className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    独立线路名称
                  </label>
                  <input
                    type="text"
                    value={dedicatedPolicyName}
                    onChange={(e) => {
                      setDedicatedPolicyName(e.target.value);
                      setDedicatedPolicyNameTouched(true);
                    }}
                    placeholder={derivedSubsetName}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    线路切换方式
                  </label>
                  <select
                    value={dedicatedPolicyType}
                    onChange={(e) => setDedicatedPolicyType(e.target.value as PolicyType)}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  >
                    <option value="select">手动选择（推荐）</option>
                    <option value="fallback">故障转移</option>
                    <option value="url-test">自动测速</option>
                  </select>
                </div>
              </div>
            )}
          </section>

          {/* Step 3: Target Exit Picker */}
          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <GitBranch className="h-3.5 w-3.5 text-[var(--accent)]" />
                {exitMode === 'dedicated-policy'
                  ? `为「${derivedDedicatedPolicyName}」选择线路`
                  : '为选中的规则选择线路'}
              </div>
              <div className="flex items-center gap-2">
                {exitChoices.length > 8 && (
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={exitSearch}
                      onChange={(e) => setExitSearch(e.target.value)}
                      placeholder="筛选线路…"
                      className="w-36 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pl-6 pr-2 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                )}
                {onOpenLandingSetup && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenLandingSetup();
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90"
                  >
                    <Plus className="h-3 w-3" />
                    新建 VPS 线路
                  </button>
                )}
              </div>
            </div>

            <div className="max-h-52 space-y-2.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5">
              {groupedExitChoices.length === 0 ? (
                <div className="py-4 text-center text-[11px] text-[var(--text-muted)]">
                  没有匹配的线路
                </div>
              ) : (
                groupedExitChoices.map((group) => (
                  <div key={group.section} className="space-y-1.5">
                    <div className="flex items-center gap-1.5 px-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                      {group.section === 'chain' && (
                        <GitBranch className="h-3 w-3 text-[var(--accent)]" />
                      )}
                      {group.section === 'policy' && <Layers className="h-3 w-3" />}
                      {group.section === 'node' && <Server className="h-3 w-3" />}
                      {group.section === 'builtin' && <Shield className="h-3 w-3" />}
                      <span>{group.label}</span>
                      {group.section === 'chain' && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--accent)]">
                          推荐落地
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {group.items.map((item) => {
                        const active = item.key === subsetExitKey;
                        return (
                          <button
                            key={item.key}
                            type="button"
                            onClick={() => setSubsetExitKey(item.key)}
                            className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                              active
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                                : group.section === 'chain'
                                  ? 'border-[var(--accent)]/25 bg-[var(--bg-surface)] hover:border-[var(--accent)]'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--text-muted)]/50'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-[var(--text-primary)]">
                                {item.label}
                              </div>
                              {item.sublabel && (
                                <div className="truncate text-[10px] text-[var(--text-muted)]">
                                  {item.sublabel}
                                </div>
                              )}
                            </div>
                            {active && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>

            <p className="text-[11px] text-[var(--text-muted)]">
              新分流优先，其余流量按原顺序匹配。
            </p>
          </section>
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
              <span className="text-[var(--text-muted)]">
                将把「{derivedSubsetName}」
                {selectedParentRoute ? `插入「${selectedParentRoute.name}」正上方` : '置顶插入'}
                {exitMode === 'dedicated-policy'
                  ? `，并建独立组「${derivedDedicatedPolicyName}」`
                  : `，直接使用「${chosenSubsetExit?.label ?? ''}」`}
              </span>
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
              <Split className="h-3.5 w-3.5" />
              {activeTab === 'ruleset' && tab1Selection?.kind === 'manual' && tab1Selection.moveMatchIndex !== undefined
                ? '确认拆分' : '拆分并切换线路'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
