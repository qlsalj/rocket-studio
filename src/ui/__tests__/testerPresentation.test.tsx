import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildTesterContext } from '@shared/analysis/tester';
import { createEmptyProject } from '@shared/model/defaults';
import { addChain, addPolicy, addSubscription } from '@shared/model/ops';
import type { ExitRef } from '@shared/model/types';
import { simulate } from '../DomainChecks';
import { RouteDrawer } from '../RouteDrawer';
import { RuleTesterPanel } from '../RuleTesterPanel';
import { regionCode, withFlags } from '../trafficFlags';
import { ruleSetSource } from '../testerPresentation';
import { trafficPath } from '../trafficPath';

const url = 'https://raw.githubusercontent.com/blackmatrix7/example/main/Claude.list';
const cache = { [url]: { text: 'DOMAIN-SUFFIX,claude.ai', fetchedAt: '', sha256: '' } };
const noop = () => {};
const direct: ExitRef = { kind: 'builtin', name: 'DIRECT' };
const policy = (policyId: string): ExitRef => ({ kind: 'policy', policyId });
const chain = (chainId: string): ExitRef => ({ kind: 'chain', chainId });

function sample() {
  let p = addSubscription(createEmptyProject(), { id: 'airport', name: 'Airport', kind: 'airport', urlSecretRef: 'sub' });
  p.subscriptions[0].cache = { fetchedAt: '', nodes: ['HK 01', 'HK 02', 'SG 01', 'SG 02'].map(name => ({ name, type: 'ss' })) };
  p = addSubscription(p, { id: 'vps', name: 'Remote', kind: 'landing', urlSecretRef: 'vps' });
  for (const [id, name, type] of [['HK', '智能香港', 'url-test'], ['SG', '新加坡', 'fallback']] as const) {
    p = addPolicy(p, { id, name, type, members: [{ kind: 'filter',
      filter: { subscriptionIds: ['airport'], keywordGroups: [[id]], excludeKeywords: [] } }] });
  }
  for (const [id, name, via] of [['jp', '大阪 VPS', policy('HK')], ['us', '洛杉矶住宅', chain('jp')], ['sg', '新加坡 Akile', policy('SG')]] as const) {
    p = addChain(p, { id, name, via, landing: { kind: 'sub', subscriptionId: 'vps', nodeName: name + ' | SS' } });
  }
  p = addPolicy(p, { id: 'ai', name: 'AI', type: 'select', members: [chain('us'), direct] });
  p.settings.ruleSets = [{ id: 'claude', name: 'Claude', shadowrocketUrl: url }];
  p.routes = [
    { id: 'ai', name: 'ChatGPT 与 Claude', enabled: true, target: policy('ai'), matches: [{ kind: 'ruleset', ruleSetId: 'claude' }] },
    { id: 'gemini', name: 'Gemini', enabled: true, target: chain('sg'), matches: [{ kind: 'rule', type: 'DOMAIN', value: 'gemini.google.com' }] },
    { id: 'ex', name: 'Steam 下载直连', enabled: true, target: direct, exceptionOf: 'steam',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'steamcontent.com' }] },
    { id: 'steam', name: 'Steam', enabled: true, target: policy('HK'), matches: [{ kind: 'rule', type: 'DOMAIN-KEYWORD', value: 'steam' }] },
    { id: 'ads', name: '广告拦截', enabled: true, target: { kind: 'builtin', name: 'REJECT' },
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'ads.example.org' }] },
  ];
  p.final = direct;
  return p;
}

function verdict(domain: string, project = sample()) {
  return renderToStaticMarkup(<RuleTesterPanel project={project} previewTarget="shadowrocket" secrets={{}}
    ruleSetCache={cache} testerQuery={domain} onTesterQueryChange={noop} onOpenRuleSetBrowser={noop} onSelect={noop}/>)
    .replace(/<[^>]*>/g, ' ');
}

describe('test result and drawer previews', () => {
  it('shows the terminal line, matching list and source, with hop roles and hidden diagnostics', () => {
    const text = verdict('claude.ai');
    expect(text).toMatch(/走 洛杉矶住宅.*命中分流「ChatGPT 与 Claude」.*规则集 Claude（blackmatrix7）/);
    expect(text).toMatch(/智能香港.*入口.*自动测速.*客户端决定.*大阪 VPS.*中转.*洛杉矶住宅.*落地/);
    expect(text).toContain('详情');
    expect(text).not.toMatch(/https?:|共检查|规则 #|第 \d+ 条|DOMAIN-SUFFIX/);
    expect(ruleSetSource('https://cdn.jsdelivr.net/gh/owner/repo@main/list')).toBe('owner');
  });

  it('resolves an exception without a redundant prefix, separate from its parent', () => {
    expect(verdict('steamcontent.com')).toMatch(/直连.*命中「Steam」的例外「下载直连」/);
    expect(verdict('store.steampowered.com')).toMatch(/走 智能香港.*命中分流「Steam」/);
    expect(verdict('www.baidu.com')).toMatch(/直连.*默认线路/);
    expect(verdict('ads.example.org')).toMatch(/拦截.*命中分流「广告拦截」/);
  });

  it('uses only a local example and shows the configured preferred node for a fallback', () => {
    const project = sample();
    verdict('www.baidu.com', project);
    const drawer = renderToStaticMarkup(<RouteDrawer project={project} routeId="gemini" cache={cache}
      target="shadowrocket" onChange={noop} onClose={noop} onAdvanced={noop} />);
    expect(drawer).not.toContain('baidu.com');
    expect(drawer).toMatch(/路径预览.*gemini.google.com.*新加坡.*入口.*首选 SG 01.*新加坡 Akile.*落地/);
    project.chains[0].via = chain('us');
    expect(trafficPath(project, chain('us'))).toEqual([]);
  });

  it('shows the winning set in batch mode, preserving all flag pairs as local assets', () => {
    const p = sample();
    const result = simulate(p, buildTesterContext(p, {}, 'shadowrocket', cache), 'claude.ai');
    expect(result.route).toBe('ChatGPT 与 Claude · Claude');
    expect(result.hops.map(h => h.label)).toEqual(['智能香港', '大阪 VPS', '洛杉矶住宅']);
    expect(regionCode('🇺🇸')).toBe('us');
    expect(regionCode('🇹🇼')).toBe('tw');
    const path = renderToStaticMarkup(<div>{withFlags('🇹🇼 中转 → 🇺🇸 LA')}</div>);
    expect(path).toMatch(/aria-label="🇹🇼".*中转 → .*aria-label="🇺🇸".*LA/);
  });
});
