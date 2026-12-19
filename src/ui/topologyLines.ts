import type { RowLink } from './landingRows';

export type TopologyLineKind = 'filter' | 'front' | 'chain' | 'main' | 'optional' | 'direct' | 'reject';

interface TopologyLineStyle {
  stroke: string;
  strokeWidth: number;
  strokeDasharray?: string;
  strokeLinecap?: 'round';
  opacity?: number;
}

// These defaults also draw the legend. Project and single-edge preferences
// are applied later, per property, by RoutedEdge.
export const topologyLineStyles: Record<TopologyLineKind, TopologyLineStyle> = {
  filter: { stroke: 'color-mix(in srgb, var(--text-weak) 65%, transparent)', strokeWidth: 1.2 },
  front: { stroke: 'var(--line-teal)', strokeWidth: 2 },
  chain: { stroke: 'var(--line-teal)', strokeWidth: 2, strokeDasharray: '0.1 5', strokeLinecap: 'round' },
  main: { stroke: 'var(--line-purple)', strokeWidth: 2.8 },
  optional: { stroke: 'var(--text-muted)', strokeWidth: 1.5, opacity: 0.52, strokeDasharray: '0.1 4', strokeLinecap: 'round' },
  direct: { stroke: 'var(--line-teal)', strokeWidth: 1.8, strokeDasharray: '7 5' },
  reject: { stroke: 'var(--danger)', strokeWidth: 1.8, strokeDasharray: '7 5' },
};

// "to" supplies "from". A folded VPS row has a subscription key but still
// represents a chain, so classify the row endpoints before subscription keys.
export function overviewLineKind(link: RowLink): TopologyLineKind {
  const { kind, from, to, row, outRow } = link;
  if (kind === 'optional') return 'optional';
  if (kind === 'reject' || to === 'builtin:REJECT') return 'reject';
  if (kind === 'direct' || to === 'builtin:DIRECT') return 'direct';
  if (row?.side === 'in' || (from.startsWith('chain:') && !row)) {
    if (outRow != null || to.startsWith('chain:')) return 'chain';
    return 'front';
  }
  if (kind === 'node' || (to.startsWith('sub:') && !row)) return 'filter';
  return 'main';
}

export function topologyLineStyle(lineKind: TopologyLineKind, backup = false): TopologyLineStyle {
  const style = topologyLineStyles[lineKind];
  // Fade only the default color so explicit line colors still take precedence.
  return lineKind === 'main' && backup
    ? { ...style, stroke: `color-mix(in srgb, ${style.stroke} 55%, transparent)` }
    : style;
}
