import { describe, expect, it, vi } from 'vitest';
import { countryForIp, testWithDns } from '../analysis/testDns';
import { buildTesterContext } from '../analysis/tester';
import { createEmptyProject } from '../model/defaults';
import { addRoute } from '../model/ops';
import { findTool } from '../mcp/tools';

const url = 'https://test.invalid/Apple.list';
function fixture(rules: string) {
  const p = createEmptyProject();
  p.settings.ruleSets = [{ id: 'apple', name: 'Apple', shadowrocketUrl: url }];
  const project = addRoute(p, {
    id: 'apple', name: 'Apple', enabled: true, target: { kind: 'builtin', name: 'REJECT' },
    matches: [{ kind: 'ruleset', ruleSetId: 'apple' }],
  });
  const cache = { [url]: { text: rules } };
  return { project, cache, ctx: buildTesterContext(project, {}, 'shadowrocket', cache) };
}

describe('DNS resolution for ordered rules', () => {
  it('checks both address families once, and reports the first real IP match in MCP', async () => {
    const { project, cache } = fixture('IP-CIDR,17.0.0.0/8\nIP-CIDR6,2001:db8::/32\nIP-CIDR,192.0.2.0/24');
    const ips = ['192.0.2.1', '2001:db8::5'];
    const resolveTestHost = vi.fn(async () => ({ ips }));
    const tool = findTool('explain')!;
    const out = await tool.run({ query: 'https://www.google.com/view?q=test' }, { project, cache, target: 'shadowrocket' },
      { resolveTestHost, ensureRuleSets: async () => ({}), addSubscription: async () => '', refreshSubscription: async () => '' });
    expect(resolveTestHost).toHaveBeenCalledTimes(1);
    expect(resolveTestHost.mock.calls[0]).toContain('www.google.com');
    expect(out.result).toMatchObject({ resolvedIps: ips, route: 'Apple', lineInRuleSet: 'IP-CIDR6,2001:db8::/32', uncertainAbove: [] });
  });
  it('skips disabled lookups, internal names, direct IP input and definite earlier matches', async () => {
    const resolve = vi.fn(async () => ({ ips: ['17.1.1.1'] }));
    const { ctx } = fixture('IP-CIDR,17.0.0.0/8,no-resolve\nGEOIP,CN,no-resolve');
    expect((await testWithDns(ctx, 'www.google.com', resolve)).hit.matchedRuleIndex).toBe(2);
    expect((await testWithDns(ctx, '17.253.144.10', resolve)).hit.matchedRuleIndex).toBe(1);
    const { ctx: early } = fixture('DOMAIN,github.com\nIP-CIDR,17.0.0.0/8');
    expect((await testWithDns(early, 'github.com', resolve)).hit.matchedRuleIndex).toBe(1);
    await testWithDns(early, 'printer.local', resolve);
    expect(resolve).not.toHaveBeenCalled();
  });
  it('explains a failure and resolves a negative result cleanly on retry', async () => {
    const { ctx } = fixture('IP-CIDR,17.0.0.0/8');
    const res = await testWithDns(ctx, 'github.com', async () => { throw new Error('offline'); });
    expect(res.dnsError).toBe('无法解析，结果可能不同');
    expect(res.dnsReason).toContain('「Apple」规则集');
    const retried = await testWithDns(ctx, 'github.com', async (_, retry) => ({ ips: retry ? ['192.0.2.1'] : [] }), {retry: true});
    expect(retried.hit.uncertainRules).toEqual([]);
    expect(retried.hit.resolvedIps).toEqual(['192.0.2.1']);
  });
  it('looks up IPv4 and IPv6 locally for country rules', async () => {
    expect(await countryForIp('223.5.5.5')).toEqual('CN');
    expect(await countryForIp('2400:3200::1')).toEqual('CN');
    const { ctx } = fixture('GEOIP,CN');
    const answer = await testWithDns(ctx, 'www.baidu.com', async () => ({ ips: ['223.5.5.5'] }));
    expect(answer.hit.matchedRuleIndex).toBe(1);
    expect(answer.hit.uncertainRules).toEqual([]);
  });
});
