// Rule tester: of the lower rules that also match, which ones change nothing.
// A hit inside the winning route that sends traffic to the same policy only repeats the result
// (e.g. two rule sets of one AI route both list chatgpt.com). It is a note, not 「被遮蔽」.
// A raw rule line inside a route can name its own policy, so the policy is compared too.

import type { ShadowedRuleMatch } from '@shared/types';

export function splitSameRouteHits(
  shadowed: ShadowedRuleMatch[],
  routeIdOfRule: (ruleIndex: number) => string | undefined,
  winnerRouteId: string | undefined,
  winnerPolicy: string | undefined,
): { sameRouteHits: ShadowedRuleMatch[]; otherShadowed: ShadowedRuleMatch[] } {
  const policy = winnerPolicy?.trim().toUpperCase();
  if (!winnerRouteId || !policy) return { sameRouteHits: [], otherShadowed: shadowed };
  const same = shadowed.filter(
    (sh) => routeIdOfRule(sh.ruleIndex) === winnerRouteId && sh.policy.trim().toUpperCase() === policy,
  );
  return { sameRouteHits: same, otherShadowed: shadowed.filter((sh) => !same.includes(sh)) };
}
