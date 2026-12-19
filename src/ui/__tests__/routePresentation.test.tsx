import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addPolicy } from '@shared/model/ops';
import type { Route } from '@shared/model/types';
import { LineRoutes } from '../LineRoutes';
import { RouteDrawer } from '../RouteDrawer';
import { lineRows } from '../lineModel';
import { RouteKindIcon, routePresentation } from '../routePresentation';

function fixture() {
  const direct = { kind: 'builtin', name: 'DIRECT' } as const;
  const fallback = { kind: 'builtin', name: 'PROXY' } as const;
  const project = addPolicy(createEmptyProject(), {
    id: 'hk', name: '香港自动', type: 'select', members: [fallback],
  });
  project.final = fallback;
  const parent: Route = { id: 'steam', name: 'Steam', target: { kind: 'policy', policyId: 'hk' }, enabled: true,
    matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'steam.example' }] };
  const child: Route = { id: 'download', name: 'Steam 下载直连', target: direct, exceptionOf: parent.id, enabled: true,
    matches: ['one.example', 'two.example'].map(value => ({ kind: 'rule', type: 'DOMAIN-SUFFIX', value })) };
  project.routes = [child, { ...parent, id: 'other', name: 'Other' }, parent];
  return { project, parent, child };
}

describe('route display labels', () => {
  it('describes the parent path, omits the repeated parent prefix and lists actual rule contents', () => {
    const { project, parent, child } = fixture();
    expect(routePresentation(project, child, parent)).toEqual({
      fullName: 'Steam 的例外：下载直连', displayName: 'Steam 的例外',
      tooltip: '这几个域名先单独处理，其余 Steam 流量仍走 香港自动\n后缀：one.example、two.example',
    });
    for (const [name, fullName] of [
      ['Steam 的例外：下载直连', 'Steam 的例外：下载直连'], ['Steam 例外', 'Steam 的例外'],
      ['SteamDB', 'Steam 的例外：SteamDB'], ['白名单', 'Steam 的例外：白名单'],
    ]) expect(routePresentation(project, { ...child, name }, parent).fullName).toBe(fullName);
    expect(routePresentation(project, child).fullName).toBe(child.name);
    const mixed = { ...parent, matches: [...parent.matches, { kind: 'preset', preset: 'lan' } as const] };
    expect(routePresentation(project, mixed).tooltip).toBe('后缀：steam.example\n预设：局域网');
    const icon = renderToStaticMarkup(<RouteKindIcon kind="混合" />);
    expect(icon).toContain('<svg');
    expect(icon).not.toContain('混合');
  });

  it('keeps siblings just above an uncollapsed parent without changing rule order or editing the stored name', () => {
    const { project, parent, child } = fixture();
    project.routes.push({ ...child, id: 'download2', name: '下载2' });
    const original = structuredClone(project);
    const { rows } = lineRows(project, project, false);
    expect(rows.map(r => r.route.id)).toEqual(['other', 'download', 'download2', 'steam']);
    expect(rows.find(r => r.route.id === parent.id)?.merge).toBe(false);
    const noop = () => {};
    const table = renderToStaticMarkup(<LineRoutes project={project} main={project} draft={false} onEdit={noop}
      onSelect={noop} onChange={noop} onCloseSearch={noop} />);
    expect(table.match(/<tr class="line-nested">/g)).toHaveLength(2);
    expect(table).toMatch(/>Steam 的例外<\/button>.*>Steam<\/button>/s);
    const drawer = renderToStaticMarkup(<RouteDrawer project={project} routeId={child.id} cache={{}}
      target="shadowrocket" onChange={noop} onClose={noop} onAdvanced={noop} />);
    expect(drawer).toContain('>Steam 的例外</h2>');
    expect(drawer).toContain('value="Steam 下载直连"');
    expect(project).toEqual(original);
  });
});
