import type { Project, Route, RouteMatch } from '../model/types';
import { defaultExitResolver, sameExitRef } from '../model/defaultExit';
import { deleteRoute, updateRoute } from '../model/ops';
import type { AnalysisResult } from './index';

export interface ExceptionCoverage {
  exception: Route;
  id: string;
  name: string;
  partial: boolean;
  rules: RouteMatch[];
}

/** Use the same winning matches as diagnostics. A missing list or a single covered
 * domain must never make a partly effective exception look entirely redundant. */
export function coveredExceptions(project: Project, analysis?: AnalysisResult | null) {
  const result = new Map<string, ExceptionCoverage>();
  const positions = new Map(project.routes.map((r, i) => [r.id, i]));
  for (const pair of analysis?.overlaps ?? []) {
    if (!(pair.fullCount || pair.partialCount) || !pair.sameDefault) continue;
    const from = positions.get(pair.lowerRouteId);
    const to = positions.get(pair.earlierRouteId);
    if (from === undefined || to === undefined || to >= from) continue;
    const route = project.routes[from];
    const earlier = project.routes[to];
    if (!route.enabled || !route.exceptionOf || !earlier.enabled) continue;
    const previous = result.get(route.id);
    if (!previous || to < positions.get(previous.id)!) {
      result.set(route.id, {
        exception: route, id: earlier.id, name: earlier.name, partial: !pair.coversEntireException,
        rules: pair.coveredExceptionRules ?? [],
      });
    }
  }
  return result;
}

/** A partial overlap never authorizes deleting the exception or cutting a rule set apart. */
export function removeCoveredException(project: Project, coverage: ExceptionCoverage): Project {
  // Recheck the confirmed snapshot. Draft application can recreate equivalent route objects.
  const id = coverage.exception.id;
  const from = project.routes.findIndex(r => r.id === id);
  const to = project.routes.findIndex(r => r.id === coverage.id);
  if (to < 0 || from <= to) return project;
  const route = project.routes[from];
  const earlier = project.routes[to];
  const resolve = defaultExitResolver(project);
  if (!route.exceptionOf || !route.enabled || !earlier.enabled ||
      !sameExitRef(resolve(route.target), resolve(earlier.target)) ||
      JSON.stringify(route.matches) !== JSON.stringify(coverage.exception.matches)) return project;
  if (!coverage.partial) return deleteRoute(project, id).project;
  const covered = new Set(coverage.rules.map(rule => JSON.stringify(rule)));
  const matches = route.matches.filter(m => m.kind !== 'rule' || !covered.has(JSON.stringify(m)));
  if (!matches.length || matches.length === route.matches.length) return project;
  return updateRoute(project, id, { matches });
}

/** Keep the parent in place. Only this exception should gain priority. */
export function promoteException(project: Project, id: string, beforeId: string): Project {
  const from = project.routes.findIndex(r => r.id === id && r.exceptionOf);
  const to = project.routes.findIndex(r => r.id === beforeId);
  if (to < 0 || from <= to) return project;
  const next = updateRoute(project, id, { priorityBeforeId: beforeId });
  const [exception] = next.routes.splice(from, 1);
  next.routes.splice(to, 0, exception);
  return next;
}
