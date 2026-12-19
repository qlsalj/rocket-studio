import type { RowLink } from './landingRows';

/**
 * Show the selected group's alternatives, including the upstream supply of an
 * otherwise idle automatic group. A folded chain continues only on its own
 * landing row. A nested select keeps its own alternatives collapsed.
 */
export function visibleFlowLinks(links: RowLink[], roots: string[], options: ReadonlyMap<string, string>): RowLink[] {
  const optional = new Map<string, RowLink[]>();
  for (const l of links) {
    if (l.kind !== 'optional') continue;
    const bucket = optional.get(l.from) ?? [];
    bucket.push(l);
    optional.set(l.from, bucket);
  }
  const shown = new Set<RowLink>();
  const visit = (key: string, row?: number) => {
    for (const link of optional.get(key) ?? []) {
      const input = link.row?.side === 'in' ? link.row.index : undefined;
      if (input !== row || shown.has(link)) continue;
      shown.add(link);
      if (!options.has(link.to)) visit(link.to, link.row?.side === 'out' ? link.row.index : link.outRow);
    }
  };
  for (const root of roots) visit(root);
  return links.filter(l => l.kind !== 'optional' || shown.has(l));
}
