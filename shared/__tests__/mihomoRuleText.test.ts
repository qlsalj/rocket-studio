import { describe, expect, it } from 'vitest';
import { inspectMihomoRuleText } from '../compile/rulesets';
import type { MihomoRuleSetSpec } from '../model/types';

const spec: MihomoRuleSetSpec = {
  url: 'https://example.invalid/Surge/custom.list',
  format: 'text',
  behavior: 'classical',
};

describe('Mihomo classical text compatibility', () => {
  it('removes only incompatible rules, preserving order, duplicates, parameters and complete expressions', () => {
    const payload = [
      'DOMAIN-SUFFIX,example.org',
      'IP-CIDR,192.0.2.0/24,no-resolve',
      'IP-CIDR6,2001:db8::/32,no-resolve',
      'IP-ASN,64496,no-resolve',
      'DOMAIN-SUFFIX,example.org',
      'PROCESS-NAME,USER-AGENT',
      'AND,((DOMAIN-SUFFIX,example.org),(NETWORK,TCP))',
      'PROCESS-PATH-WILDCARD,/usr/*/sample',
    ];
    const text = [
      '\uFEFF# Header', ' // comment', ...payload.slice(0, 1),
      'USER-AGENT,App*', 'URL-REGEX,^https://example.org/item{1,3}',
      'AND,((USER-AGENT,example*),(DOMAIN,never-expand.example.org))',
      ...payload.slice(1), '',
    ].join('\r\n');
    expect(inspectMihomoRuleText(spec, text)).toEqual({
      status: 'inline', payload, removed: { 'USER-AGENT': 2, 'URL-REGEX': 1 }, removedCount: 3,
    });
  });

  it('counts a nested incompatible expression once and never emits an empty provider as usable', () => {
    const expression = 'OR,((NOT,((USER-AGENT,bot*))),(URL-REGEX,foo))';
    expect(inspectMihomoRuleText(spec, expression)).toEqual({
      status: 'empty', payload: [], removedCount: 1, removed: { 'USER-AGENT': 1 },
    });
  });

  it('leaves a compatible custom text provider updatable regardless of its URL', () => {
    expect(inspectMihomoRuleText({ ...spec, url: 'https://example.invalid/without-extension' },
      'DOMAIN,example.org\nDOMAIN-REGEX,^USER-AGENT,')).toEqual({ status: 'compatible' });
  });

  it.each([undefined, '', '# no usable rules\n // empty'])('requires usable cache contents (%s)', text => {
    expect(inspectMihomoRuleText(spec, text)).toEqual({ status: 'unverified' });
  });

  it.each([
    { format: 'mrs' }, { format: 'yaml' }, { behavior: 'domain' }, { behavior: 'ipcidr' },
    { url: 'https://example.invalid/rules.mrs?version=1' },
  ] as Partial<MihomoRuleSetSpec>[])('does not reinterpret other provider formats %o', changes => {
    expect(inspectMihomoRuleText({ ...spec, ...changes }, 'USER-AGENT,example*'))
      .toEqual({ status: 'not-applicable' });
  });

  it.each([
    'FUTURE-KIND,opaque', 'SUB-RULE,((DOMAIN,example.org)),demo', 'RULE-SET,other', 'MATCH',
    'payload:', 'example.org', 'DOMAIN,', 'AND,((FUTURE,foo),(USER-AGENT,bar))',
    'AND,((USER-AGENT,foo),malformed)',
  ])('does not freeze an unrecognised entry %s or omit it silently', unknown => {
    expect(inspectMihomoRuleText(spec, 'USER-AGENT,example*\nDOMAIN,example.org\n' + unknown)).toEqual({
      status: 'unknown', unknownCount: 1, removed: { 'USER-AGENT': 1 }, removedCount: 1,
    });
  });
});
