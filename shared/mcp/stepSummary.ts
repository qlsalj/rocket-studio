import { matchNodesByFilter } from '../compile/filters';
import { LANDING_FRONT_REGIONS } from '../model/landingSetup';
import { safeNote } from '../model/note';
import { exceptionLabel } from '../model/routeException';
import type { Chain, ExitRef, NodeFilter, Policy, PolicyType, Project, Route } from '../model/types';
import { inferRegionFromNodeName } from '../shadowrocket-spec';
import { displayStep } from './changes';
import { exitLabel } from './resolve';

const mode: Record<PolicyType, string> = {
  select: '手动选择',
  'url-test': '自动选最快',
  fallback: '按顺序切换可用线路',
  'load-balance': '分摊流量',
  random: '随机选择',
};

function plain(value: string, fallback = '自定义条件') {
  if (!safeNote(value) || /[\\^$]|\(\?|\.\*|\[\^/.test(value)) return fallback;
  // Provider labels often append the transport after a separator. It is not
  // part of the route's purpose and remains available in the full node name.
  return displayStep(value.replace(/\s*[|｜]\s*(?:ssr?|shadowsocks|reality|trojan|vmess|vless|tuic|hysteria2?)$/i, '').trim() || value);
}

export function flowLabel(project: Project, ref: ExitRef, change = false) {
  if (ref.kind === 'builtin' && ref.name !== 'PROXY') {
    return (change ? '改为' : '') + (ref.name === 'DIRECT' ? '直连' : '拦截');
  }
  return (change ? '改走' : '走') + '「' + plain(exitLabel(project, ref), '所选线路') + '」';
}

function filterStep(project: Project, filter: NodeFilter) {
  const subs = project.subscriptions.filter(s => filter.subscriptionIds.includes(s.id));
  const matches = matchNodesByFilter(subs.flatMap(s => s.cache?.nodes ?? []), filter);
  const regions = new Set(matches.map(n => inferRegionFromNodeName(n.name)));
  const region = regions.size === 1 ? LANDING_FRONT_REGIONS.find(r => regions.has(r.code))?.label : '';
  const count = subs.length === 2 ? '两' : subs.length;
  const source = subs.length === 1 ? '「' + plain(subs[0].name, '订阅') + '」'
    : subs.every(s => s.kind === 'airport') ? count + '家机场' : count + '份订阅';
  const details = ['订阅 · ' + subs.map(s => plain(s.name, '已选订阅')).join('、')];
  const keywords = (list: string[]) => list.map(k => plain(k)).join('、');
  if (filter.includeRegex) details.push('按自定义条件筛选节点');
  else for (const group of filter.keywordGroups) {
    if (group.length) details.push('包含 · ' + keywords(group));
  }
  if (filter.excludeRegex) details.push('按自定义条件排除节点');
  else if (filter.excludeKeywords.length) details.push('排除 · ' + keywords(filter.excludeKeywords));
  const high = filter.excludeRegex ? [] : filter.excludeKeywords.filter(k =>
    /^\d+(?:\.\d+)?(?:[x×]|倍)$/i.test(k) && parseFloat(k) > 1);
  const text = subs.every(s => s.cache)
    ? '从' + source + '选出 ' + matches.length + ' 个' + (region ?? '') + '节点'
    : '从' + source + '筛选节点';
  return { text: text + (high.length ? '，排除 ' + high.join('、') + ' 高倍率' : ''), details };
}

// Human descriptions use the resolved model. Raw member syntax remains in the
// machine-readable result and is never interpolated into the activity card.
// Report indirect replacements too (for example, deleting the current first
// member of several manual groups in one operation).
export function manualDefaultChanges(before: Project, after: Project): string[] {
  if (before.policies === after.policies) return [];
  const previous = new Map(before.policies.map(g => [g.id, g]));
  function label(p: Project, g: Policy) {
    const m = g.members[0];
    if (!m) return '未设置';
    if (m.kind !== 'filter') return plain(exitLabel(p, m), '所选成员');
    const names = m.filter.subscriptionIds.flatMap(id => {
      const sub = p.subscriptions.find(s => s.id === id);
      return sub ? [plain(sub.name, '订阅')] : [];
    });
    const nodes = m.filter.subscriptionIds.flatMap(id =>
      p.subscriptions.find(s => s.id === id)?.cache?.nodes ?? []);
    const node = matchNodesByFilter(nodes, m.filter)[0];
    return names.join('、') + (node ? '的「' + plain(node.name, '首个节点') + '」' : '的筛选结果');
  }
  const changes: string[] = [];
  for (const g of after.policies) {
    const prev = previous.get(g.id);
    if (g.type !== 'select' || !prev || prev.type !== 'select' || prev.members[0] === g.members[0]) continue;
    const a = label(before, prev);
    const b = label(after, g);
    if (a !== b) changes.push(`「${plain(g.name, '手动线路')}」默认项由 ${a} 改为 ${b}`);
  }
  return changes;
}

export function policyStep(project: Project, policy: Policy, previous?: Policy) {
  const parts: string[] = [];
  const details: string[] = [];
  const names: string[] = [];
  for (const m of policy.members) {
    if (m.kind === 'filter') {
      const filter = filterStep(project, m.filter);
      parts.push(filter.text);
      details.push(...filter.details);
    } else names.push(plain(exitLabel(project, m), '所选成员'));
  }
  if (names.length) {
    const shown = names.slice(0, 3).join('、') + (names.length > 3 ? ' 等 ' + names.length + ' 项' : '');
    parts.push((parts.length ? '另有' : '') + shown);
    if (names.length > 3) details.push('成员 · ' + names.join('、'));
  }
  const renamed = previous && previous.name !== policy.name;
  if (renamed) parts.unshift('改名为「' + plain(policy.name, '新线路') + '」');
  parts.push(mode[policy.type]);
  const check = policy.healthCheck;
  if (previous && previous.healthCheck !== check) {
    const old = previous.healthCheck;
    if (check.url !== old.url) parts.push('更新检测地址');
    if (check.intervalSec !== old.intervalSec) parts.push('每 ' + check.intervalSec + ' 秒检测一次');
    if (check.timeoutMs !== old.timeoutMs) parts.push('超时设为 ' + check.timeoutMs + ' 毫秒');
    if (check.toleranceMs !== old.toleranceMs) parts.push('切换容差设为 ' + check.toleranceMs + ' 毫秒');
  }
  const subject = '线路「' + plain(previous?.name ?? policy.name, '所选线路') + '」';
  return { summary: (previous ? '修改' : '新建') + subject + '：' + parts.join('，'), details };
}

export function chainStep(project: Project, chain: Chain, previous?: Chain) {
  const landing = plain(exitLabel(project, { kind: 'node', node: chain.landing }), '落地节点');
  const via = chain.via.kind === 'builtin' && chain.via.name === 'DIRECT'
    ? '直连' : '经「' + plain(exitLabel(project, chain.via), '前置线路') + '」访问';
  const rename = previous && previous.name !== chain.name ? '改名为「' + plain(chain.name) + '」，' : '';
  return (previous ? '修改' : '新建') + '链路「' + plain(previous?.name ?? chain.name) + '」：'
    + rename + via + '「' + landing + '」';
}

export function routeStep(project: Project, route: Route, changes?: string[]) {
  const parent = project.routes.find(r => r.id === route.exceptionOf);
  const exception = exceptionLabel(route, parent);
  const detail = exception?.fullName.slice(exception.displayName.length + 1);
  const subject = parent
    ? '「' + plain(parent.name) + '」的例外' + (detail ? '「' + plain(detail) + '」' : '')
    : '分流「' + plain(route.name, '所选规则') + '」';
  return (changes ? '修改' : '新建') + subject + '：'
    + (changes ? changes.join('，') : flowLabel(project, route.target));
}
