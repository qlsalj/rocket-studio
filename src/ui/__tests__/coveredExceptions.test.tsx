import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { analyzeRoutes } from '@shared/analysis';
import { coveredExceptions, promoteException, removeCoveredException } from '@shared/analysis/coveredExceptions';
import { buildTesterContext } from '@shared/analysis/tester';
import { CN_ACL4SSR_URL } from '@shared/compile/presets';
import { testRuleMatch } from '@shared/matcher';
import { createEmptyProject } from '@shared/model/defaults';
import { applySandboxToMain, createSandboxBoard } from '@shared/model/layerDraft';
import { addPolicy, detachRouteException, reorderRoutes } from '@shared/model/ops';
import type { Project } from '@shared/model/types';
import { LineRoutes } from '../LineRoutes';
import { lineRows } from '../lineModel';
import { changeStudioProject, studioView } from '../studioDraft';

const direct = { kind: 'builtin', name: 'DIRECT' } as const;
const domains = ['steamcontent.com', 'steamserver.net'];
const noop = () => {};
function sample() {
  const p = createEmptyProject();
  p.routes = [
    { id: 'cn', name: '局域网与国内', enabled: true, target: direct, matches: [{ kind: 'preset', preset: 'cn' }] },
    { id: 'download', name: '下载直连', enabled: true, target: direct, exceptionOf: 'steam',
      matches: domains.map(value => ({ kind: 'rule', type: 'DOMAIN-SUFFIX', value })) },
    { id: 'steam', name: 'Steam', enabled: true, target: { kind: 'builtin', name: 'PROXY' },
      matches: [{ kind: 'rule', type: 'DOMAIN-KEYWORD', value: 'steam' }] },
  ];
  return p;
}
function cache(all = false) {
  return { [CN_ACL4SSR_URL]: { text: domains.slice(0, all ? 2 : 1).map(d => 'DOMAIN-SUFFIX,' + d).join('\n') } };
}
function check(p: Project, all = false) {
  const analysis = analyzeRoutes(p, 'shadowrocket', cache(all), { maxOverlapSamples: 0 });
  const info = coveredExceptions(p, analysis).get('download');
  const table = renderToStaticMarkup(<LineRoutes main={p} project={p} draft={false} analysis={analysis}
    onChange={noop} onEdit={noop} onCloseSearch={noop} onSelect={noop} />);
  return { info, table, issues: analysis.issues.filter(i => i.ref.id === 'download') };
}
function winner(p: Project, domain: string) {
  const ctx = buildTesterContext(p, {}, 'shadowrocket', cache());
  const hit = testRuleMatch(ctx.parsedConfig, domain, ctx.lineCache, {}, undefined, false);
  return ctx.ruleMetas[hit.matchedRuleIndex! - 1]?.routeId;
}

describe('same-result coverage of exceptions', () => {
  it('removes only the fully shadowed rule, even with no diagnostic samples', () => {
    const p = sample();
    const { info, issues, table } = check(p);
    expect(issues).toEqual([]);
    expect(table).toContain('部分规则目前被「局域网与国内」覆盖，结果相同');
    expect(table).toContain('仅移除已覆盖规则');
    expect(table).not.toContain('移除此例外');
    expect(table).toContain('移到上面');
    expect(winner(p, domains[0])).toBe('cn');
    expect(winner(p, domains[1])).toBe('download');
    const next = removeCoveredException(p, info!);
    expect(next.routes[1].matches).toEqual([p.routes[1].matches[1]]);
    expect(check(next).info).toBeUndefined();
    expect(winner(next, domains[1])).toBe('download');
  });
  it('only offers removal of the entire exception when every rule is covered', () => {
    const p = sample();
    const { info, table } = check(p, true);
    expect(info?.partial).toBe(false);
    expect(table).toContain('移除此例外');
    expect(removeCoveredException(p, info!).routes.map(r => r.id)).toEqual(['cn', 'steam']);
    p.routes[1].matches.push({ kind: 'ruleset', ruleSetId: 'uncached' });
    expect(check(p, true).info?.partial).toBe(true);
    p.routes[1].matches.pop();
    p.routes[1].matches.push({ kind: 'raw', target: 'mihomo', line: 'DOMAIN,example.org,DIRECT' });
    expect(check(p, true).info?.partial).toBe(true);
  });
  it('rejects a stale removal if a new match was added after confirmation', () => {
    const p = sample();
    const { info } = check(p, true);
    const edited = structuredClone(p);
    edited.routes[1].matches.push({ kind: 'rule', type: 'DOMAIN', value: 'steam.example.org' });
    expect(removeCoveredException(edited, info!)).toBe(edited);
  });
  it('does not remove a suffix when only one subdomain is shadowed', () => {
    const p = sample();
    p.routes[0].matches = [{ kind: 'rule', type: 'DOMAIN', value: 'cdn.steamcontent.com' }];
    const { info, table } = check(p);
    expect(info?.partial).toBe(true);
    expect(table).toContain('查看例外');
    expect(removeCoveredException(p, info!)).toBe(p);
  });
  it('keeps different-result diagnostics and skips disabled or missing winners', () => {
    const p = addPolicy(sample(), { id: 'choice', name: '选择', type: 'select', members: [direct] });
    p.routes[0].target = { kind: 'policy', policyId: 'choice' };
    expect(check(p).issues).toEqual([]);
    expect(check(p).info).toBeDefined();
    p.routes[0].target = { kind: 'builtin', name: 'REJECT' };
    expect(check(p).info).toBeUndefined();
    expect(check(p).issues.some(i => i.severity === 'warning')).toBe(true);
    p.routes[0].target = direct;
    expect(coveredExceptions(p, analyzeRoutes(p, 'shadowrocket')).size).toBe(0);
    p.routes[0].enabled = false;
    expect(check(p).info).toBeUndefined();
  });
  it.each([true, false])('retains priority in the table, draft, applied project and tester (full = %s)', all => {
    const original = createSandboxBoard(sample(), { id: 'd', name: '草稿' });
    const changed = changeStudioProject(original, 'd', p => promoteException(p, 'download', 'cn'));
    expect(original.routes[0].id).toBe('cn');
    expect(changed.routes).toBe(original.routes);
    const reopened = JSON.parse(JSON.stringify(changed));
    const view = studioView(reopened, 'd');
    expect(lineRows(view, original, true).rows[0]).toMatchObject({ changed: true, route: { id: 'download' } });
    expect(view.routes[0]).toMatchObject({ exceptionOf: 'steam', priorityBeforeId: 'cn' });
    expect(view.routes.map(r => r.id)).toEqual(['download', 'cn', 'steam']);
    expect(check(view, all).info).toBeUndefined();
    const applied = applySandboxToMain(reopened, 'd').project;
    expect(applied.routes).toEqual(view.routes);
    expect(winner(applied, domains[0])).toBe('download');
    expect(detachRouteException(applied, 'download').routes[0].priorityBeforeId).toBeUndefined();
    expect(reorderRoutes(applied, 2, 1).routes[0].priorityBeforeId).toBeUndefined();
  });
});
