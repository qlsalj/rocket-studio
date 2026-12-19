import { generateUuid, nameForRuleGroup } from '../model/defaults';
import { describeRuleSets, domainRuns, ruleSetNames } from '../model/routeNames';
import type { ExitRef, Route, RouteMatch, RuleSetEntry } from '../model/types';

export interface ParsedRuleItem {
  targetName: string;
  match: RouteMatch;
  routeNameHint?: string;
  commentTitle?: string;
}

/** Keep original order, comment boundaries and presets. Unknown rule sets stand alone. */
export function groupImportedRules(
  items: ParsedRuleItem[], ruleSets: RuleSetEntry[], resolve: (name: string) => ExitRef,
): Route[] {
  const names = ruleSetNames(ruleSets);
  const routes: Route[] = [];
  function compatible(a: RouteMatch, b: RouteMatch) {
    if (a.kind === 'preset' || b.kind === 'preset') return false;
    if (a.kind !== 'ruleset' && b.kind !== 'ruleset') return true;
    if (a.kind !== 'ruleset' || b.kind !== 'ruleset') return false;
    const category = names.get(a.ruleSetId)?.category;
    return Boolean(category && category === names.get(b.ruleSetId)?.category);
  }
  for (let i = 0; i < items.length;) {
    const first = items[i++];
    const matches = [first.match];
    while (i < items.length && !items[i].commentTitle && first.targetName === items[i].targetName &&
      compatible(first.match, items[i].match)) {
      matches.push(items[i++].match);
    }
    const name = describeRuleSets(matches, names)?.suggestedName || first.commentTitle ||
      first.routeNameHint || nameForRuleGroup(matches) || '自定义规则';
    routes.push({ id: generateUuid(), name, matches, target: resolve(first.targetName), enabled: true });
  }
  return routes;
}

/** Run after exception inference, preserving named blocks and multi-domain exceptions. */
export function groupImportedDomains(routes: Route[]): Route[] {
  return routes.flatMap(route => {
    if (route.exceptionOf || route.name !== nameForRuleGroup(route.matches)) return [route];
    const runs = domainRuns(route.matches);
    if (!runs.length) return [route];
    return runs.map((run, i) => ({ ...route, ...run, id: i === 0 ? route.id : generateUuid() }));
  });
}
