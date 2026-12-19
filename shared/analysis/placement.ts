import { setOverviewExitOrder } from '../model/layout';
import { reorderRoutes } from '../model/ops';
import type { CompileTarget, Project } from '../model/types';
import { analyzeRoutes, type AnalysisIssue, type RuleSetContentMap } from './index';
import { buildOverview } from './overview';

/**
 * A move the app makes on its own changes rule order only, never where cards sit on the overview:
 * exit cards are stacked in rule order, so freeze their current order when the move would change it.
 */
export function keepCanvasOrder(before: Project, after: Project): Project {
  const was = buildOverview(before, { defaultFlow: true }).exits.map((e) => e.card.key);
  const now = buildOverview(after, { defaultFlow: true }).exits.map((e) => e.card.key);
  if (was.length === now.length && was.every((k, i) => k === now[i])) return after;
  return setOverviewExitOrder(after, was);
}

export interface PlacementPlan {
  /**
   * auto: every rule of the route is caught earlier by a route with another exit, so it can never take
   * effect where it is: moving it is simply what the user meant.
   * suggest: only some of its rules are caught that way; moving is offered, not done.
   */
  kind: 'auto' | 'suggest';
  /** The project with the route moved above the earliest such route. */
  project: Project;
  aboveRouteId: string;
  aboveRouteName: string;
  /** How many of its rules are caught earlier. */
  shadowedCount: number;
  /** One entry per conflicting source, in route order. The move anchor is only the first of these. */
  shadowedBy: { routeId: string; name: string; count: number }[];
  /** After the move: how many rules of the routes it jumped over it now catches first. */
  takenCount: number;
}

export function formatPlacementSources(plan: PlacementPlan): string {
  return plan.shadowedBy.map(source => `${source.count} 条被 ${source.name} 先命中`).join('，');
}

// Same-default and accepted overlaps are informational in diagnostics and need no move.
function changesDestination(issue: AnalysisIssue) {
  return issue.code === 'RULE_SHADOWED' && issue.severity === 'warning' && !issue.accepted;
}

/**
 * Where a route that was just added should sit (DESIGN 13.5). Returns null when nothing earlier
 * takes its traffic to another exit (including when the covering rule sets are not downloaded:
 * the analysis cannot see into them), when moving would not help, and when the routes above are
 * narrower exceptions that the move would leave dead.
 */
export function planRoutePlacement(
  project: Project,
  routeId: string,
  target: CompileTarget,
  contents: RuleSetContentMap = {},
): PlacementPlan | null {
  const before = analyzeRoutes(project, target, contents, { recordEntryStatuses: false });
  const shadowing = before.issues.filter(
    (i) => changesDestination(i) && i.ref?.id === routeId && i.byRouteId,
  );
  if (shadowing.length === 0) return null;
  const unreachable = before.issues.some((i) => i.code === 'ROUTE_UNREACHABLE' && i.ref?.id === routeId);

  const bySource = new Map(shadowing.map(i => [i.byRouteId, i.fullCount ?? 0]));
  const shadowedBy = project.routes.filter(r => bySource.has(r.id))
    .map(r => ({ routeId: r.id, name: r.name, count: bySource.get(r.id)! }));
  const from = project.routes.findIndex((r) => r.id === routeId);
  const to = project.routes.findIndex((r) => bySource.has(r.id));
  if (from < 0 || to < 0 || to >= from) return null;

  const moved = reorderRoutes(project, from, to);
  if (moved === project) return null;
  const after = analyzeRoutes(moved, target, contents, { recordEntryStatuses: false });
  if (unreachable && after.issues.some((i) => i.code === 'ROUTE_UNREACHABLE' && i.ref?.id === routeId)) return null;
  // A narrower route above a broad one is an exception on purpose (twimg.com above the whole Twitter
  // list): if moving the new route up would leave such a route dead, the current order is the right one.
  const jumped = new Set(project.routes.slice(to, from).map((r) => r.id));
  if (!unreachable && after.issues.some((i) => i.code === 'ROUTE_UNREACHABLE' && jumped.has(i.ref?.id ?? ''))) {
    return null;
  }
  const takenCount = after.issues
    .filter((i) => changesDestination(i) && i.byRouteId === routeId && jumped.has(i.ref?.id ?? ''))
    .reduce((n, i) => n + (i.fullCount ?? 0), 0);

  const above = project.routes[to];
  return {
    kind: unreachable ? 'auto' : 'suggest',
    project: moved,
    aboveRouteId: above.id,
    aboveRouteName: above.name,
    shadowedBy,
    shadowedCount: shadowedBy.reduce((n, source) => n + source.count, 0),
    takenCount,
  };
}
