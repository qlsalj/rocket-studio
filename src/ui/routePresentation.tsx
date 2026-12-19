import React from 'react';
import {
  Asterisk, FileCode2, Globe2, KeyRound, Layers, ListFilter, Network, SlidersHorizontal, TextSearch, type LucideIcon,
} from 'lucide-react';
import { matchKindLabel } from '@shared/analysis/overview';
import { exceptionLabel } from '@shared/model/routeException';
import type { Project, Route } from '@shared/model/types';
import { lineLabel, ruleLabel } from './lineModel';

const icons: Record<string, LucideIcon> = {
  混合: Layers, 后缀: TextSearch, 域名: Globe2, 关键词: KeyRound, 预设: SlidersHorizontal,
  规则集: FileCode2, IP: Network, 通配: Asterisk,
};

export function RouteKindIcon({ kind, size = 12 }: { kind: string; size?: number }) {
  const Icon = icons[kind] ?? ListFilter;
  return <Icon aria-hidden="true" size={size} className="shrink-0 text-[var(--text-muted)]" />;
}

export function routePresentation(project: Project, route: Route, parent?: Route, parentProject = project) {
  const exception = exceptionLabel(route, parent);
  const groups = new Map<string, string[]>();
  for (const m of route.matches) {
    const kind = matchKindLabel(m);
    const values = groups.get(kind) ?? [];
    values.push(ruleLabel(project, m));
    groups.set(kind, values);
  }
  const lines = Array.from(groups, ([kind, values]) => kind + '：' + values.join('、'));
  if (parent && exception) {
    const domains = route.matches.every(m => m.kind === 'rule' && m.type.startsWith('DOMAIN'));
    const subject = domains ? (route.matches.length === 1 ? '这个域名' : '这几个域名') : '这些规则';
    const exit = lineLabel(parentProject, parent.target);
    const remainder = parent.target.kind === 'builtin' && parent.target.name !== 'PROXY'
      ? '仍' + exit : '仍走 ' + exit;
    if (!route.enabled) lines.unshift('这条例外已停用');
    else if (!parent.enabled) lines.unshift('父分流「' + parent.name + '」已停用');
    else lines.unshift(subject + '先单独处理，其余 ' + parent.name + ' 流量' + remainder);
  }
  return {
    displayName: exception?.displayName ?? route.name,
    fullName: exception?.fullName ?? route.name,
    tooltip: lines.join('\n'),
  };
}
