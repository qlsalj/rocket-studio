import { describe, expect, it } from 'vitest';
import { buildTesterContext } from '../analysis/tester';
import { testRuleMatch } from '../matcher';
import { createEmptyProject } from '../model/defaults';
import { addRoute, setFinalExit } from '../model/ops';
import type { CompileTarget, Project } from '../model/types';
import { parseShadowrocketConf } from '../parser';

function project(): Project {
  let p = createEmptyProject('t');
  p = setFinalExit(p, { kind: 'builtin', name: 'DIRECT' });
  p = addRoute(p, {
    id: 'r-regex',
    name: '正则',
    matches: [{ kind: 'rule', type: 'DOMAIN-REGEX', value: '^api\\d+\\.example\\.com$' }],
    target: { kind: 'builtin', name: 'REJECT' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'r-url',
    name: 'URL',
    matches: [{ kind: 'rule', type: 'URL-REGEX', value: '^https?://ads\\.example\\.net' }],
    target: { kind: 'builtin', name: 'REJECT' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'r-raw',
    name: '原始',
    matches: [{ kind: 'raw', target: 'mihomo', line: 'DOMAIN-SUFFIX,raw.example.org,REJECT' }],
    target: { kind: 'builtin', name: 'REJECT' },
    enabled: true,
  });
  return p;
}

function explain(target: CompileTarget, query: string) {
  const tc = buildTesterContext(project(), {}, target, {});
  const res = testRuleMatch(tc.parsedConfig, query, tc.lineCache);
  const meta = res.matchedRuleIndex ? tc.ruleMetas[res.matchedRuleIndex - 1] : undefined;
  return meta?.isFinal ? 'FINAL' : meta?.routeName;
}

describe('rule tester follows the selected target', () => {
  it('Mihomo: DOMAIN-REGEX and raw Mihomo lines take part, Shadowrocket-only rules do not', () => {
    expect(explain('mihomo', 'api12.example.com')).toBe('正则');
    expect(explain('mihomo', 'x.raw.example.org')).toBe('原始');
    expect(explain('mihomo', 'https://ads.example.net/a')).toBe('FINAL');
  });

  it('Shadowrocket: the opposite', () => {
    expect(explain('shadowrocket', 'api12.example.com')).toBe('FINAL');
    expect(explain('shadowrocket', 'x.raw.example.org')).toBe('FINAL');
    expect(explain('shadowrocket', 'https://ads.example.net/a')).toBe('URL');
  });

  it('evaluates DOMAIN-WILDCARD, comma-containing DOMAIN-REGEX, single-paren NOT, bare CIDR rulesets, and MATCH', () => {
    let p = createEmptyProject('t2');
    p = setFinalExit(p, { kind: 'builtin', name: 'DIRECT' });
    p.settings.ruleSets = [
      {
        id: 'rs-wild',
        name: 'WildYaml',
        mihomo: { url: 'https://example.com/wild.yaml', behavior: 'domain', format: 'yaml' },
      },
      {
        id: 'rs-mrs',
        name: 'GeoMrs',
        mihomo: { url: 'https://example.com/geo.mrs?token=1', behavior: 'domain', format: 'mrs' },
      },
    ];
    p = addRoute(p, {
      id: 'r-wild',
      name: '通配',
      matches: [{ kind: 'rule', type: 'DOMAIN-WILDCARD', value: '*.wildcard.test' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-comma-re',
      name: '逗号正则',
      matches: [{ kind: 'rule', type: 'DOMAIN-REGEX', value: '^node\\d{1,3}\\.cluster\\.test$' }],
      target: { kind: 'builtin', name: 'REJECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-wild-rs',
      name: 'YAML通配',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-wild' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-mrs',
      name: 'MRS',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-mrs' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-cn',
      name: '国内',
      matches: [{ kind: 'preset', preset: 'cn' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-comment-raw',
      name: '空原样',
      matches: [{ kind: 'raw', target: 'shadowrocket', line: '# just a comment' }],
      target: { kind: 'builtin', name: 'REJECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-after-comment',
      name: '后续',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'after.test' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });

    const tcMh = buildTesterContext(p, {}, 'mihomo', {
      'https://example.com/wild.yaml': { text: "payload:\n  - '*.yamlwild.test'\n" },
      'https://example.com/geo.mrs?token=1': { text: '\x1f\x8b\x08\x00binary' },
    });
    const r1 = testRuleMatch(tcMh.parsedConfig, 'a.wildcard.test', tcMh.lineCache);
    expect(tcMh.ruleMetas[r1.matchedRuleIndex! - 1]?.routeName).toBe('通配');

    const r2 = testRuleMatch(tcMh.parsedConfig, 'node42.cluster.test', tcMh.lineCache);
    expect(tcMh.ruleMetas[r2.matchedRuleIndex! - 1]?.routeName).toBe('逗号正则');

    const r3 = testRuleMatch(tcMh.parsedConfig, 'sub.yamlwild.test', tcMh.lineCache);
    expect(tcMh.ruleMetas[r3.matchedRuleIndex! - 1]?.routeName).toBe('YAML通配');

    // Opaque .mrs above FINAL must be reported in uncertainRules, NOT silently skipped as NO
    const rMrs = testRuleMatch(tcMh.parsedConfig, 'unknown.example.org', tcMh.lineCache);
    expect(rMrs.uncertainRules?.some((u) => u.summary.includes('geo.mrs'))).toBe(true);
    // Mihomo cn preset records GEOSITE,CN in mihomoExtraUncertain rather than ACL4SSR RULE-SET
    expect(tcMh.mihomoExtraUncertain.some((e) => e.summary.includes('GEOSITE,CN'))).toBe(true);
    expect(rMrs.uncertainRules?.some((u) => u.summary.includes('ChinaDomain.list'))).toBe(false);

    // Comment-only raw line on Shadowrocket must not shift ruleMetas for routes below it
    const tcSr = buildTesterContext(p, {}, 'shadowrocket', {});
    const rAfter = testRuleMatch(tcSr.parsedConfig, 'after.test', tcSr.lineCache);
    expect(tcSr.ruleMetas[rAfter.matchedRuleIndex! - 1]?.routeName).toBe('后续');

    // Direct matcher edge cases: malformed empty CIDR prefix must not match all IPs; single-paren NOT works
    const badCidrConf = parseShadowrocketConf('[Rule]\nIP-CIDR,10.0.0.0/,REJECT\nMATCH,DIRECT\n', 'bad-cidr');
    expect(testRuleMatch(badCidrConf, '8.8.8.8').finalAction).toBe('DIRECT');
    const notConf = parseShadowrocketConf('[Rule]\nNOT,(DOMAIN-SUFFIX,cn),PROXY\nMATCH,DIRECT\n', 'not-edge');
    expect(testRuleMatch(notConf, 'example.com').finalAction).toBe('PROXY');
    expect(testRuleMatch(notConf, 'baidu.cn').finalAction).toBe('DIRECT');
    // Bare IP-CIDR lines inside RULE-SET
    const cidrConf = parseShadowrocketConf('[Rule]\nRULE-SET,https://example.com/cidr.txt,DIRECT\nFINAL,PROXY\n', 'c');
    expect(testRuleMatch(cidrConf, '10.1.2.3', { 'https://example.com/cidr.txt': ['10.0.0.0/8'] }).finalAction).toBe('DIRECT');
  });
});
