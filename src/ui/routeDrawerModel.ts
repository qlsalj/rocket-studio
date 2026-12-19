import { sameExitRef } from '@shared/analysis';
import { parseRuleSet } from '@shared/analysis/ruleset-parse';
import { lookupCacheText, type TextCache } from '@shared/analysis/tester';
import { catalogToRuleSetEntry } from '@shared/compile/rulesets';
import { dedupeName } from '@shared/model/defaults';
import { addPolicy, addRoute, setRouteExits, updateRoute, upsertRuleSetEntry } from '@shared/model/ops';
import { parseRuleBatch, ruleSetFromUrl, ruleValueKey } from '@shared/model/ruleInput';
import type { CompileTarget, ExitRef, Project, RouteMatch, RuleSetEntry } from '@shared/model/types';
import { isValidDomain } from '@shared/shadowrocket-spec';
import { defaultGroups, getDefaultLine } from './lineModel';

export interface DrawerRules {
  matches: RouteMatch[];
  additions: RuleSetEntry[];
}

function matchKey(m: RouteMatch) {
  if (m.kind === 'rule') return m.type + ':' + ruleValueKey(m.type, m.value);
  if (m.kind === 'ruleset') return 'rs:' + m.ruleSetId;
  return JSON.stringify(m);
}

/** Keep imports local until Done. Never register entries removed before commit. */
export function appendDrawerRule(state: DrawerRules, entries: RuleSetEntry[], input: string | RuleSetEntry, target: CompileTarget): DrawerRules {
  let additions = state.additions;
  let incoming: RouteMatch[];
  const parsed = typeof input === 'string' ? ruleSetFromUrl(input) : null;
  const candidate = typeof input !== 'string' ? input : parsed?.catalog ? catalogToRuleSetEntry(parsed.catalog) : parsed?.entry;
  if (candidate) {
    const all = [...entries, ...additions];
    const existing = all.find(r => r.id === candidate.id ||
      (r.shadowrocketUrl && r.shadowrocketUrl === candidate.shadowrocketUrl) ||
      (r.mihomo?.url && r.mihomo.url === candidate.mihomo?.url));
    const entry = existing ?? { ...candidate, name: dedupeName(candidate.name, all.map(r => r.name)) };
    if (target === 'shadowrocket' && !entry.shadowrocketUrl) throw Error('请选择 Shadowrocket 支持的规则集链接。');
    if (!existing) additions = [...additions, entry];
    incoming = [{ kind: 'ruleset', ruleSetId: entry.id }];
  } else {
    const batch = parseRuleBatch(String(input));
    if (batch.unknown.length || !batch.rules.length) throw Error('请输入域名、IP 或规则集链接，或点击在线查找。');
    incoming = batch.rules;
  }
  const keys = new Set(state.matches.map(matchKey));
  const fresh = incoming.filter(m => !keys.has(matchKey(m)));
  if (!fresh.length) throw Error('已添加这条规则。');
  return { matches: [...state.matches, ...fresh], additions };
}

export function drawerRuleDescription(m: RouteMatch, entries: RuleSetEntry[], target: CompileTarget, cache: TextCache) {
  if (m.kind === 'preset') return { text: m.preset === 'cn' ? '中国大陆' : '局域网' };
  if (m.kind === 'raw') return { text: m.line };
  if (m.kind === 'rule') return {
    text: ['DOMAIN-SUFFIX', 'IP-CIDR', 'IP-CIDR6'].includes(m.type) ? m.value : m.type + ' · ' + m.value,
    example: /^DOMAIN(-SUFFIX)?$/.test(m.type) ? m.value : undefined,
  };
  const rs = entries.find(r => r.id === m.ruleSetId);
  if (!rs) return { text: '规则集已移除' };
  const title = rs.name + ' 规则集';
  const spec = target === 'mihomo' ? rs.mihomo : undefined;
  if (spec?.format === 'mrs') return { text: title + ' · MRS' };
  const body = lookupCacheText(rs, target, cache);
  if (body === undefined) return { text: title + ' · 未下载' };
  const parsed = parseRuleSet(body, { target, format: spec?.format, behavior: spec?.behavior, url: spec?.url ?? rs.shadowrocketUrl });
  return {
    text: title + ' · ' + parsed.entries.length + ' 条',
    example: parsed.entries.find(r => r.supported && /^DOMAIN(-SUFFIX)?$/.test(r.type))?.value,
  };
}

export function drawerPreviewHost(examples: (string | undefined)[]) {
  return examples.find(host => host?.includes('.') && isValidDomain(host));
}

export function saveDrawerRoute(p: Project, routeId: string | null, name: string, state: DrawerRules, target: ExitRef, followDefault = false, note?: string) {
  const route = p.routes.find(r => r.id === routeId);
  if (routeId !== null && !route) return p;
  let next = p;
  for (const rs of state.additions) {
    if (state.matches.some(m => m.kind === 'ruleset' && m.ruleSetId === rs.id) && !next.settings.ruleSets.some(r => r.id === rs.id)) {
      next = upsertRuleSetEntry(next, rs);
    }
  }
  // With an unwrapped FINAL, referring to its current member would pin the
  // route to that member. Give followers one shared select to track changes.
  if (followDefault && (target.kind !== 'policy' || !defaultGroups(p).has(target.policyId))) {
    const line = getDefaultLine(p);
    const existing = p.policies.find(g => g.role === 'exit' && /^默认线路(?: \d+)?$/.test(g.name) &&
      !g.autoForRouteId && g.type === 'select' && g.members.length === 1 &&
      g.members[0].kind !== 'filter' && sameExitRef(g.members[0], line));
    if (!existing) next = addPolicy(next, { name: '默认线路', type: 'select', role: 'exit', members: [line] });
    target = { kind: 'policy', policyId: existing?.id ?? next.policies.at(-1)!.id };
  }
  const patch = {
    name: name.trim(), matches: state.matches,
    note: note === undefined ? route?.note : note.trim() || undefined,
  };
  if (!route) return addRoute(next, { ...patch, target, enabled: true });
  if (!sameExitRef(route.target, target)) next = setRouteExits(next, route.id, [target]);
  if (route.name === patch.name && route.matches === patch.matches && route.note === patch.note) return next;
  return updateRoute(next, route.id, patch);
}
