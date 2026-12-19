// Pieces shared by the topology overview and the detailed topology canvas.
import React, { memo, useId, useMemo } from 'react';
import {
  BaseEdge,
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
  useInternalNodes,
  useNodes,
  type EdgeProps,
} from '@xyflow/react';
import { matchNodesByFilter } from '../../shared/compile/filters';
import type { Policy, Project } from '../../shared/model/types';
import { lineKey, resolveLineStyle } from './edgeAppearance';
import { useLineStyles } from './LineStylePanel';
import { routeEdgePath, type Rect } from './edgeRouting';

/** Human summary of what a policy contains, e.g. "2 个节点" or "2 个节点 + 1 个组" (filters count their cached matches). */
export function summarizePolicyMembers(project: Project, p: Policy): string {
  let nodes = 0;
  let groups = 0;
  let chains = 0;
  for (const m of p.members) {
    if (m.kind === 'filter') {
      const cached = project.subscriptions
        .filter((sub) => m.filter.subscriptionIds.includes(sub.id))
        .flatMap((sub) => sub.cache?.nodes ?? []);
      nodes += matchNodesByFilter(cached, m.filter).length;
    } else if (m.kind === 'node') {
      nodes += 1;
    } else if (m.kind === 'policy') groups += 1;
    else if (m.kind === 'chain') chains += 1;
  }
  const parts: string[] = [];
  if (nodes > 0 || groups + chains === 0) parts.push(`${nodes} 个节点`);
  if (groups > 0) parts.push(`${groups} 个组`);
  if (chains > 0) parts.push(`${chains} 条线路`);
  return parts.join(' + ');
}

// Auto routing keeps clear of cards. Other shapes are explicit visual overrides.
export const RoutedEdge: React.FC<EdgeProps> = memo((props) => {
  const { source, target, sourceX, sourceY, targetX, targetY } = props;
  const { settings, editing } = useLineStyles();
  const id = lineKey(props);
  const { style, shape } = resolveLineStyle(props.style, settings, id);
  const markerId = useId();
  const nodes = useNodes();
  const idsKey = nodes.map((n) => n.id).join('\n');
  const ids = useMemo(() => (idsKey ? idsKey.split('\n') : []), [idsKey]);
  const internals = useInternalNodes(ids);
  const obstacles = useMemo<Rect[]>(
    () =>
      internals
        .filter(
          (n) => n.id !== source && n.id !== target && !n.hidden && n.measured.width && n.measured.height,
        )
        .map((n) => ({
          x: n.internals.positionAbsolute.x,
          y: n.internals.positionAbsolute.y,
          w: n.measured.width!,
          h: n.measured.height!,
        })),
    [internals, source, target],
  );
  const { sourcePosition, targetPosition } = props;
  const lanes = props.data?.lanes instanceof Map ? props.data.lanes : undefined;
  const { path, labelX, labelY } = useMemo(() => {
    const ends = { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition };
    const points =
      shape === 'curve'
        ? getBezierPath(ends)
        : shape === 'step'
          ? getSmoothStepPath(ends)
          : shape === 'straight'
            ? getStraightPath(ends)
            : null;
    if (points) return { path: points[0], labelX: points[1], labelY: points[2] };
    return routeEdgePath({ x: sourceX, y: sourceY }, { x: targetX, y: targetY }, obstacles, lanes);
  }, [shape, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, obstacles, lanes]);
  return (
    <g className="topology-line" data-editing={editing === id ? '' : undefined}>
      {props.markerEnd && (
        <defs>
          <marker
            id={markerId}
            orient="auto"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerUnits="userSpaceOnUse"
            markerWidth="10"
            markerHeight="10"
          >
            <path className="topology-arrow" d="M0 0 L10 5 L0 10 Z" fill={style.stroke} />
          </marker>
        </defs>
      )}
      <path d={path} className="topology-halo" style={{ stroke: style.stroke }} pointerEvents="none" fill="none" />
      <BaseEdge
        id={props.id}
        path={path}
        markerEnd={props.markerEnd ? `url(#${markerId})` : undefined}
        style={style}
        label={props.label}
        labelX={labelX}
        labelY={labelY}
        labelStyle={props.labelStyle}
        labelShowBg={props.labelShowBg}
        labelBgStyle={props.labelBgStyle}
        labelBgPadding={props.labelBgPadding}
        labelBgBorderRadius={props.labelBgBorderRadius}
        interactionWidth={props.interactionWidth ?? 20}
      />
    </g>
  );
});

export const EDGE_TYPES = { default: RoutedEdge };
