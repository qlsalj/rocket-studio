import { shortcut } from '@/lib/display';
import { builtinLineLabels } from './displayLabels';
import { CatalogPreview, PublicRules } from './PublicRules';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CornerDownLeft,
  FileCode2,
  Globe,
  Layers,
  Link2,
  Plus,
  Search,
  Server,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import { catalogToRuleSetEntry, findCatalogById } from '../../shared/compile/rulesets';
import { GITHUB_RULESET_CATALOG } from '../../shared/github-catalog';
import { deriveRuleSetShortName, generateUuid } from '../../shared/model/defaults';
import { addRoute, upsertRuleSetEntry } from '../../shared/model/ops';
import type { CompileTarget, ExitRef, Project, RouteMatch, RuleSetEntry, RuleType } from '../../shared/model/types';
import { parseRuleBatch, ruleSetFromUrl } from '../../shared/model/ruleInput';
import {
  isValidDomain,
  isValidIpv4,
  isValidIpv4Cidr,
  isValidIpv6,
  isValidIpv6Cidr,
} from '../../shared/shadowrocket-spec';
import type { CatalogRuleSet } from '../../shared/types';
import { isInfoNodeName } from '@shared/shadowrocket-spec';

export interface AddRouteModalProps {
  initialPublicQuery?: string;
  target?: CompileTarget;
  open: boolean;
  onClose: () => void;
  project: Project;
  onChangeProject: (updater: (p: Project) => Project) => Project | null | void;
  /** Pre-select this exit (e.g. "+ 新建分流" on a topology card). */
  initialExit?: ExitRef | null;
  /** Called with the project as committed: the app places the route and downloads its rule sets. */
  onRouteCreated?: (project: Project, routeId: string) => void;
}

function exitRefKey(ref: ExitRef): string | null {
  if (ref.kind === 'builtin') return `builtin:${ref.name}`;
  if (ref.kind === 'policy') return `policy:${ref.policyId}`;
  if (ref.kind === 'chain') return `chain:${ref.chainId}`;
  if (ref.kind === 'node') {
    return ref.node.kind === 'sub'
      ? `node:sub:${ref.node.subscriptionId}:${ref.node.nodeName}`
      : `node:manual:${ref.node.manualNodeId}`;
  }
  return null;
}

interface PaletteItem {
  key: string;
  title: string;
  subtitle: string;
  badge: string;
  kind: 'catalog' | 'project-ruleset' | 'preset' | 'detected-rule';
  match: RouteMatch;
  catalog?: CatalogRuleSet;
  suggestedName: string;
  recommendedPolicy?: string;
  matches?: RouteMatch[]; // a pasted batch: several rules from one item
  newRuleSet?: RuleSetEntry; // a pasted rule-set link not in the catalog
}

