import { describe, expect, it } from 'vitest';
import type { ShadowedRuleMatch } from '@shared/types';
import { splitSameRouteHits } from '../testerShadow';

const hit = (ruleIndex: number, policy: string): ShadowedRuleMatch => ({
  ruleId: `r${ruleIndex}`,
  ruleIndex,
  ruleSummary: `RULE-SET #${ruleIndex}`,
  policy,
});
const routeOf = (i: number) => ({ 1: 'ai', 2: 'ai', 3: 'ai', 4: 'other' })[i as 1 | 2 | 3 | 4];

describe('rule tester: same-route repeat hits', () => {
  it('a repeat hit in the winning route with the same policy is a note', () => {
    const { sameRouteHits, otherShadowed } = splitSameRouteHits([hit(2, '美国 出口'), hit(4, 'DIRECT')], routeOf, 'ai', '美国 出口');
    expect(sameRouteHits.map((h) => h.ruleIndex)).toEqual([2]);
    expect(otherShadowed.map((h) => h.ruleIndex)).toEqual([4]);
  });

  it('a raw rule in the same route that names another policy is still 被遮蔽', () => {
    const { sameRouteHits, otherShadowed } = splitSameRouteHits([hit(3, 'DIRECT')], routeOf, 'ai', 'PROXY');
    expect(sameRouteHits).toEqual([]);
    expect(otherShadowed.map((h) => h.ruleIndex)).toEqual([3]);
  });

  it('with no winning route (FINAL), everything stays 被遮蔽', () => {
    const all = [hit(2, 'PROXY')];
    expect(splitSameRouteHits(all, routeOf, undefined, 'PROXY').otherShadowed).toEqual(all);
  });
});
