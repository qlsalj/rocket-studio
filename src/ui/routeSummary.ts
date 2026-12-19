import type { Route } from '@shared/model/types';

/** Count configured routes, not rendered rows, match clauses or the FINAL fallback. */
export function routeSummary(routes: readonly Pick<Route, 'exceptionOf'>[]): string {
  const exceptions = routes.filter(r => r.exceptionOf).length;
  return `${routes.length - exceptions} 条分流` + (exceptions ? ` · ${exceptions} 个例外` : '');
}
