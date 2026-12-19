import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { testWithDns } from '@shared/analysis/testDns';
import { buildTesterContext } from '@shared/analysis/tester';
import { testRuleMatch } from '@shared/matcher';
import { createEmptyProject } from '@shared/model/defaults';
import { simulate } from '../DomainChecks';
import { DnsFailure, needsTestLookup } from '../TesterDns';
import { RuleTesterPanel } from '../RuleTesterPanel';

function fixture(noResolve = false) {
  const p = createEmptyProject('tester');
  p.settings.ruleSets = [{ id: 'apple', name: 'Apple', shadowrocketUrl: 'https://example.org/Apple.list' }];
  p.routes = [
    { id: 'earlier', name: '先匹配', enabled: true, target: { kind: 'builtin', name: 'PROXY' },
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'first.example.com' }] },
    { id: 'apple', name: '苹果', enabled: true, target: { kind: 'builtin', name: 'DIRECT' },
      matches: [{ kind: 'ruleset', ruleSetId: 'apple' }] },
  ];
  p.final = { kind: 'builtin', name: 'REJECT' };
  const cache = { apple: { text: 'IP-CIDR,17.0.0.0/8' + (noResolve ? ',no-resolve' : ''), sha256: '', fetchedAt: '' } };
  const ctx = buildTesterContext(p, {}, 'shadowrocket', cache);
  const local = (input: string) => testRuleMatch(ctx.parsedConfig, input, ctx.lineCache);
  return { p, ctx, local, cache };
}

describe('DNS in single and batch rule testing', () => {
  it('does not schedule public DNS for earlier winners, private or incomplete names, literal IPs, or no-resolve entries', () => {
    const { ctx, local } = fixture();
    for (const input of ['first.example.com', 'localhost', 'private.lan', 'test.c', '17.253.144.10']) {
      expect(needsTestLookup(ctx, local(input)), input).toBe(false);
    }
    expect(needsTestLookup(ctx, local('https://host.example.org/path'))).toBe(true);
    const skip = fixture(true);
    expect(needsTestLookup(skip.ctx, skip.local('host.example.org'))).toBe(false);
  });

  it('keeps the local result visible without a false failure during lookup', () => {
    const { p, cache } = fixture();
    const noop = () => {};
    const text = renderToStaticMarkup(<RuleTesterPanel project={p} previewTarget="shadowrocket" secrets={{}}
      ruleSetCache={cache} testerQuery="host.example.org" onTesterQueryChange={noop} onOpenRuleSetBrowser={noop} onSelect={noop}/>);
    expect(text).toContain('拦截');
    expect(text).toContain('正在核对 IP');
    expect(text).not.toContain('待确认');
    expect(text).toMatch(/Cloudflare.*阿里 DNS.*系统 DNS/);
  });

  it('names the blocking list after a failed resolution and promotes its IP match on retry', async () => {
    const { p, ctx, local } = fixture();
    const domain = 'host.example.org';
    const initial = local(domain);
    const resolve = vi.fn().mockRejectedValueOnce(Error('timeout')).mockResolvedValueOnce({ ips: ['17.253.144.10'] });
    const first = await testWithDns(ctx, domain, resolve, { initial, includeShadowed: false });
    const warning = renderToStaticMarkup(<DnsFailure reason={first.dnsReason} error={first.dnsError!} onRetry={() => {}} />);
    expect(warning).toMatch(/待确认.*上面的「Apple」规则集里有 IP 规则，需要知道 IP 才能确定.*无法解析，结果可能不同.*重试/);
    const retry = await testWithDns(ctx, domain, resolve, { initial, retry: true, includeShadowed: false });
    expect(resolve).toHaveBeenLastCalledWith(domain, true);
    expect(retry.dnsError).toBeUndefined();
    expect(simulate(p, ctx, domain, retry.hit)).toMatchObject({ route: '苹果 · Apple', summary: { label: '直连' } });
  });
});
