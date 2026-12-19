import { describe, expect, it } from 'vitest';
import { analyzeRoutes, computeAnalysisCacheKey } from '../analysis';
import { diagnosticIssues } from '../analysis/diagnostics';
import { importMihomoYaml, importShadowrocketConf } from '../import';
import { describeRuleSets, ruleSetNames } from '../model/routeNames';
import { routeSplitMode, splitRouteByRuleSet, splitRouteSubset } from '../model/routeSplit';
import { findTool, type ToolHost } from '../mcp/tools';
import type { Project } from '../model/types';

const source = 'https://raw.githubusercontent.com/meslcloud/Rule/refs/heads/main/Surge/';
const files = ['Apple_cn', 'Microsoft_cn', 'PikPak', 'Pornhub', 'Other', 'Hijacking', 'Privacy', 'Advertising'];
const names = ['国内直连', 'PikPak', 'Pornhub', 'Other', '广告与隐私'];
const conf = '[Rule]\n' + files.map(f => 'RULE-SET,' + source + f + '.list,PROXY').join('\n');
const fresh = () => importShadowrocketConf(conf).project;
const read = async (project: Project, tool: string, args = {}) => (await findTool(tool)!.run(args,
  { project, target: 'shadowrocket', cache: {} }, {} as ToolHost)).result as any;

describe('rule-set grouping', () => {
  it('preserves order and keeps unknown sources, distinct targets and inline rules separate', () => {
    const p = fresh();
    expect(p.routes.map(r => r.name)).toEqual(names);
    expect(p.routes.flatMap(r => r.matches)).toEqual(p.settings.ruleSets.map(rs => ({ kind: 'ruleset', ruleSetId: rs.id })));
    expect(importShadowrocketConf(conf.replaceAll(source, 'https://example.org/')).project.routes).toHaveLength(8);
    expect(importShadowrocketConf(conf.replace('Apple_cn.list,PROXY', 'Apple_cn.list,DIRECT')
      .replace('Privacy.list,PROXY', 'Privacy.list,PROXY\nDOMAIN,test.invalid,PROXY')).project.routes).toHaveLength(8);
  });

  it('uses names from files independent of Mihomo provider aliases', () => {
    const yaml = 'rule-providers:\n' + files.map((f,i) => '  p'+i+': {type: http, behavior: classical, url: '+source+f+'.list}').join('\n')
      + '\nrules:\n' + files.map((_,i) => '  - RULE-SET,p'+i+',DIRECT').join('\n');
    expect(importMihomoYaml(yaml).project.routes.map(r => r.name)).toEqual(names);
  });

  it('groups only neighbouring hosts under the same domain, preserving named sections', () => {
    const p = importShadowrocketConf('[Rule]\nDOMAIN-SUFFIX,e-ix.com,PROXY\nDOMAIN,raw.githubusercontent.com,PROXY\n'
      + 'DOMAIN,camo.githubusercontent.com,PROXY\nDOMAIN,blog.example.co.uk,PROXY\n'
      + '# 自定义服务\nDOMAIN,www.example.org,PROXY\nDOMAIN,other.example.net,PROXY').project;
    expect(p.routes.map(r => r.name)).toEqual(['e-ix.com', 'githubusercontent.com', 'example.co.uk', '自定义服务']);
    expect(p.routes.map(r => r.matches.length)).toEqual([1, 2, 1, 2]);
    const old = { ...p.routes[0], matches: p.routes.slice(0, 2).flatMap(r => r.matches) };
    expect(routeSplitMode(old.matches)).toBe('domains');
    expect(splitRouteByRuleSet({ ...p, routes: [old] }, old.id).routes.map(r => r.name))
      .toEqual(['e-ix.com', 'githubusercontent.com']);
  });

  it('splits legacy and mixed rows in place with notes, status, targets and original exception links intact', () => {
    const p = fresh();
    const [a, b, c] = p.routes.slice(1, 4);
    const merged = { ...a, note: '备用', enabled: false,
      matches: [...a.matches, ...b.matches, {kind:'rule', type:'DOMAIN', value:'raw.githubusercontent.com'} as const, ...c.matches] };
    const exception = { ...b, exceptionOf: merged.id };
    p.routes.splice(1, 3, exception, merged);
    const original = JSON.stringify(p);
    expect(routeSplitMode(merged.matches)).toBe('rulesets');
    const next = splitRouteByRuleSet(p, merged.id);
    expect(next.routes.map(r => r.name)).toEqual(['国内直连', 'Pornhub', 'PikPak', 'Pornhub', 'githubusercontent.com', 'Other', '广告与隐私']);
    expect(next.routes.flatMap(r => r.matches)).toEqual(p.routes.flatMap(r => r.matches));
    expect(next.routes[1].exceptionOf).toBe(next.routes[2].id);
    expect(new Set(next.routes.map(r => r.id)).size).toBe(next.routes.length);
    for (const part of next.routes.slice(2, 6)) {
      expect(part).toMatchObject({ enabled: false, note: '备用', target: merged.target });
      expect(part.matches).toHaveLength(1);
      expect(splitRouteByRuleSet(next, part.id)).toBe(next);
    }
    expect(JSON.stringify(p)).toBe(original);
  });

  it('reports legacy names in MCP without mutating projects, and moves one whole rule set', async () => {
    const p = fresh();
    const [route] = p.routes.splice(1, 3, { ...p.routes[1], matches: p.routes.slice(1,4).flatMap(r => r.matches) });
    const original = JSON.stringify(p);
    expect((await read(p, 'list_routes')).routes[1]).toMatchObject({ name: 'PikPak', members: files.slice(2,5), suggestedName: 'PikPak 等 3 个' });
    expect((await read(p, 'check_conflicts', {route:route.id})).problems).toContainEqual(expect.objectContaining({
      code:'ROUTE_NAME_MISMATCH', suggestedName:'PikPak 等 3 个', members: files.slice(2,5),
    }));
    expect(JSON.stringify(p)).toBe(original);
    const matches = p.routes[1].matches;
    expect(describeRuleSets(matches.slice(0,2), ruleSetNames(p.settings.ruleSets))?.suggestedName).toBe('PikPak 等 2 个');
    const split = splitRouteSubset(p, { parentRouteId: route.id, subsetMatches:[matches[2]], moveMatchIndex:2,
      subsetName:'Other', subsetTarget:route.target });
    expect(split.project.routes[1]).toMatchObject({ name:'Other', matches:[matches[2]] });
    expect(split.project.routes[2].matches).toEqual(matches.slice(0,2));
    p.routes[1].name = '自定义名称';
    expect(diagnosticIssues(p,'shadowrocket').some(i => i.code === 'ROUTE_NAME_MISMATCH')).toBe(false);
  });
});

