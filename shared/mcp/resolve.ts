// Turning what an agent writes ("日本组", "Netflix", "twimg.com", a .list link) into model references.
// Every lookup either finds exactly one thing or explains what it could have meant.

import { builtinExitName } from '../model/exitNames';
import { catalogToRuleSetEntry, findCatalogById } from '../compile/rulesets';
import { resolveNodeRefName } from '../compile/names';
import { buildOverview, type OverviewCard } from '../analysis/overview';
import { GITHUB_RULESET_CATALOG } from '../github-catalog';
import { deriveRuleSetShortName } from '../model/defaults';
import { boardsOf } from '../model/layout';
import { parseRuleBatch, ruleSetFromUrl } from '../model/ruleInput';
import type { ExitRef, NodeRef, OverviewBoard, Project, Route, RouteMatch, RuleSetEntry } from '../model/types';

export class ToolInputError extends Error {}

/** Strip any URLs or proxy URIs from error text returned to agents so subscription/node secrets never leak. */
export function sanitizeAgentError(message: string): string {
  return message
    .replace(
      /(?:https?|ss|ssr|vmess|vless|trojan|hysteria2?|hy2|tuic|socks5?|wireguard|wg):\/\/[^\s'"<>]+/gi,
      '[已隐藏链接]',
    )
    .replace(/\?[^\s'"<>]*=[^\s'"<>]*/g, '?[已隐藏参数]');
}

const norm = (s: string) => s.trim().toLowerCase();

export function pickOne<T>(
  what: string,
  query: string,
  items: T[],
  nameOf: (t: T) => string,
  idOf: (t: T) => string,
): T {
  const q = norm(query);
  if (!q) {
    throw new ToolInputError(`${what}名称不能为空`);
  }
  const byId = items.find((t) => idOf(t) === query.trim());
  if (byId) return byId;
  const exact = items.filter((t) => norm(nameOf(t)) === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new ToolInputError(
      `有 ${exact.length} 个同名${what}「${query}」，请用 id 指定：${exact.map((t) => idOf(t)).join('、')}`,
    );
  }
  const partial = items.filter((t) => norm(nameOf(t)).includes(q));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new ToolInputError(
      `「${query}」能对上多个${what}：${partial.map((t) => `「${nameOf(t)}」(id ${idOf(t)})`).join('、')}，请写全名或用 id`,
    );
  }
  const all = items.map(nameOf);
  throw new ToolInputError(
    `找不到${what}「${query}」。现有：${all.length ? all.slice(0, 40).join('、') + (all.length > 40 ? ' …' : '') : '（无）'}`,
  );
}

export function resolveRoute(project: Project, query: string): Route {
  return pickOne(
    '分流',
    query,
    project.routes,
    (r) => r.name,
    (r) => r.id,
  );
}

interface ExitCandidate {
  label: string;
  id: string;
  ref: ExitRef;
}

export function exitCandidates(project: Project): ExitCandidate[] {
  const out: ExitCandidate[] = [];
  for (const p of project.policies) out.push({ label: p.name, id: p.id, ref: { kind: 'policy', policyId: p.id } });
  for (const c of project.chains) out.push({ label: c.name, id: c.id, ref: { kind: 'chain', chainId: c.id } });
  return out;
}

interface NodeCandidate extends ExitCandidate {
  /** "订阅名 / 节点名" for subscription nodes; the manual node's name otherwise. */
  qualified: string;
}

function nodeCandidates(project: Project): NodeCandidate[] {
  const out: NodeCandidate[] = [];
  for (const s of project.subscriptions) {
    for (const n of s.cache?.nodes ?? []) {
      const node: NodeRef = { kind: 'sub', subscriptionId: s.id, nodeName: n.name };
      out.push({ label: n.name, id: `${s.id}:${n.name}`, qualified: `${s.name} / ${n.name}`, ref: { kind: 'node', node } });
    }
  }
  for (const m of project.manualNodes) {
    out.push({
      label: m.name,
      id: m.id,
      qualified: `手动 / ${m.name}`,
      ref: { kind: 'node', node: { kind: 'manual', manualNodeId: m.id } },
    });
  }
  return out;
}

function exactNodeCandidate(all: NodeCandidate[], query: string): NodeCandidate | null {
  const trimmed = query.trim();
  const q = norm(trimmed);
  if (!q) return null;
  const byQualified = all.filter((n) => n.id === trimmed || norm(n.qualified) === q);
  if (byQualified.length === 1) return byQualified[0];
  if (byQualified.length > 1) {
    throw new ToolInputError(
      `有 ${byQualified.length} 个同名节点「${trimmed}」，请用 id 指定：${byQualified.map((n) => n.id).join('、')}`,
    );
  }
  const byName = all.filter((n) => norm(n.label) === q);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    const distinctQualified = new Set(byName.map((n) => norm(n.qualified)));
    if (distinctQualified.size === byName.length) {
      throw new ToolInputError(
        `有 ${byName.length} 个节点叫「${trimmed}」，请写成「订阅名 / 节点名」：${byName.map((n) => n.qualified).join('、')}`,
      );
    }
    throw new ToolInputError(
      `有 ${byName.length} 个同名节点「${trimmed}」，请用 id 指定：${byName.map((n) => `${n.qualified} (${n.id})`).join('、')}`,
    );
  }
  return null;
}

/**
 * Unambiguously resolve a single node (subscription cached node or manual node).
 * Refuses bare ambiguous names shared across multiple subscriptions; callers must pass
 * 「订阅名 / 节点名」 or id (`<subId>:<nodeName>` / `<manualNodeId>`).
 */
export function resolveNode(project: Project, query: string): NodeRef {
  const trimmed = query.trim();
  const q = norm(trimmed);
  if (!q) throw new ToolInputError('节点名称不能为空');
  const all = nodeCandidates(project);
  const exact = exactNodeCandidate(all, trimmed);
  if (exact && exact.ref.kind === 'node') return exact.ref.node;

  const partial = all.filter((n) => norm(n.label).includes(q) || norm(n.qualified).includes(q));
  if (partial.length === 1 && partial[0].ref.kind === 'node') {
    return partial[0].ref.node;
  }
  if (partial.length > 1) {
    const distinctQualified = new Set(partial.map((n) => norm(n.qualified)));
    const listed =
      distinctQualified.size === partial.length
        ? partial.map((n) => n.qualified).join('、')
        : partial.map((n) => `${n.qualified} (${n.id})`).join('、');
    throw new ToolInputError(`「${trimmed}」能对上多个节点，请写成「订阅名 / 节点名」或用 id：${listed}`);
  }

  const counts = new Map<string, number>();
  for (const n of all) counts.set(norm(n.label), (counts.get(norm(n.label)) ?? 0) + 1);
  const names = all.map((n) => ((counts.get(norm(n.label)) ?? 0) > 1 ? n.qualified : n.label));
  throw new ToolInputError(
    `找不到节点「${trimmed}」。现有：${names.length ? names.slice(0, 40).join('、') + (names.length > 40 ? ' …' : '') : '（无可用节点，请先添加或刷新订阅，或添加手动节点）'}`,
  );
}

/** An exit by name: DIRECT / REJECT / PROXY, a policy group, a chain, or (exact name only) a single node. */
export function resolveExit(project: Project, query: string): ExitRef {
  const groups = exitCandidates(project);
  const q = norm(query);
  const nodes = nodeCandidates(project);
  const byId = [...groups, ...nodes].filter(c => c.id === query.trim());
  if (byId.length === 1) return byId[0].ref;
  const exactGroups = groups.filter(g => norm(g.label) === q);
  const exactNodes = nodes.filter(n => norm(n.label) === q || norm(n.qualified) === q);
  const exact = [...exactGroups, ...exactNodes];
  if (exact.length === 1) return exact[0].ref;
  if (exact.length > 1) {
    const choices = [
      ...exactGroups.map(g => (g.ref.kind === 'policy' ? '策略组' : '链路') + '「' + g.label + '」'),
      ...exactNodes.map(n => '节点「' + n.qualified + '」'),
    ];
    throw new ToolInputError(`有多个出口叫「${query.trim()}」：${choices.join('、')}。请写成「订阅名 / 节点名」或先给同名线路改名。`);
  }
  const builtin = builtinExitName(query);
  if (builtin) return { kind: 'builtin', name: builtin };
  try {
    return pickOne(
      '出口（策略组 / 链路）',
      query,
      groups,
      (g) => g.label,
      (g) => g.id,
    ).ref;
  } catch (err) {
    if (err instanceof ToolInputError) {
      throw new ToolInputError(`${err.message}。也可以用 DIRECT、REJECT、PROXY，或某个节点的完整名字（同名节点写成「订阅名 / 节点名」）`);
    }
    throw err;
  }
}

export function exitLabel(project: Project, ref: ExitRef): string {
  switch (ref.kind) {
    case 'builtin':
      return ref.name;
    case 'policy':
      return project.policies.find((p) => p.id === ref.policyId)?.name ?? '（已删除的策略组）';
    case 'chain':
      return project.chains.find((c) => c.id === ref.chainId)?.name ?? '（已删除的链路）';
    case 'node':
      return resolveNodeRefName(project, ref.node) ?? '（已消失的节点）';
  }
}

export function matchLabel(project: Project, m: RouteMatch): string {
  switch (m.kind) {
    case 'ruleset': {
      const rs = project.settings.ruleSets.find((r) => r.id === m.ruleSetId);
      return `RULE-SET ${rs?.name ?? m.ruleSetId}`;
    }
    case 'rule':
      return `${m.type},${m.value}${m.noResolve ? ',no-resolve' : ''}`;
    case 'preset':
      return m.preset === 'cn' ? 'preset:cn（国内）' : 'preset:lan（局域网）';
    case 'raw':
      return `raw(${m.target}) ${m.line}`;
  }
}

export interface ParsedMatches {
  matches: RouteMatch[];
  /** Rule sets that must be added to the project for these matches. */
  newRuleSets: RuleSetEntry[];
}

/**
 * What a route should match, from the agent's words. Each item is one of:
 * a domain / IP / CIDR, "TYPE,VALUE", a rule-set link, a rule set already in the project (name or id),
 * a library rule set (id or name, e.g. "bm7-netflix" / "Netflix"), or preset:cn / preset:lan.
 */
export function parseMatches(project: Project, items: string[]): ParsedMatches {
  const matches: RouteMatch[] = [];
  const newRuleSets: RuleSetEntry[] = [];
  const known = () => [...project.settings.ruleSets, ...newRuleSets];
  const addRuleSet = (entry: RuleSetEntry, noResolve = false) => {
    const existing = known().find(
      (r) =>
        r.id === entry.id ||
        (!!entry.shadowrocketUrl && r.shadowrocketUrl === entry.shadowrocketUrl) ||
        (!!entry.mihomo?.url && r.mihomo?.url === entry.mihomo.url),
    );
    if (!existing) newRuleSets.push(entry);
    matches.push({
      kind: 'ruleset',
      ruleSetId: existing?.id ?? entry.id,
      ...(noResolve ? { noResolve: true } : {}),
    });
  };

  for (const raw of items) {
    let item = raw.trim();
    let ruleSetNoResolve = false;
    if (/^RULE-SET\s*,/i.test(item)) {
      item = item.replace(/^RULE-SET\s*,\s*/i, '');
      if (/,\s*no-resolve$/i.test(item)) {
        ruleSetNoResolve = true;
        item = item.replace(/,\s*no-resolve$/i, '').trim();
      }
    }
    if (!item) continue;
    const lower = item.toLowerCase();

    if (['preset:cn', 'cn', '国内', 'china'].includes(lower)) {
      matches.push({ kind: 'preset', preset: 'cn' });
      continue;
    }
    if (['preset:lan', 'lan', '局域网'].includes(lower)) {
      matches.push({ kind: 'preset', preset: 'lan' });
      continue;
    }

    const fromUrl = ruleSetFromUrl(item);
    if (fromUrl) {
      addRuleSet(fromUrl.entry, ruleSetNoResolve);
      continue;
    }

    const projectRs = known().find((r) => r.id === item || norm(r.name) === lower);
    if (projectRs) {
      matches.push({
        kind: 'ruleset',
        ruleSetId: projectRs.id,
        ...(ruleSetNoResolve ? { noResolve: true } : {}),
      });
      continue;
    }

    const shortMatches = GITHUB_RULESET_CATALOG.filter((c) => norm(deriveRuleSetShortName(c.name)) === lower);
    const cat =
      findCatalogById(item) ??
      GITHUB_RULESET_CATALOG.find((c) => norm(c.name) === lower || c.id === `bm7-${lower}`) ??
      (shortMatches.length === 1 ? shortMatches[0] : undefined);
    if (cat) {
      addRuleSet(
        catalogToRuleSetEntry(
          cat,
          known().map((r) => r.name),
        ),
        ruleSetNoResolve,
      );
      continue;
    }

    const batch = parseRuleBatch(item);
    if (batch.rules.length > 0 && batch.unknown.length === 0) {
      matches.push(...batch.rules);
      continue;
    }

    const hints = searchCatalog(item, 5).map((c) => `${c.name}（${c.id}）`);
    throw new ToolInputError(
      `看不懂「${raw}」：它不是域名 / IP / CIDR / TYPE,VALUE / 规则集链接，也不是项目里或规则集库里的规则集${
        hints.length ? `。规则集库里相近的有：${hints.join('、')}` : ''
      }`,
    );
  }
  if (matches.length === 0) throw new ToolInputError('没有可用的匹配条件');
  return { matches, newRuleSets };
}

export function searchCatalog(query: string, limit = 20) {
  const q = norm(query);
  if (!q) return GITHUB_RULESET_CATALOG.slice(0, limit);
  return GITHUB_RULESET_CATALOG.filter((c) =>
    [c.id, c.name, c.description, c.category].some((f) => f.toLowerCase().includes(q)),
  ).slice(0, limit);
}

// ---------- 图层 and their cards ----------

export interface CanvasCard {
  key: string;
  title: string;
  kind: '策略组' | '链路' | '内置' | '节点' | '订阅' | '手动节点';
  /** Names that point at this card: a stacked card answers to each of its groups */
  names: string[];
}

/** Every card on 「全部」, as an agent would name it. */
export function canvasCards(project: Project, sandbox = false): CanvasCard[] {
  const model = buildOverview(project, { disableStacking: sandbox, defaultFlow: true });
  const cards: OverviewCard[] = [
    ...model.exits.map((e) => e.card),
    ...model.inner.map((i) => i.card),
    ...model.sources,
  ];
  const policyName = (id: string) => project.policies.find((p) => p.id === id)?.name ?? id;
  return cards.map((c): CanvasCard => {
    switch (c.kind) {
      case 'policy':
        return { key: c.key, title: policyName(c.policyId), kind: '策略组', names: [policyName(c.policyId)] };
      case 'stack': {
        const names = c.policyIds.map(policyName);
        const title = names.join('、');
        return { key: c.key, title, kind: '策略组', names: [...names, title] };
      }
      case 'chain': {
        const name = project.chains.find((x) => x.id === c.chainId)?.name ?? c.chainId;
        return { key: c.key, title: name, kind: '链路', names: [name] };
      }
      case 'builtin':
        return { key: c.key, title: c.name, kind: '内置', names: [c.name] };
      case 'node': {
        const node = c.exit.node;
        const name = resolveNodeRefName(project, node) ?? c.key;
        const subName =
          node.kind === 'sub'
            ? project.subscriptions.find((s) => s.id === node.subscriptionId)?.name
            : undefined;
        const names = subName ? [name, `${subName} / ${name}`] : [name];
        return { key: c.key, title: name, kind: '节点', names };
      }
      case 'sub': {
        const name = project.subscriptions.find((x) => x.id === c.subscriptionId)?.name ?? c.subscriptionId;
        return { key: c.key, title: name, kind: '订阅', names: [name] };
      }
      case 'manual':
        return { key: c.key, title: '手动节点', kind: '手动节点', names: ['手动节点'] };
    }
  });
}

/** Cards named by an agent: card key, group / chain / node / subscription name, or DIRECT / REJECT / PROXY. */
export function resolveCards(project: Project, queries: string[], sandbox = false): CanvasCard[] {
  const cards = canvasCards(project, sandbox);
  const out: CanvasCard[] = [];
  for (const rawQuery of queries) {
    const alias = builtinExitName(rawQuery);
    const namedExit = alias && cards.some(c => c.kind !== '内置' &&
      c.names.some(name => norm(name) === norm(rawQuery)));
    const candidates = namedExit ? cards.filter(c => c.kind !== '内置') : cards;
    const trimmed = (namedExit ? rawQuery : alias ?? rawQuery).trim();
    const q = norm(trimmed);
    if (!q) throw new ToolInputError('卡片名称不能为空');

    let hit: CanvasCard | undefined = candidates.find((c) => c.key === trimmed) ??
      candidates.find((c) => c.kind !== '内置' && c.key.slice(c.key.indexOf(':') + 1) === trimmed);
    if (!hit) {
      const exact = candidates.filter((c) => c.names.some((n) => norm(n) === q));
      if (exact.length === 1) {
        hit = exact[0];
      } else if (exact.length > 1) {
        throw new ToolInputError(
          `有 ${exact.length} 张同名卡片「${rawQuery}」，请先区分名称：${exact.map(c => c.kind + '「' + c.title + '」').join('、')}`,
        );
      }
    }
    if (!hit && !sandbox) {
      const partial = cards.filter((c) => c.names.some((n) => norm(n).includes(q)));
      if (partial.length === 1) {
        hit = partial[0];
      } else if (partial.length > 1) {
        throw new ToolInputError(
          `「${rawQuery}」能对上多张卡片：${partial.map((c) => `「${c.title}」(id ${c.key})`).join('、')}，请写全名或用 id`,
        );
      }
    }
    if (!hit) {
      const all = cards.map((c) => c.title);
      throw new ToolInputError(
        `找不到卡片「${rawQuery}」。现有：${all.length ? all.slice(0, 40).join('、') + (all.length > 40 ? ' …' : '') : '（无）'}`,
      );
    }
    if (!out.some((c) => c.key === hit!.key)) out.push(hit);
  }
  return out;
}

export function resolveLayer(project: Project, query: string): OverviewBoard {
  if (['全部', 'all'].includes(norm(query))) {
    throw new ToolInputError('「全部」总是包含所有卡片，不能修改；请指定一个自建图层');
  }
  return pickOne(
    '图层',
    query,
    boardsOf(project),
    (b) => b.name,
    (b) => b.id,
  );
}
