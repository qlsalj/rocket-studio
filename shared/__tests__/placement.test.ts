import { describe, expect, it } from 'vitest';
import { analyzeRoutes, type RuleSetContentMap } from '../analysis';
import { buildOverview } from '../analysis/overview';
import { formatPlacementSources, keepCanvasOrder, planRoutePlacement } from '../analysis/placement';
import { clearOverviewPositions } from '../model/layout';
import { createEmptyProject } from '../model/defaults';
import { parseRuleBatch } from '../model/ruleInput';
import type { Project, Route, RuleSetEntry } from '../model/types';

const big: RuleSetEntry = { id: 'rs-big', name: 'Big', shadowrocketUrl: 'https://example.com/big.list' };
const contents: RuleSetContentMap = {
  'rs-big': 'DOMAIN-SUFFIX,example.com\nDOMAIN-SUFFIX,example.net\nDOMAIN-KEYWORD,sample\n',
};

function project(routes: Route[]): Project {
  const p = createEmptyProject('Placement');
  p.settings.ruleSets = [big];
  p.routes = routes;
  return p;
}

const bigRoute: Route = {
  id: 'r-big',
  name: 'Big',
  matches: [{ kind: 'ruleset', ruleSetId: 'rs-big' }],
  target: { kind: 'builtin', name: 'PROXY' },
  enabled: true,
};

describe('planRoutePlacement', () => {
  it('moves a dead-on-arrival subset above the rule set that swallows it', () => {
    const subset: Route = {
      id: 'r-sub',
      name: 'Subset',
      matches: parseRuleBatch('img.example.com, api.example.net').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    const res = planRoutePlacement(project([bigRoute, subset]), 'r-sub', 'shadowrocket', contents);
    expect(res?.kind).toBe('auto');
    expect(res?.aboveRouteName).toBe('Big');
    expect(res?.project.routes.map((r) => r.id)).toEqual(['r-sub', 'r-big']);
  });

  it('only suggests the move when some of the rules still take effect', () => {
    const partial: Route = {
      id: 'r-part',
      name: 'Partial',
      matches: parseRuleBatch('img.example.com, other.org').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    const res = planRoutePlacement(project([bigRoute, partial]), 'r-part', 'shadowrocket', contents);
    expect(res?.kind).toBe('suggest');
    expect(res?.shadowedCount).toBe(1);
    expect(res?.project.routes.map((r) => r.id)).toEqual(['r-part', 'r-big']);
    // the same exit is harmless redundancy: nothing to suggest
    const same: Route = {
      ...partial,
      id: 'r-same',
      matches: parseRuleBatch('a.example.com').rules,
      target: bigRoute.target,
    };
    expect(planRoutePlacement(project([bigRoute, same]), 'r-same', 'shadowrocket', contents)).toBeNull();
  });

  it('attributes each earlier match to the warning source, ignoring other selectors with the same destination', () => {
    const rule = (name: string, domains: string, target = bigRoute.target): Route => ({
      id: name, name, enabled: true, matches: parseRuleBatch(domains).rules, target,
    });
    const p = project([
      rule('同线路', 'same.example.org, extra.org', { kind: 'policy', policyId: 'direct' }),
      rule('Netflix', 'nflx.example.org, netflix.com'),
      rule('ChatGPT 与 Claude', 'ai.example.org, claude.ai'),
      rule('Disney+', 'ai.example.org, same.example.org, nflx.example.org, disneyplus.com', { kind: 'builtin', name: 'DIRECT' }),
    ]);
    p.policies.push({ id: 'direct', name: '直连组', healthCheck: p.settings.defaultHealthCheck, role: 'exit', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    const plan = planRoutePlacement(p, 'Disney+', 'shadowrocket')!;
    expect(plan.kind).toBe('suggest');
    expect(plan.aboveRouteName).toBe('Netflix');
    expect(plan.shadowedCount).toBe(2);
    expect(formatPlacementSources(plan)).toBe('1 条被 Netflix 先命中，1 条被 ChatGPT 与 Claude 先命中');
    const warnings = analyzeRoutes(p, 'shadowrocket').issues.filter(i => i.code === 'RULE_SHADOWED' && i.severity === 'warning');
    expect(plan.shadowedBy).toEqual(expect.arrayContaining(warnings.map(i => ({
      routeId: i.byRouteId, name: i.byRouteName, count: i.fullCount,
    }))));
    p.routes.splice(1, 2);
    expect(planRoutePlacement(p, 'Disney+', 'shadowrocket')).toBeNull();
  });

  it('keeps a narrower exception above a broad rule set added later', () => {
    const narrow: Route = {
      id: 'r-narrow',
      name: 'Narrow',
      matches: parseRuleBatch('example.com').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    expect(planRoutePlacement(project([narrow, bigRoute]), 'r-big', 'shadowrocket', contents)).toBeNull();
  });

  it('reports what the suggested move takes from the route it jumps over', () => {
    const two: Route = {
      id: 'r-two',
      name: 'Two',
      matches: parseRuleBatch('example.com, other.org').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    const res = planRoutePlacement(project([bigRoute, two]), 'r-two', 'shadowrocket', contents);
    expect(res?.kind).toBe('suggest');
    expect(res?.takenCount).toBe(1);
  });

  it('leaves an unrelated route alone', () => {
    const other: Route = {
      id: 'r-other',
      name: 'Other',
      matches: parseRuleBatch('other.org, 10.0.0.0/8').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    expect(planRoutePlacement(project([bigRoute, other]), 'r-other', 'shadowrocket', contents)).toBeNull();
  });

  it('does nothing while the covering rule set has not been downloaded', () => {
    const subset: Route = {
      id: 'r-sub',
      name: 'Subset',
      matches: parseRuleBatch('img.example.com').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    expect(planRoutePlacement(project([bigRoute, subset]), 'r-sub', 'shadowrocket', {})).toBeNull();
  });

  it('moves the rule, not the cards: the exit column keeps its order until 自动排版', () => {
    const subset: Route = {
      id: 'r-sub',
      name: 'Subset',
      matches: parseRuleBatch('img.example.com').rules,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    };
    const before = project([bigRoute, subset]);
    const order = (p: Project) => buildOverview(p).exits.map((e) => e.card.key);
    const plan = planRoutePlacement(before, 'r-sub', 'shadowrocket', contents)!;
    expect(order(plan.project)).not.toEqual(order(before)); // DIRECT would jump above PROXY
    const kept = keepCanvasOrder(before, plan.project);
    expect(kept.routes.map((r) => r.id)).toEqual(['r-sub', 'r-big']);
    expect(order(kept)).toEqual(order(before));
    expect(order(clearOverviewPositions(kept))).toEqual(order(plan.project));
  });
});
