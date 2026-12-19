import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { routeSummary } from '../routeSummary';
import { CommandPalette } from '../CommandPalette';
import { LineRoutes } from '../LineRoutes';

describe('project route totals', () => {
  it('keeps disabled routes, counts each exception once and excludes the default fallback', () => {
    const project = createEmptyProject();
    expect(routeSummary(project.routes)).toBe('0 条分流');
    project.routes = Array.from({ length: 10 }, (_, i) => ({
      id: 'r' + i, name: 'rule' + i, target: project.final, enabled: i !== 0, matches: [],
    }));
    expect(routeSummary(project.routes)).toBe('10 条分流');
    project.routes.push(...['a', 'b'].map(id => ({
      ...project.routes[1], exceptionOf: 'r1', id,
      matches: ['a.example', 'b.example'].map(value => ({ kind: 'rule', type: 'DOMAIN', value } as const)),
    })));
    const text = '10 条分流 · 2 个例外';
    expect(routeSummary(project.routes)).toBe(text);
    const noop = () => {};
    const palette = renderToStaticMarkup(<CommandPalette title="命令面板" items={[]} project={project} onClose={noop} />);
    expect(palette).toContain(text);
    for (const draft of [false, true]) {
      const table = renderToStaticMarkup(<LineRoutes project={project} main={project} draft={draft} onEdit={noop}
        onSelect={noop} onChange={noop} onCloseSearch={noop} />);
      expect(table).toContain('<h2>' + text);
    }
  });
});
