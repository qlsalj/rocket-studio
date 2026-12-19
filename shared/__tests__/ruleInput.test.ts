import { describe, expect, it } from 'vitest';
import { looksLikeRuleSetUrl, parseRuleBatch, ruleSetFromUrl } from '../model/ruleInput';

describe('pasted rules', () => {
  it('splits a batch of domains, IPs and typed rules', () => {
    const { rules, unknown } = parseRuleBatch(
      'twimg.com, x.com\nDOMAIN, api.example.com\n1.2.3.4 10.0.0.0/8；IP-CIDR,8.8.8.0/24,no-resolve ???',
    );
    expect(rules.map((r) => `${r.type},${r.value}`)).toEqual([
      'DOMAIN-SUFFIX,twimg.com',
      'DOMAIN-SUFFIX,x.com',
      'DOMAIN,api.example.com',
      'IP-CIDR,1.2.3.4/32',
      'IP-CIDR,10.0.0.0/8',
      'IP-CIDR,8.8.8.0/24',
    ]);
    expect(rules[5].noResolve).toBe(true);
    expect(unknown).toEqual(['???']);
  });

  it('drops duplicates', () => {
    expect(parseRuleBatch('a.example.com a.example.com A.example.com').rules).toHaveLength(1);
  });

  it('reads a rule-set link', () => {
    const tw =
      'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Twitter/Twitter.list';
    expect(looksLikeRuleSetUrl(tw)).toBe(true);
    expect(looksLikeRuleSetUrl('https://example.com')).toBe(false);
    const hit = ruleSetFromUrl(tw)!;
    expect(hit.entry.shadowrocketUrl).toBe(tw);
    const other = ruleSetFromUrl(
      'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Foo/Foo.list',
    )!;
    expect(other.catalog).toBeUndefined();
    expect(other.entry.name).toBe('Foo');
    expect(other.entry.mihomo).toEqual({
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Foo/Foo.yaml',
      behavior: 'classical',
      format: 'yaml',
    });
    expect(ruleSetFromUrl('https://example.net/my/rules.list')!.entry.mihomo?.format).toBe('text');
    expect(ruleSetFromUrl('https://example.net/my/rules.list')!.entry.id).toBe(
      ruleSetFromUrl('https://example.net/my/rules.list')!.entry.id,
    );
  });
});

describe('rule-set links with a query string', () => {
  it('reads the format from the path, keeps the full URL', () => {
    const yaml = ruleSetFromUrl('https://example.net/private.yaml?token=abc')!;
    expect(yaml.entry.mihomo).toMatchObject({ url: 'https://example.net/private.yaml?token=abc', format: 'yaml' });
    expect(yaml.entry.shadowrocketUrl).toBeUndefined();
    const ymlFrag = ruleSetFromUrl('https://example.net/private.YML?sig=1#v2')!;
    expect(ymlFrag.entry.mihomo).toMatchObject({ url: 'https://example.net/private.YML?sig=1#v2', format: 'yaml' });
    expect(ymlFrag.entry.shadowrocketUrl).toBeUndefined();
    const mrs = ruleSetFromUrl('https://example.net/geo.mrs?token=abc#v1')!;
    expect(mrs.entry.mihomo?.format).toBe('mrs');
    expect(mrs.entry.shadowrocketUrl).toBeUndefined();
  });

  it('rewrites blackmatrix7 Shadowrocket paths cleanly with query strings and ignores query-only matches', () => {
    const bm7 = ruleSetFromUrl(
      'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Foo/Foo.list?raw=1#top',
    )!;
    expect(bm7.entry.mihomo).toEqual({
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Foo/Foo.yaml?raw=1#top',
      behavior: 'classical',
      format: 'yaml',
    });
    const fake = ruleSetFromUrl('https://example.net/custom.list?ref=/rule/Shadowrocket/')!;
    expect(fake.entry.mihomo).toEqual({
      url: 'https://example.net/custom.list?ref=/rule/Shadowrocket/',
      behavior: 'classical',
      format: 'text',
    });
  });

  it('handles malformed percent-encoding without throwing and preserves catalog mihomo metadata', () => {
    const badPct = ruleSetFromUrl('https://example.net/bad%ZZ.list')!;
    expect(badPct.entry.name).toBe('bad%ZZ');
    const tw =
      'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Twitter/Twitter.list';
    const hit = ruleSetFromUrl(tw)!;
    expect(hit.catalog?.id).toBe('bm7-twitter');
    expect(hit.entry.category).toBe('社交与通讯');
    expect(hit.entry.mihomo?.url).toContain('/rule/Clash/Twitter/Twitter.yaml');
  });
});