const EXPLICIT_RULE_TYPES = new Set<string>([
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

function detectInputMatches(rawQuery: string, project: Project): PaletteItem[] {
  const q = rawQuery.trim();
  if (!q) return [];
  const lower = q.toLowerCase();
  const items: PaletteItem[] = [];

  // A rule-set link (…/Twitter.list): the whole list as one RULE-SET, not a domain rule for the host
  const fromUrl = ruleSetFromUrl(q);
  if (fromUrl) {
    const existing = project.settings.ruleSets.find(
      (rs) =>
        rs.id === fromUrl.entry.id ||
        (rs.shadowrocketUrl && rs.shadowrocketUrl === fromUrl.entry.shadowrocketUrl) ||
        (rs.mihomo?.url && rs.mihomo.url === fromUrl.entry.mihomo?.url),
    );
    const id = existing?.id ?? fromUrl.entry.id;
    items.push({
      key: `ruleset:${id}`,
      title: existing ? existing.name : fromUrl.catalog ? fromUrl.catalog.name : fromUrl.entry.name,
      subtitle: existing
        ? '项目中已有这个规则集'
        : fromUrl.catalog
          ? `找到规则集 · ${fromUrl.catalog.description}`
          : `将从链接添加规则集（${fromUrl.entry.mihomo ? '支持 Shadowrocket 和 Mihomo' : '仅支持 Shadowrocket'}）`,
      badge: '规则集',
      kind: existing ? 'project-ruleset' : fromUrl.catalog ? 'catalog' : 'project-ruleset',
      match: { kind: 'ruleset', ruleSetId: id },
      ...(fromUrl.catalog && !existing ? { catalog: fromUrl.catalog } : {}),
      ...(!existing && !fromUrl.catalog ? { newRuleSet: fromUrl.entry } : {}),
      suggestedName: existing?.name ?? fromUrl.entry.name,
      recommendedPolicy: fromUrl.catalog?.recommendedPolicy,
    });
    return items;
  }

  // A batch: several domains / IPs / "TYPE,VALUE" rules separated by commas, spaces or new lines
  const batch = parseRuleBatch(q);
  // Spaces alone may be a search phrase: take it as a list only when every word is a rule or it has commas
  if (batch.rules.length >= 2 && (batch.unknown.length === 0 || /[,，、;；]/.test(q))) {
    const shown = batch.rules.slice(0, 3).map((r) => r.value).join('、');
    items.push({
      key: `batch:${batch.rules.map((r) => `${r.type}:${r.value}`).join('|')}`,
      title: `${batch.rules.length} 条规则：${shown}${batch.rules.length > 3 ? ' …' : ''}`,
      subtitle: `${batch.rules.map((r) => r.type).filter((t, i, a) => a.indexOf(t) === i).join(' / ')}${
        batch.unknown.length ? ` · 无法识别 ${batch.unknown.length} 项：${batch.unknown.slice(0, 3).join('、')}` : ''
      }`,
      badge: '批量',
      kind: 'detected-rule',
      match: batch.rules[0],
      matches: batch.rules,
      suggestedName: `${batch.rules[0].value} 等 ${batch.rules.length} 条`,
    });
    return items;
  }

  if (lower === 'preset:lan') {
    items.push({
      key: 'preset:lan',
      title: '局域网直连',
      subtitle: '私有网段直连（10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 等）',
      badge: '预设',
      kind: 'preset',
      match: { kind: 'preset', preset: 'lan' },
      suggestedName: '局域网',
      recommendedPolicy: 'DIRECT',
    });
    return items;
  }

  if (lower === 'preset:cn') {
    items.push({
      key: 'preset:cn',
      title: '国内直连',
      subtitle: '中国大陆域名与 IP 直连',
      badge: '预设',
      kind: 'preset',
      match: { kind: 'preset', preset: 'cn' },
      suggestedName: '国内直连',
      recommendedPolicy: 'DIRECT',
    });
    return items;
  }

  // Explicit "TYPE,VALUE[,no-resolve]"
  if (q.includes(',')) {
    const parts = q.split(',').map((p) => p.trim());
    const typeUpper = parts[0]?.toUpperCase();
    const val = parts[1];
    if (typeUpper && val && EXPLICIT_RULE_TYPES.has(typeUpper)) {
      const noResolve = parts.slice(2).some((x) => x.toLowerCase() === 'no-resolve');
      items.push({
        key: `rule:${typeUpper}:${val}:${noResolve ? 'nr' : ''}`,
        title: `${typeUpper}, ${val}${noResolve ? ', no-resolve' : ''}`,
        subtitle: '已识别为显式规则',
        badge: typeUpper,
        kind: 'detected-rule',
        match: {
          kind: 'rule',
          type: typeUpper as RuleType,
          value: val,
          ...(noResolve ? { noResolve: true } : {}),
        },
        suggestedName: val,
      });
      return items;
    }
  }

  // IPv6 CIDR / bare IPv6
  if (isValidIpv6Cidr(q)) {
    items.push({
      key: `rule:IP-CIDR6:${q}`,
      title: `IP-CIDR6, ${q}`,
      subtitle: 'IPv6 网段 · 匹配时不额外查询 DNS',
      badge: 'IP-CIDR6',
      kind: 'detected-rule',
      match: { kind: 'rule', type: 'IP-CIDR6', value: q, noResolve: true },
      suggestedName: q,
    });
    return items;
  }
  if (isValidIpv6(q)) {
    const cidr = `${q}/128`;
    items.push({
      key: `rule:IP-CIDR6:${cidr}`,
      title: `IP-CIDR6, ${cidr}`,
      subtitle: '仅匹配这个 IPv6 地址，不额外查询 DNS',
      badge: 'IP-CIDR6',
      kind: 'detected-rule',
      match: { kind: 'rule', type: 'IP-CIDR6', value: cidr, noResolve: true },
      suggestedName: q,
    });
    return items;
  }

  // IPv4 CIDR / bare IPv4
  if (isValidIpv4Cidr(q)) {
    items.push({
      key: `rule:IP-CIDR:${q}`,
      title: `IP-CIDR, ${q}`,
      subtitle: 'IPv4 网段 · 匹配时不额外查询 DNS',
      badge: 'IP-CIDR',
      kind: 'detected-rule',
      match: { kind: 'rule', type: 'IP-CIDR', value: q, noResolve: true },
      suggestedName: q,
    });
    return items;
  }
  if (isValidIpv4(q)) {
    const cidr = `${q}/32`;
    items.push({
      key: `rule:IP-CIDR:${cidr}`,
      title: `IP-CIDR, ${cidr}`,
      subtitle: '仅匹配这个 IPv4 地址，不额外查询 DNS',
      badge: 'IP-CIDR',
      kind: 'detected-rule',
      match: { kind: 'rule', type: 'IP-CIDR', value: cidr, noResolve: true },
      suggestedName: q,
    });
    return items;
  }

  // Domain detection
  const cleaned = q
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim();
  const explicitSuffix = cleaned.startsWith('*.') || cleaned.startsWith('.');
  const domain = cleaned.replace(/^\*\./, '').replace(/^\./, '').toLowerCase();

  if (isValidDomain(domain)) {
    const suffixItem: PaletteItem = {
      key: `rule:DOMAIN-SUFFIX:${domain}`,
      title: `DOMAIN-SUFFIX, ${domain}`,
      subtitle: `匹配 ${domain} 及其所有子域名`,
      badge: 'DOMAIN-SUFFIX',
      kind: 'detected-rule',
      match: { kind: 'rule', type: 'DOMAIN-SUFFIX', value: domain },
      suggestedName: domain,
    };
    const exactItem: PaletteItem = {
      key: `rule:DOMAIN:${domain}`,
      title: `DOMAIN, ${domain}`,
      subtitle: `仅精确匹配 ${domain}`,
      badge: 'DOMAIN',
      kind: 'detected-rule',
      match: { kind: 'rule', type: 'DOMAIN', value: domain },
      suggestedName: domain,
    };

    const labels = domain.split('.');
    if (explicitSuffix || labels.length <= 2) {
      items.push(suffixItem, exactItem);
    } else {
      items.push(exactItem, suffixItem);
    }
  }

  return items;
}

interface ExitChoice {
  key: string;
  group: string;
  label: string;
  ref: ExitRef;
}

export function buildExitChoices(project: Project): ExitChoice[] {
  const list: ExitChoice[] = [];
  for (const c of project.chains) {
    list.push({
      key: `chain:${c.id}`,
      group: '中转线路',
      label: c.name,
      ref: { kind: 'chain', chainId: c.id },
    });
  }
  for (const p of project.policies) {
    if (p.autoForRouteId) continue;
    list.push({
      key: `policy:${p.id}`,
      group: '组合线路',
      label: p.name,
      ref: { kind: 'policy', policyId: p.id },
    });
  }
  list.push(
    {
      key: 'builtin:DIRECT',
      group: '内置',
      label: builtinLineLabels.DIRECT,
      ref: { kind: 'builtin', name: 'DIRECT' },
    },
    {
      key: 'builtin:REJECT',
      group: '内置',
      label: builtinLineLabels.REJECT,
      ref: { kind: 'builtin', name: 'REJECT' },
    },
    {
      key: 'builtin:PROXY',
      group: '内置',
      label: builtinLineLabels.PROXY,
      ref: { kind: 'builtin', name: 'PROXY' },
    },
  );
  for (const sub of project.subscriptions) {
    for (const node of (sub.cache?.nodes ?? []).filter((n) => !isInfoNodeName(n.name))) {
      list.push({
        key: `node:sub:${sub.id}:${node.name}`,
        group: `节点 · ${sub.name}`,
        label: node.name,
        ref: { kind: 'node', node: { kind: 'sub', subscriptionId: sub.id, nodeName: node.name } },
      });
    }
  }
  for (const mn of project.manualNodes) {
    list.push({
      key: `node:manual:${mn.id}`,
      group: '手动节点',
      label: mn.name,
      ref: { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } },
    });
  }
  return list;
}

/** A project rule set added from the catalog keeps the catalog's recommendation (AI, Google …). */
function recommendationFor(rs: { name: string; category?: string; shadowrocketUrl?: string }): string | undefined {
  const cat = GITHUB_RULESET_CATALOG.find(
    (c) => (rs.shadowrocketUrl && c.url === rs.shadowrocketUrl) || c.name === rs.name,
  );
  if (cat?.recommendedPolicy) return cat.recommendedPolicy;
  if (rs.category && rs.category.toLowerCase() === 'ai') return 'AI';
  return undefined;
}

function getDefaultExitKey(project: Project, selectedItems: PaletteItem[]): string {
  const allDirect =
    selectedItems.length > 0 &&
    selectedItems.every(
      (i) => i.recommendedPolicy === 'DIRECT' || i.kind === 'preset',
    );
  if (allDirect) return 'builtin:DIRECT';

  const allReject =
    selectedItems.length > 0 &&
    selectedItems.every((i) => i.recommendedPolicy === 'REJECT');
  if (allReject) return 'builtin:REJECT';

  // Prefer a group named after the rule set's recommendation (e.g. an "AI" group for OpenAI).
  const hints = selectedItems
    .map((i) => i.recommendedPolicy)
    .filter((h): h is string => !!h && !['DIRECT', 'REJECT', 'PROXY'].includes(h));
  for (const hint of hints) {
    const escaped = hint.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
    const re = new RegExp('(^|[^A-Za-z])' + escaped + '([^A-Za-z]|$)', 'i');
    const match = project.policies.find((p) => !p.autoForRouteId && re.test(p.name));
    if (match) return `policy:${match.id}`;
  }

  // The catalog says "just a proxy" (Twitter, GitHub…): use PROXY rather than whichever group happens
  // to be first, which may be a special-purpose one such as "AI".
  if (
    selectedItems.length > 0 &&
    selectedItems.every((i) => i.recommendedPolicy === 'PROXY' || i.recommendedPolicy === undefined) &&
    selectedItems.some((i) => i.recommendedPolicy === 'PROXY')
  ) {
    return 'builtin:PROXY';
  }

  return '';
}

/** Items that normally need a proxy, while the chosen exit sends them direct. */
function directMismatch(exitKey: string, selectedItems: PaletteItem[]): PaletteItem[] {
  if (exitKey !== 'builtin:DIRECT') return [];
  return selectedItems.filter(
    (i) => i.recommendedPolicy && i.recommendedPolicy !== 'DIRECT' && i.recommendedPolicy !== 'REJECT',
  );
}

export const AddRouteModal: React.FC<AddRouteModalProps> = ({
  open,
  onClose,
  project,
  onChangeProject,
  initialExit,
  initialPublicQuery,
  target = 'shadowrocket',
  onRouteCreated,
}) => {
  const [query, setQueryText] = useState('');
  const [online, setOnline] = useState(false);
  function setQuery(value: string) {
    setQueryText(value);
    setOnline(false);
  }
  const [selectedItems, setSelectedItems] = useState<PaletteItem[]>([]);
  const [routeName, setRouteName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [exitKey, setExitKey] = useState('');
  const [exitTouched, setExitTouched] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const projectRef = useRef(project);
  projectRef.current = project;
  const wasOpenRef = useRef(false);

  const exitChoices = useMemo(() => buildExitChoices(project), [project]);

  const groupedExits = useMemo(() => {
    const map = new Map<string, ExitChoice[]>();
    for (const c of exitChoices) {
      const list = map.get(c.group) ?? [];
      list.push(c);
      map.set(c.group, list);
    }
    return Array.from(map.entries());
  }, [exitChoices]);

  // Reset state ONLY when modal transitions from closed -> open (not on background project updates)
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const curProject = projectRef.current;
    setQueryText(initialPublicQuery ?? '');
    setOnline(!!initialPublicQuery);
    setSelectedItems([]);
    setRouteName('');
    setNameTouched(false);
    const presetKey = initialExit ? exitRefKey(initialExit) : null;
    if (presetKey && buildExitChoices(curProject).some((c) => c.key === presetKey)) {
      setExitKey(presetKey);
      setExitTouched(true);
    } else {
      setExitKey(getDefaultExitKey(curProject, []));
      setExitTouched(false);
    }
    setActiveIdx(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open, initialExit, initialPublicQuery]);

  // Auto-derive route name & default exit as user selects items
  useEffect(() => {
    if (!nameTouched) {
      if (selectedItems.length === 0) {
        setRouteName('');
      } else if (selectedItems.length === 1) {
        setRouteName(selectedItems[0].suggestedName);
      } else {
        const first = selectedItems[0];
        const firstCategory = first.catalog?.category;
        const sameCategory =
          firstCategory && selectedItems.every((s) => s.catalog?.category === firstCategory);
        setRouteName(
          sameCategory
            ? `${firstCategory} 服务`
            : `${first.suggestedName} 等 ${selectedItems.length} 项`,
        );
      }
    }
    if (!exitTouched) {
      setExitKey(getDefaultExitKey(project, selectedItems));
    }
  }, [selectedItems, nameTouched, exitTouched, project]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const items: PaletteItem[] = [];

    // 1. Detected domain / IP / CIDR / explicit rule
    const detected = detectInputMatches(query, project);
    items.push(...detected);

    // 2. Presets (LAN / CN)
    const lanPreset: PaletteItem = {
      key: 'preset:lan',
      title: '局域网直连',
      subtitle: '内网 IP 段（10/8, 172.16/12, 192.168/16, 127/8, fe80::/10）',
      badge: '预设',
      kind: 'preset',
      match: { kind: 'preset', preset: 'lan' },
      suggestedName: '局域网',
      recommendedPolicy: 'DIRECT',
    };
    const cnPreset: PaletteItem = {
      key: 'preset:cn',
      title: '国内直连',
      subtitle: '中国大陆域名与 IP 直连',
      badge: '预设',
      kind: 'preset',
      match: { kind: 'preset', preset: 'cn' },
      suggestedName: '国内直连',
      recommendedPolicy: 'DIRECT',
    };

    if (
      !items.some((i) => i.key === 'preset:lan') &&
      (!q || '局域网 内网 lan local preset:lan'.includes(q))
    ) {
      items.push(lanPreset);
    }
    if (
      !items.some((i) => i.key === 'preset:cn') &&
      (!q || '国内 中国 大陆 cn china preset:cn'.includes(q))
    ) {
      items.push(cnPreset);
    }

    // 3. Existing project RuleSets
    const existingIds = new Set<string>();
    for (const rs of project.settings.ruleSets) {
      existingIds.add(rs.id);
      if (
        !q ||
        rs.name.toLowerCase().includes(q) ||
        (rs.category && rs.category.toLowerCase().includes(q)) ||
        rs.id.toLowerCase().includes(q)
      ) {
        items.push({
          key: `ruleset:${rs.id}`,
          title: rs.name,
          subtitle: rs.category ? `已在项目中 · ${rs.category}` : '已在项目中',
          badge: '已添加',
          kind: 'project-ruleset',
          catalog: findCatalogById(rs.id),
          match: { kind: 'ruleset', ruleSetId: rs.id },
          suggestedName: rs.name,
          recommendedPolicy: recommendationFor(rs),
        });
      }
    }

    // 4. GitHub RuleSet Catalog
    for (const cat of GITHUB_RULESET_CATALOG) {
      if (existingIds.has(cat.id)) continue;
      if (
        !q ||
        cat.name.toLowerCase().includes(q) ||
        cat.category.toLowerCase().includes(q) ||
        cat.description.toLowerCase().includes(q) ||
        cat.id.toLowerCase().includes(q)
      ) {
        items.push({
          key: `ruleset:${cat.id}`,
          title: cat.name,
          subtitle: cat.description,
          badge: cat.category,
          kind: 'catalog',
          match: { kind: 'ruleset', ruleSetId: cat.id },
          catalog: cat,
          suggestedName: deriveRuleSetShortName(cat.name),
          recommendedPolicy: cat.recommendedPolicy,
        });
      }
    }

    return items;
  }, [query, project]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  // Keep active row scrolled into view
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(`[data-palette-idx="${activeIdx}"]`);
    if (row) {
      row.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIdx]);

  const toggleItem = (item: PaletteItem) => {
    setSelectedItems((prev) => {
      const exists = prev.some((p) => p.key === item.key);
      if (exists) return prev.filter((p) => p.key !== item.key);
      return [...prev, item];
    });
  };

  const handleSubmit = () => {
    if (selectedItems.length === 0) return;
    const chosenExit = exitChoices.find((c) => c.key === exitKey)?.ref;
    if (!chosenExit) return;
    const finalName = routeName.trim() || selectedItems[0].suggestedName || '新分流';
    const routeId = generateUuid();

    let builtProject: Project | null = null;
    const committed = onChangeProject((prev) => {
      let next = prev;
      for (const item of selectedItems) {
        if (
          item.kind === 'catalog' &&
          item.catalog &&
          !next.settings.ruleSets.some((rs) => rs.id === item.catalog!.id)
        ) {
          const entry = catalogToRuleSetEntry(
            item.catalog,
            next.settings.ruleSets.map((r) => r.name),
          );
          next = upsertRuleSetEntry(next, entry);
        }
        if (item.newRuleSet && !next.settings.ruleSets.some((rs) => rs.id === item.newRuleSet!.id)) {
          next = upsertRuleSetEntry(next, item.newRuleSet);
        }
      }
      builtProject = addRoute(next, {
        id: routeId,
        name: finalName,
        matches: selectedItems.flatMap((i) => i.matches ?? [i.match]),
        target: chosenExit,
        enabled: true,
      });
      return builtProject;
    });

    const resultingProject = committed ?? builtProject;
    if (resultingProject) {
      onRouteCreated?.(resultingProject, routeId);
    }

    onClose();
  };

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
      return;
    }
    if (online) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((prev) => (results.length === 0 ? 0 : (prev + 1) % results.length));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((prev) =>
        results.length === 0 ? 0 : (prev - 1 + results.length) % results.length,
      );
      return;
    }
    if (e.key === 'Enter' && document.activeElement === inputRef.current) {
      e.preventDefault();
      if (query.trim() === '' && selectedItems.length > 0 && activeIdx === 0) {
        // Toggle first item unless user explicitly wants submit via Cmd+Enter
        const target = results[activeIdx];
        if (target) toggleItem(target);
      } else {
        const target = results[activeIdx];
        if (target) {
          toggleItem(target);
          if (target.kind === 'detected-rule') {
            setQuery('');
          }
        }
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh] bg-black/40 backdrop-blur-[2px] px-4"
      onClick={onClose}
      onKeyDown={handleKeyDown}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="添加分流"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl overflow-hidden flex flex-col max-h-[78vh]"
      >
        {/* Search Input Header */}
        <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center gap-2.5">
          <Search className="w-4 h-4 text-[var(--accent)] shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onPaste={(e) => {
              // A single-line input drops line breaks, gluing "a.com\nb.com" into "a.comb.com": keep them as commas
              const text = e.clipboardData.getData('text');
              if (!/[\r\n]/.test(text)) return;
              e.preventDefault();
              const el = e.currentTarget;
              const joined = text
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'))
                .join(', ');
              const start = el.selectionStart ?? query.length;
              const end = el.selectionEnd ?? query.length;
              setQuery(query.slice(0, start) + joined + query.slice(end));
            }}
            placeholder="搜索规则集，或粘贴域名、IP、网段、.list 链接…"
            className="flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <button type="button" disabled={!query.trim() || online}
            className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-40"
            title="按名称查找 GitHub 公开规则集" onClick={() => setOnline(true)}>联网查找</button>
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-mono text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        {/* Selected Chips */}
        {selectedItems.length > 0 && (
          <div className="px-4 py-2 bg-[var(--bg-subtle)]/70 border-b border-[var(--border-subtle)] flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[var(--text-muted)] mr-1">
              已选 {selectedItems.length} 项：
            </span>
            {selectedItems.map((item) => (
              <span
                key={item.key}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--text-primary)]"
              >
                <span>{item.title}</span>
                <button
                  type="button"
                  onClick={() => toggleItem(item)}
                  className="text-[var(--text-muted)] hover:text-[var(--danger)]"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Results List */}
        <div ref={listRef} className="flex-1 overflow-y-auto py-1.5 min-h-[200px]">
          {online ? <PublicRules query={query} target={target} onBack={() => setOnline(false)}
            onChoose={(url) => {
              const item = detectInputMatches(url, project)[0];
              if (!item || item.match.kind !== 'ruleset') return;
              setSelectedItems(prev => prev.some(s => s.key === item.key) ? prev : [...prev, item]);
              setQuery('');
            }} /> : results.length === 0 ? (
            <div className="px-6 py-10 text-center text-xs text-[var(--text-muted)]">
              未找到匹配的规则集。输入合法域名（如 <code className="font-mono">example.com</code>）
              或网段（如 <code className="font-mono">192.168.0.0/16</code>）可直接创建规则。
            </div>
          ) : (
            results.map((item, idx) => {
              const isChecked = selectedItems.some((s) => s.key === item.key);
              const isActive = idx === activeIdx;
              return (
                <div key={item.key} className="flex flex-wrap items-center">
                  <button
                    type="button"
                    data-palette-idx={idx}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => {
                      toggleItem(item);
                      if (item.kind === 'detected-rule') setQuery('');
                    }}
                    className={`min-w-0 flex-1 px-4 py-2 text-left flex items-center gap-3 transition-colors ${
                      isActive ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <span
                      className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                        isChecked
                          ? 'bg-[var(--accent)] border-[var(--accent)] text-white'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                      }`}
                    >
                      {isChecked && <Check className="w-2.5 h-2.5" />}
                    </span>

                    <span className="shrink-0 text-[var(--text-muted)]">
                      {item.kind === 'preset' ? (
                        <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" />
                      ) : item.kind === 'detected-rule' ? (
                        <Plus className="w-3.5 h-3.5 text-[var(--success)]" />
                      ) : (
                        <FileCode2 className="w-3.5 h-3.5 text-[var(--accent)]" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-[var(--text-primary)] truncate">
                        {item.title}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] truncate">
                        {item.subtitle}
                      </div>
                    </div>

                    <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                      {item.badge}
                    </span>
                  </button>
                  {item.catalog && <CatalogPreview url={target === 'mihomo' ? item.catalog.mihomo?.url ?? item.catalog.url : item.catalog.url} />}
                </div>
              );
            })
          )}
        </div>

        {/* Footer: Route Name, Target Exit, Create Action */}
        <div className="px-4 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="block">
              <span className="block text-[11px] text-[var(--text-muted)] mb-1">分流名称</span>
              <input
                value={routeName}
                onChange={(e) => {
                  setRouteName(e.target.value);
                  setNameTouched(true);
                }}
                placeholder="例如：AI 服务"
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)]"
              />
            </label>

            <label className="block">
              <span className="block text-[11px] text-[var(--text-muted)] mb-1">目标线路</span>
              <div className="relative flex items-center">
                <span className="absolute left-2.5 pointer-events-none text-[var(--text-muted)]">
                  {!exitKey ? null : exitKey.startsWith('chain:') ? (
                    <Link2 className="w-3.5 h-3.5 text-[var(--accent)]" />
                  ) : exitKey.startsWith('policy:') ? (
                    <Layers className="w-3.5 h-3.5" />
                  ) : exitKey === 'builtin:REJECT' ? (
                    <Shield className="w-3.5 h-3.5 text-[var(--danger)]" />
                  ) : exitKey === 'builtin:DIRECT' ? (
                    <Globe className="w-3.5 h-3.5 text-[var(--success)]" />
                  ) : (
                    <Server className="w-3.5 h-3.5" />
                  )}
                </span>
                <select
                  aria-label="目标线路"
                  value={exitKey}
                  onChange={(e) => {
                    setExitKey(e.target.value);
                    setExitTouched(true);
                  }}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-8 pr-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
                >
                  <option value="">请选择目标线路</option>
                  {groupedExits.map(([group, choices]) => (
                    <optgroup key={group} label={group}>
                      {choices.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
            </label>
          </div>

          {(() => {
            const mismatch = directMismatch(exitKey, selectedItems);
            if (mismatch.length === 0) return null;
            const names = mismatch.map((i) => i.suggestedName);
            const quoted = names.slice(0, 2).map((n) => `「${n}」`).join('、');
            const shown = names.length > 2 ? `${quoted} 等` : quoted;
            const suggest =
              getDefaultExitKey(project, selectedItems.filter((i) => mismatch.includes(i)));
            const suggestLabel = exitChoices.find((c) => c.key === suggest)?.label;
            return (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12px]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--warning, #d97706) 45%, transparent)',
                  backgroundColor: 'color-mix(in srgb, var(--warning, #d97706) 10%, transparent)',
                  color: 'var(--text-primary)',
                }}
              >
                <span className="flex-1">
                  {shown} 通常需要代理，当前为直连（DIRECT）。
                </span>
                {suggestLabel && suggest !== 'builtin:DIRECT' && (
                  <button
                    type="button"
                    onClick={() => {
                      setExitKey(suggest);
                      setExitTouched(true);
                    }}
                    className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] hover:border-[var(--accent)]"
                  >
                    改为 {suggestLabel}
                  </button>
                )}
              </div>
            );
          })()}

          <div className="flex items-center justify-between pt-1">
            <div className="text-[11px] text-[var(--text-muted)] flex items-center gap-2">
              <span>↑↓ 选择</span>
              <span>↵ 勾选/取消</span>
              <span>{shortcut('Enter')} 创建</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!selectedItems.length || !exitChoices.some(c => c.key === exitKey)}
                onClick={handleSubmit}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
              >
                <CornerDownLeft className="w-3.5 h-3.5" />
                <span>
                  创建分流{selectedItems.length > 0 ? `（${selectedItems.length} 项）` : ''}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