it('compares first-choice paths, invalidates the cache and marks bypassed REJECT as important', async () => {
  const p = importShadowrocketConf('[Proxy Group]\nA = select, B\nB = select, DIRECT, REJECT\n[Rule]\nDOMAIN,x.org,DIRECT\nDOMAIN,x.org,A\nFINAL,DIRECT').project;
  const issues = () => analyzeRoutes(p,'shadowrocket').issues;
  expect(issues()).toMatchObject([{ severity:'info', message:expect.stringContaining('当前结果相同，切换线路后可能不同') }]);
  expect(diagnosticIssues(p,'shadowrocket').some(i=>i.code==='ROUTE_UNREACHABLE')).toBe(false);
  const key = computeAnalysisCacheKey(p,'shadowrocket');
  p.policies.find(g=>g.name==='B')!.members.reverse();
  expect(computeAnalysisCacheKey(p,'shadowrocket')).not.toEqual(key);
  expect(issues().find(i=>i.code==='RULE_SHADOWED')).toMatchObject({ severity:'warning', important:true });
  expect((await read(p,'check_conflicts')).problems[0].important).toBe(true);
  p.routes[1].target = p.routes[0].target;
  expect(issues()).toEqual([]);
  expect(diagnosticIssues(p,'shadowrocket').some(i=>i.code==='ROUTE_UNREACHABLE')).toBe(false);
});
