import { describe, expect, it } from 'vitest';
import {
  analyzeRoutes,
  computeShadowFingerprint,
  covers,
  getRuleSetBrowserEntries,
  getRuleSetEntryStatus,
  parseRuleSet,
  type RuleSetContentMap,
} from '../analysis';
import {
  clearAnalysisWorkerCache,
  handleAnalysisWorkerRequest,
} from '../analysis/analysis.worker';
import { createEmptyProject } from '../model/defaults';
import { addRouteException } from '../model/ops';
import type { Project, Route, RuleSetEntry } from '../model/types';
import { IOS_RULESET_MEMORY_LINE_LIMIT } from '../shadowrocket-spec';

function makeProject(ruleSets: RuleSetEntry[], routes: Route[]): Project {
  const project = createEmptyProject('Analysis Test');
  project.settings.ruleSets = ruleSets;
  project.routes = routes;
  return project;
}

describe('covers(a, b) — Section 10.1.3 full matrix', () => {
  it('normalizes domains (case & trailing dot) and never compares domain rules with IP rules', () => {
    expect(covers({ type: 'DOMAIN', value: 'Bing.COM.' }, { type: 'DOMAIN', value: 'bing.com' })).toBe('full');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'BING.COM.' }, { type: 'DOMAIN', value: 'www.bing.com.' })).toBe('full');
    expect(covers({ type: 'DOMAIN', value: '1.2.3.4' }, { type: 'IP-CIDR', value: '1.2.3.4/32' })).toBe('none');
    expect(covers({ type: 'IP-CIDR', value: '0.0.0.0/0' }, { type: 'DOMAIN', value: 'example.com' })).toBe('none');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'example.com' }, { type: 'IP-CIDR6', value: '::/0' })).toBe('none');
    expect(covers({ type: 'IP-CIDR', value: '10.0.0.0/8' }, { type: 'IP-CIDR6', value: '2001:db8::/32' })).toBe('none');
  });

  it('Row 1: DOMAIN b covered by DOMAIN / SUFFIX / KEYWORD / WILDCARD / DOMAIN-REGEX -> full', () => {
    const target = { type: 'DOMAIN', value: 'copilot.microsoft.com' };
    expect(covers({ type: 'DOMAIN', value: 'copilot.microsoft.com' }, target)).toBe('full');
    expect(covers({ type: 'DOMAIN', value: 'other.microsoft.com' }, target)).toBe('none');

    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'copilot.microsoft.com' }, target)).toBe('full');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'microsoft.com' }, target)).toBe('full');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'notmicrosoft.com' }, target)).toBe('none');

    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'microsoft' }, target)).toBe('full');
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'google' }, target)).toBe('none');

    expect(covers({ type: 'DOMAIN-WILDCARD', value: '*.microsoft.com' }, target)).toBe('full');
    expect(covers({ type: 'DOMAIN-WILDCARD', value: '*.microsoft.com' }, { type: 'DOMAIN', value: 'microsoft.com' })).toBe('none');
    expect(covers({ type: 'DOMAIN-WILDCARD', value: '*.microsoft.com' }, { type: 'DOMAIN', value: 'a.b.microsoft.com' })).toBe('none');
    expect(covers({ type: 'DOMAIN-WILDCARD', value: 'api-*.openai.com' }, { type: 'DOMAIN', value: 'api-v2.openai.com' })).toBe('full');

    expect(covers({ type: 'DOMAIN-REGEX', value: '^copilot\\..*\\.com$' }, target)).toBe('full');
    expect(covers({ type: 'DOMAIN-REGEX', value: '^chat\\.openai\\.com$' }, target)).toBe('none');
  });

  it('Row 2 & 3: DOMAIN-SUFFIX b covered full by parent SUFFIX / KEYWORD, partial by DOMAIN / sub-SUFFIX', () => {
    const suffix = { type: 'DOMAIN-SUFFIX', value: 'microsoft.com' };

    // Row 2: full
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'microsoft.com' }, suffix)).toBe('full');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'com' }, suffix)).toBe('full');
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'microsoft' }, suffix)).toBe('full');
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'soft' }, suffix)).toBe('full');

    // Row 3: partial
    expect(covers({ type: 'DOMAIN', value: 'microsoft.com' }, suffix)).toBe('partial');
    expect(covers({ type: 'DOMAIN', value: 'copilot.microsoft.com' }, suffix)).toBe('partial');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'copilot.microsoft.com' }, suffix)).toBe('partial');

    // Disjoint -> none
    expect(covers({ type: 'DOMAIN', value: 'notmicrosoft.com' }, suffix)).toBe('none');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'google.com' }, suffix)).toBe('none');
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'google' }, suffix)).toBe('none');
  });

  it('Row 4 & 5: DOMAIN-KEYWORD b covered full by shorter KEYWORD, partial by DOMAIN / SUFFIX containing it', () => {
    const kw = { type: 'DOMAIN-KEYWORD', value: 'googleapis' };

    // Row 4: full
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'google' }, kw)).toBe('full');
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'googleapis' }, kw)).toBe('full');
    expect(covers({ type: 'DOMAIN-KEYWORD', value: 'bing' }, kw)).toBe('none');

    // Row 5: partial
    expect(covers({ type: 'DOMAIN', value: 'storage.googleapis.com' }, kw)).toBe('partial');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'googleapis.com' }, kw)).toBe('partial');
    expect(covers({ type: 'DOMAIN', value: 'example.com' }, kw)).toBe('none');
    expect(covers({ type: 'DOMAIN-SUFFIX', value: 'example.com' }, kw)).toBe('none');
  });

  it('Row 6 & 7: IP-CIDR (IPv4) and IP-CIDR6 (IPv6) containment and partial overlap', () => {
    // IPv4 containment -> full
    expect(covers({ type: 'IP-CIDR', value: '10.0.0.0/8' }, { type: 'IP-CIDR', value: '10.1.2.0/24' })).toBe('full');
    expect(covers({ type: 'IP-CIDR', value: '0.0.0.0/0' }, { type: 'IP-CIDR', value: '192.168.1.1/32' })).toBe('full');
    expect(covers({ type: 'IP-CIDR', value: '192.168.1.5/24' }, { type: 'IP-CIDR', value: '192.168.1.0/24' })).toBe('full');

    // IPv4 reverse containment -> partial
    expect(covers({ type: 'IP-CIDR', value: '10.1.2.0/24' }, { type: 'IP-CIDR', value: '10.0.0.0/8' })).toBe('partial');
    expect(covers({ type: 'IP-CIDR', value: '192.168.1.1/32' }, { type: 'IP-CIDR', value: '192.168.1.0/24' })).toBe('partial');

    // IPv4 disjoint -> none
    expect(covers({ type: 'IP-CIDR', value: '10.0.0.0/8' }, { type: 'IP-CIDR', value: '172.16.0.0/12' })).toBe('none');

    // IPv6 containment -> full
    expect(covers({ type: 'IP-CIDR6', value: '2001:db8::/32' }, { type: 'IP-CIDR6', value: '2001:0db8:1234::/48' })).toBe('full');
    expect(covers({ type: 'IP-CIDR6', value: '::/0' }, { type: 'IP-CIDR6', value: 'fe80::1/128' })).toBe('full');
    expect(covers({ type: 'IP-CIDR6', value: 'fe80::/10' }, { type: 'IP-CIDR6', value: 'febf::/16' })).toBe('full');

    // IPv6 reverse containment -> partial
    expect(covers({ type: 'IP-CIDR6', value: '2001:db8:abcd::/48' }, { type: 'IP-CIDR6', value: '2001:db8::/32' })).toBe('partial');

    // IPv6 disjoint -> none
    expect(covers({ type: 'IP-CIDR6', value: '2001:db8::/32' }, { type: 'IP-CIDR6', value: '2001:db9::/32' })).toBe('none');
  });

  it('Row 8 & 9: identical normalized rules -> full; other opaque types -> unknown', () => {
    const opaqueSamples = [
      ['GEOIP', 'CN', 'US'],
      ['GEOSITE', 'CN', 'GOOGLE'],
      ['IP-ASN', '13335', '15169'],
      ['AND', '((DOMAIN-SUFFIX,google.com),(DST-PORT,443))', '((DOMAIN-SUFFIX,bing.com),(DST-PORT,80))'],
      ['OR', '((DOMAIN,a.com),(DOMAIN,b.com))', '((DOMAIN,c.com),(DOMAIN,d.com))'],
      ['NOT', '((DOMAIN-SUFFIX,cn))', '((DOMAIN-SUFFIX,us))'],
      ['URL-REGEX', '^https://a\\.com', '^https://b\\.com'],
      ['USER-AGENT', 'MicroMessenger*', 'Telegram*'],
      ['PROCESS-NAME', 'curl', 'wget'],
      ['DST-PORT', '443', '80'],
    ] as const;

    for (const [type, val1, val2] of opaqueSamples) {
      expect(covers({ type, value: val1 }, { type, value: val1 })).toBe('full');
      expect(covers({ type, value: val1 }, { type, value: val2 })).toBe('unknown');
      expect(covers({ type, value: val1 }, { type: 'DOMAIN', value: 'example.com' })).toBe('unknown');
      expect(covers({ type: 'DOMAIN', value: 'example.com' }, { type, value: val1 })).toBe('unknown');
    }

    // Case-insensitive GEOIP / GEOSITE identity
    expect(covers({ type: 'GEOIP', value: 'cn' }, { type: 'GEOIP', value: 'CN' })).toBe('full');
  });
});

describe('parseRuleSet — Section 10.1.2 formats & target validation', () => {
  it('parses classical text ignoring blank lines and #, //, ; comments', () => {
    const text = `
      # Leading comment
      // Slash comment
      ; Semicolon comment

      DOMAIN-SUFFIX,bing.com
      DOMAIN,copilot.microsoft.com
      IP-CIDR,1.2.3.0/24,no-resolve
      PROCESS-NAME,curl
    `;
    const sr = parseRuleSet(text, { target: 'shadowrocket' });
    expect(sr.format).toBe('classical');
    expect(sr.totalLines).toBe(4);
    expect(sr.entries.filter((e) => e.supported)).toHaveLength(3);
    expect(sr.unsupportedLines).toHaveLength(1);
    expect(sr.unsupportedLines[0].type).toBe('PROCESS-NAME');
    expect(sr.issues.some((i) => i.code === 'RULESET_UNSUPPORTED_LINES')).toBe(true);

    const mh = parseRuleSet(text, { target: 'mihomo' });
    expect(mh.unsupportedLines).toHaveLength(0);
    expect(mh.issues).toHaveLength(0);
  });

  it('parses DOMAIN-SET (.example.com -> SUFFIX, example.com -> DOMAIN)', () => {
    const text = `
      # domain-set
      .bing.com
      copilot.microsoft.com
      +.openai.com
    `;
    const parsed = parseRuleSet(text, { format: 'domain-set', target: 'shadowrocket' });
    expect(parsed.format).toBe('domain-set');
    expect(parsed.entries.map((e) => [e.type, e.value])).toEqual([
      ['DOMAIN-SUFFIX', 'bing.com'],
      ['DOMAIN', 'copilot.microsoft.com'],
      ['DOMAIN-SUFFIX', 'openai.com'],
    ]);
  });

  it('parses Clash YAML payload for classical, domain, and ipcidr behaviors', () => {
    const domainYaml = `
# Clash domain payload
payload:
  - '+.bing.com'
  - '*.openai.com'
  - 'copilot.microsoft.com'
`;
    const parsedDomain = parseRuleSet(domainYaml, {
      format: 'yaml',
      behavior: 'domain',
      target: 'mihomo',
    });
    expect(parsedDomain.format).toBe('clash-yaml');
    expect(parsedDomain.behavior).toBe('domain');
    expect(parsedDomain.entries.map((e) => [e.type, e.value])).toEqual([
      ['DOMAIN-SUFFIX', 'bing.com'],
      ['DOMAIN-WILDCARD', '*.openai.com'],
      ['DOMAIN', 'copilot.microsoft.com'],
    ]);

    const ipYaml = `
payload:
  - '10.0.0.0/8'
  - '2001:db8::/32'
`;
    const parsedIp = parseRuleSet(ipYaml, {
      format: 'yaml',
      behavior: 'ipcidr',
      target: 'mihomo',
    });
    expect(parsedIp.entries.map((e) => [e.type, e.value])).toEqual([
      ['IP-CIDR', '10.0.0.0/8'],
      ['IP-CIDR6', '2001:db8::/32'],
    ]);

    const classicalYaml = `
payload:
  - DOMAIN-SUFFIX,github.com
  - USER-AGENT,Telegram*
`;
    const parsedClassical = parseRuleSet(classicalYaml, {
      format: 'yaml',
      behavior: 'classical',
      target: 'mihomo',
    });
    expect(parsedClassical.entries).toHaveLength(2);
    expect(parsedClassical.unsupportedLines).toHaveLength(1);
    expect(parsedClassical.unsupportedLines[0].type).toBe('USER-AGENT');
  });

  it('marks mrs binary rulesets as opaque with an info issue', () => {
    const parsed = parseRuleSet('', {
      format: 'mrs',
      behavior: 'domain',
      target: 'mihomo',
      url: 'https://example.com/geosite-ai.mrs',
    });
    expect(parsed.opaque).toBe(true);
    expect(parsed.format).toBe('mrs');
    expect(parsed.entries).toHaveLength(0);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0].severity).toBe('info');
    expect(parsed.issues[0].code).toBe('RULESET_OPAQUE_MRS');
  });

  it('emits RULESET_TOO_LARGE on shadowrocket when line count > IOS_RULESET_MEMORY_LINE_LIMIT', () => {
    const lines = Array.from({ length: IOS_RULESET_MEMORY_LINE_LIMIT + 1 }, (_, i) => `DOMAIN,d${i}.example.com`);
    const text = lines.join('\n');

    const sr = parseRuleSet(text, { target: 'shadowrocket' });
    expect(sr.tooLarge).toBe(true);
    expect(sr.issues.some((i) => i.code === 'RULESET_TOO_LARGE')).toBe(true);

    const mh = parseRuleSet(text, { target: 'mihomo' });
    expect(mh.tooLarge).toBe(false);
    expect(mh.issues.some((i) => i.code === 'RULESET_TOO_LARGE')).toBe(false);
  });
});

describe('analyzeRoutes — Section 14.1 core scenarios', () => {
  const aiRuleSet: RuleSetEntry = {
    id: 'rs-ai-other',
    name: 'Ai_other',
    shadowrocketUrl: 'https://example.com/Ai_other.list',
    mihomo: { url: 'https://example.com/Ai_other.yaml', behavior: 'classical', format: 'yaml' },
  };
  const msRuleSet: RuleSetEntry = {
    id: 'rs-microsoft',
    name: 'Microsoft',
    shadowrocketUrl: 'https://example.com/Microsoft.list',
    mihomo: { url: 'https://example.com/Microsoft.yaml', behavior: 'classical', format: 'yaml' },
  };

  const aiContent = `DOMAIN-SUFFIX,bing.com\n`;
  const msContent = [
    'DOMAIN-SUFFIX,bing.com',
    'DOMAIN-SUFFIX,microsoft.com',
    'DOMAIN,copilot.microsoft.com',
  ].join('\n');

  const contents: RuleSetContentMap = {
    'rs-ai-other': aiContent,
    'rs-microsoft': msContent,
  };

  it('Ai_other above Microsoft -> Microsoft has 1 full RULE_SHADOWED warning', () => {
    const project = makeProject([aiRuleSet, msRuleSet], [
      {
        id: 'route-ai',
        name: 'AI 服务',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-other' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'route-ms',
        name: 'Microsoft',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'shadowrocket', contents);
    const shadowed = result.issues.filter((i) => i.code === 'RULE_SHADOWED');
    expect(shadowed).toHaveLength(1);
    expect(shadowed[0].severity).toBe('warning');
    expect(shadowed[0].ref).toEqual({ kind: 'route', id: 'route-ms' });
    expect(shadowed[0].byRouteId).toBe('route-ai');
    expect(shadowed[0].fullCount).toBe(1);
    expect(shadowed[0].samples?.[0].lowerRaw).toBe('DOMAIN-SUFFIX,bing.com');
    expect(shadowed[0].samples?.[0].lowerSource.ruleSetName).toBe('Microsoft');
    expect(shadowed[0].samples?.[0].earlierSource.ruleSetName).toBe('Ai_other');
    expect(result.issues.some((i) => i.code === 'ROUTE_UNREACHABLE')).toBe(false);
  });

  it('swapping order (Microsoft above Ai_other) -> Ai_other has 1 full shadow & ROUTE_UNREACHABLE', () => {
    const project = makeProject([aiRuleSet, msRuleSet], [
      {
        id: 'route-ms',
        name: 'Microsoft',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'route-ai',
        name: 'AI 服务',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-other' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'shadowrocket', contents);
    const shadowed = result.issues.filter((i) => i.code === 'RULE_SHADOWED');
    expect(shadowed).toHaveLength(1);
    expect(shadowed[0].ref).toEqual({ kind: 'route', id: 'route-ai' });
    expect(shadowed[0].byRouteId).toBe('route-ms');
    expect(shadowed[0].fullCount).toBe(1);

    const unreachable = result.issues.filter((i) => i.code === 'ROUTE_UNREACHABLE');
    expect(unreachable).toHaveLength(1);
    expect(unreachable[0].ref).toEqual({ kind: 'route', id: 'route-ai' });
  });

  it('appending a same-exit route with DOMAIN-SUFFIX,microsoft.com -> no diagnostic for the same exit', () => {
    const project = makeProject([aiRuleSet, msRuleSet], [
      {
        id: 'route-ai',
        name: 'AI 服务',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-other' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'route-ms',
        name: 'Microsoft',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'route-ms-dup',
        name: 'Microsoft 补充',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'microsoft.com' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'shadowrocket', contents);
    expect(result.issues.filter(i => i.ref.id === 'route-ms-dup')).toEqual([]);
    expect(result.overlaps.some(o => o.lowerRouteId === 'route-ms-dup' && o.sameExit)).toBe(true);
  });

  it('acceptedShadows downgrades matching fingerprint to info, and re-alerts when fingerprint changes', () => {
    const fp = computeShadowFingerprint(['DOMAIN-SUFFIX,bing.com'], 'route-ai');
    const project = makeProject([aiRuleSet, msRuleSet], [
      {
        id: 'route-ai',
        name: 'AI 服务',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-other' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'route-ms',
        name: 'Microsoft',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
        acceptedShadows: [{ byRouteId: 'route-ai', fingerprint: fp }],
      },
    ]);

    const acceptedResult = analyzeRoutes(project, 'shadowrocket', contents);
    const acceptedIssue = acceptedResult.issues.find((i) => i.code === 'RULE_SHADOWED');
    expect(acceptedIssue).toBeDefined();
    expect(acceptedIssue?.severity).toBe('info');
    expect(acceptedIssue?.accepted).toBe(true);
    expect(acceptedIssue?.fingerprint).toBe(fp);

    // Upstream updates Ai_other to also include copilot.microsoft.com -> fingerprint changes -> re-alerts as warning!
    const updatedContents: RuleSetContentMap = {
      'rs-ai-other': 'DOMAIN-SUFFIX,bing.com\nDOMAIN,copilot.microsoft.com\n',
      'rs-microsoft': msContent,
    };
    const reAlertResult = analyzeRoutes(project, 'shadowrocket', updatedContents);
    const reAlertIssue = reAlertResult.issues.find((i) => i.code === 'RULE_SHADOWED');
    expect(reAlertIssue).toBeDefined();
    expect(reAlertIssue?.severity).toBe('warning');
    expect(reAlertIssue?.accepted).toBe(false);
    expect(reAlertIssue?.fullCount).toBe(2);
    expect(reAlertIssue?.fingerprint).not.toBe(fp);
  });

  it('Section 4.7: exception route shadowing its parent is suppressed, and stale exception emits info', () => {
    let project = makeProject([msRuleSet], [
      {
        id: 'route-ms',
        name: 'Microsoft',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    project = addRouteException(project, {
      id: 'route-ms-exc',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });

    const result = analyzeRoutes(project, 'shadowrocket', { 'rs-microsoft': msContent });
    expect(result.issues.filter((i) => i.code === 'RULE_SHADOWED')).toHaveLength(0);
    expect(result.issues.filter((i) => i.code === 'RULE_REDUNDANT')).toHaveLength(0);
    expect(result.issues.filter((i) => i.code === 'EXCEPTION_STALE')).toHaveLength(0);

    // Check RuleSet Browser per-entry statuses (Section 13.11)
    const status1 = getRuleSetEntryStatus(result, 'route-ms', 'rs-microsoft', 1);
    expect(status1.status).toBe('exception');
    expect(status1.override?.exceptionTarget).toEqual({ kind: 'chain', chainId: 'chain-usw' });

    const status2 = getRuleSetEntryStatus(result, 'route-ms', 'rs-microsoft', 2);
    expect(status2.status).toBe('effective');

    // Upstream removes bing.com from Microsoft.list -> stale exception emits info
    const updatedMsContent = 'DOMAIN-SUFFIX,microsoft.com\nDOMAIN,copilot.microsoft.com\n';
    const staleResult = analyzeRoutes(project, 'shadowrocket', { 'rs-microsoft': updatedMsContent });
    const staleIssues = staleResult.issues.filter((i) => i.code === 'EXCEPTION_STALE');
    expect(staleIssues).toHaveLength(1);
    expect(staleIssues[0].severity).toBe('info');
    expect(staleIssues[0].ref).toEqual({ kind: 'route', id: 'route-ms-exc' });
  });

  it('handles IPv4 and IPv6 CIDR interval containment, partial overlap, and split coverage in analyzeRoutes', () => {
    const project = makeProject([], [
      {
        id: 'r-v4-sub',
        name: 'Specific V4',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '10.0.0.0/16' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'r-v4-wide',
        name: 'Wide V4',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '10.0.0.0/8' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-v4-inside-wide',
        name: 'Inside Wide V4',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '10.2.0.0/16' }],
        target: { kind: 'builtin', name: 'REJECT' },
        enabled: true,
      },
      {
        id: 'r-v6-wide',
        name: 'Wide V6',
        matches: [{ kind: 'rule', type: 'IP-CIDR6', value: '2001:db8::/32' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'r-v6-sub',
        name: 'Sub V6',
        matches: [{ kind: 'rule', type: 'IP-CIDR6', value: '2001:db8:1::/48' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'mihomo');

    // r-v4-wide partially overlaps r-v4-sub (10.0.0.0/16 inside 10.0.0.0/8)
    const partial = result.issues.find(
      (i) => i.code === 'RULE_PARTIAL_OVERLAP' && i.ref.id === 'r-v4-wide',
    );
    expect(partial).toBeDefined();
    expect(partial?.byRouteId).toBe('r-v4-sub');

    // r-v4-inside-wide (10.2.0.0/16) is fully shadowed by r-v4-wide (NOT r-v4-sub!)
    const v4Shadow = result.issues.find(
      (i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'r-v4-inside-wide',
    );
    expect(v4Shadow).toBeDefined();
    expect(v4Shadow?.byRouteId).toBe('r-v4-wide');

    // r-v6-sub is fully shadowed by r-v6-wide
    const v6Shadow = result.issues.find(
      (i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'r-v6-sub',
    );
    expect(v6Shadow).toBeDefined();
    expect(v6Shadow?.byRouteId).toBe('r-v6-wide');
  });

  it('handles Clash domain payload YAML and opaque mrs rulesets in analyzeRoutes', () => {
    const domainRs: RuleSetEntry = {
      id: 'rs-clash-domain',
      name: 'ClashDomain',
      mihomo: { url: 'https://example.com/domain.yaml', behavior: 'domain', format: 'yaml' },
    };
    const mrsRs: RuleSetEntry = {
      id: 'rs-mrs',
      name: 'OpaqueMrs',
      mihomo: { url: 'https://example.com/opaque.mrs', behavior: 'domain', format: 'mrs' },
    };

    const project = makeProject([domainRs, mrsRs], [
      {
        id: 'r-domain-yaml',
        name: 'Clash Domain',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-clash-domain' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-mrs',
        name: 'MRS Route',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-mrs' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'r-lower',
        name: 'Lower',
        matches: [
          { kind: 'rule', type: 'DOMAIN', value: 'www.bing.com' },
          { kind: 'rule', type: 'DOMAIN', value: 'api.openai.com' },
        ],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    const yamlContent = `payload:\n  - '+.bing.com'\n  - '*.openai.com'\n`;
    const result = analyzeRoutes(project, 'mihomo', { 'rs-clash-domain': yamlContent });

    expect(result.ruleSets['rs-mrs'].opaque).toBe(true);
    expect(result.issues.some((i) => i.code === 'RULESET_OPAQUE_MRS' && i.ref.id === 'rs-mrs')).toBe(true);

    const shadow = result.issues.find((i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'r-lower');
    expect(shadow).toBeDefined();
    expect(shadow?.fullCount).toBe(2); // www.bing.com via +.bing.com, api.openai.com via *.openai.com
    expect(result.issues.some((i) => i.code === 'ROUTE_UNREACHABLE' && i.ref.id === 'r-lower')).toBe(true);
  });

  it('switches to Aho-Corasick when > 500 keywords are indexed and detects earliest route match', () => {
    const kwLines = Array.from({ length: 600 }, (_, i) => `DOMAIN-KEYWORD,kwpattern${i}`);
    kwLines[42] = 'DOMAIN-KEYWORD,openai';

    const rsKw: RuleSetEntry = {
      id: 'rs-kw',
      name: 'ManyKeywords',
      shadowrocketUrl: 'https://example.com/kw.list',
    };

    const project = makeProject([rsKw], [
      {
        id: 'r-kw',
        name: 'Keywords',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-kw' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-check',
        name: 'Check',
        matches: [
          { kind: 'rule', type: 'DOMAIN', value: 'chat.openai.com' },
          { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'sub.kwpattern555.net' },
          { kind: 'rule', type: 'DOMAIN-KEYWORD', value: 'mykwpattern123test' },
          { kind: 'rule', type: 'DOMAIN', value: 'unmatched.example.org' },
        ],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'shadowrocket', { 'rs-kw': kwLines.join('\n') });
    const shadow = result.issues.find((i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'r-check');
    expect(shadow).toBeDefined();
    expect(shadow?.fullCount).toBe(3);
  });

  it('getRuleSetBrowserEntries returns accurate per-line statuses and counts (Section 13.11)', () => {
    const rsMix: RuleSetEntry = {
      id: 'rs-mix',
      name: 'Mixed',
      shadowrocketUrl: 'https://example.com/mix.list',
    };
    const mixText = [
      'DOMAIN-SUFFIX,bing.com',
      'DOMAIN-SUFFIX,openai.com',
      'DOMAIN,github.com',
      'PROCESS-NAME,curl',
    ].join('\n');

    let project = makeProject([rsMix], [
      {
        id: 'r-top',
        name: 'Top',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'openai.com' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-mix',
        name: 'Mix Route',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-mix' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    project = addRouteException(project, {
      id: 'r-mix-exc',
      parentRouteId: 'r-mix',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'builtin', name: 'REJECT' },
    });

    const result = analyzeRoutes(project, 'shadowrocket', { 'rs-mix': mixText });
    const browser = getRuleSetBrowserEntries(
      result,
      project,
      'r-mix',
      'rs-mix',
      mixText,
      'shadowrocket',
    );

    expect(browser.counts).toEqual({
      total: 4,
      effective: 1,
      shadowed: 1,
      exception: 1,
      unsupported: 1,
    });
    expect(browser.entries.map((e) => e.status)).toEqual([
      'exception',
      'shadowed',
      'effective',
      'unsupported',
    ]);
  });

  it('analysis.worker protocol returns cached results on identical inputs and invalidates on change', () => {
    clearAnalysisWorkerCache();
    const project = makeProject([aiRuleSet, msRuleSet], [
      {
        id: 'route-ai',
        name: 'AI 服务',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-other' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'route-ms',
        name: 'Microsoft',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    const res1 = handleAnalysisWorkerRequest({
      id: 1,
      type: 'analyze',
      project,
      target: 'shadowrocket',
      ruleSetContents: contents,
    });
    expect(res1.type).toBe('result');
    if (res1.type === 'result') {
      expect(res1.cached).toBe(false);
      expect(res1.result.issues.filter((i) => i.code === 'RULE_SHADOWED')).toHaveLength(1);
    }

    const res2 = handleAnalysisWorkerRequest({
      id: 2,
      type: 'analyze',
      project,
      target: 'shadowrocket',
      ruleSetContents: contents,
    });
    expect(res2.type).toBe('result');
    if (res2.type === 'result') {
      expect(res2.cached).toBe(true);
    }

    // Changing ruleSetContents invalidates cache
    const res3 = handleAnalysisWorkerRequest({
      id: 3,
      type: 'analyze',
      project,
      target: 'shadowrocket',
      ruleSetContents: { ...contents, 'rs-ai-other': 'DOMAIN-SUFFIX,openai.com\n' },
    });
    expect(res3.type).toBe('result');
    if (res3.type === 'result') {
      expect(res3.cached).toBe(false);
      expect(res3.result.issues.filter((i) => i.code === 'RULE_SHADOWED')).toHaveLength(0);
    }
  });

  it('detects partial overlaps for SUFFIX <- DOMAIN/sub-SUFFIX, KEYWORD <- DOMAIN/SUFFIX, and split CIDR unreachability', () => {
    const project = makeProject([], [
      {
        id: 'r-specific-dom',
        name: 'Specific Domain',
        matches: [
          { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
          { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'googleapis.com' },
        ],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-sub-suffix',
        name: 'Sub Suffix',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'azure.microsoft.com' }],
        target: { kind: 'builtin', name: 'REJECT' },
        enabled: true,
      },
      {
        id: 'r-wide-suffix-kw',
        name: 'Wide Suffix & Keyword',
        matches: [
          { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'microsoft.com' },
          { kind: 'rule', type: 'DOMAIN-KEYWORD', value: 'google' },
        ],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      // Split CIDR full coverage: two /9 routes cover one /8 route completely
      {
        id: 'r-cidr-low',
        name: 'Low Half',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '10.0.0.0/9' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'r-cidr-high',
        name: 'High Half',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '10.128.0.0/9' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-cidr-full',
        name: 'Full 10/8',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '10.0.0.0/8' }],
        target: { kind: 'builtin', name: 'REJECT' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'mihomo');

    // r-wide-suffix-kw partially overlaps both r-specific-dom (2 hits: microsoft.com + google) and r-sub-suffix (1 hit)
    const partialFromSpecific = result.issues.find(
      (i) => i.code === 'RULE_PARTIAL_OVERLAP' && i.ref.id === 'r-wide-suffix-kw' && i.byRouteId === 'r-specific-dom',
    );
    expect(partialFromSpecific).toBeDefined();
    expect(partialFromSpecific?.partialCount).toBe(2);

    const partialFromSub = result.issues.find(
      (i) => i.code === 'RULE_PARTIAL_OVERLAP' && i.ref.id === 'r-wide-suffix-kw' && i.byRouteId === 'r-sub-suffix',
    );
    expect(partialFromSub).toBeDefined();
    expect(partialFromSub?.partialCount).toBe(1);

    // r-cidr-full is completely covered by r-cidr-low + r-cidr-high combined -> ROUTE_UNREACHABLE
    expect(result.issues.some((i) => i.code === 'ROUTE_UNREACHABLE' && i.ref.id === 'r-cidr-full')).toBe(true);
  });

  it('expands preset lan and reports RULESET_FETCH_FAILED on fetch error', () => {
    const brokenRs: RuleSetEntry = {
      id: 'rs-broken',
      name: 'BrokenRS',
      shadowrocketUrl: 'https://example.com/broken.list',
    };
    const project = makeProject([brokenRs], [
      {
        id: 'r-lan',
        name: 'LAN',
        matches: [{ kind: 'preset', preset: 'lan' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'r-private-ip',
        name: 'Private IP',
        matches: [{ kind: 'rule', type: 'IP-CIDR', value: '192.168.10.0/24' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'r-broken',
        name: 'Broken',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-broken' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ]);

    const result = analyzeRoutes(project, 'shadowrocket', {
      'rs-broken': { error: 'HTTP 502 Bad Gateway' },
    });

    const shadow = result.issues.find((i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'r-private-ip');
    expect(shadow).toBeDefined();
    expect(shadow?.byRouteId).toBe('r-lan');
    expect(result.issues.some((i) => i.code === 'RULESET_FETCH_FAILED' && i.ref.id === 'rs-broken')).toBe(true);
  });

  it('checks .mrs extension on URL pathname only, unquotes YAML inline comments, isolates target caches, and distinguishes worker options', () => {
    // Query/fragment ending in .mrs must NOT trigger opaque mrs detection
    const notMrs = parseRuleSet('DOMAIN-SUFFIX,example.com\n', {
      target: 'mihomo',
      url: 'https://example.com/rules.list?alt=geo.mrs',
    });
    expect(notMrs.opaque).toBe(false);
    expect(notMrs.entries).toHaveLength(1);

    const actualMrs = parseRuleSet('', {
      target: 'mihomo',
      url: 'https://example.com/geo.mrs?token=abc#v1',
    });
    expect(actualMrs.opaque).toBe(true);

    // Clash YAML quoted scalars with inline comments should unquote cleanly
    const commentedYaml = parseRuleSet("payload:\n  - '+.bing.com' # search engine\n  - \"copilot.microsoft.com\" # ai\n", {
      format: 'yaml',
      behavior: 'domain',
      target: 'mihomo',
    });
    expect(commentedYaml.entries.map((e) => [e.type, e.value])).toEqual([
      ['DOMAIN-SUFFIX', 'bing.com'],
      ['DOMAIN', 'copilot.microsoft.com'],
    ]);

    // Target cache isolation: Mihomo rule set with mihomo.url must not silently analyze Shadowrocket URL cache
    const dualRs: RuleSetEntry = {
      id: 'rs-dual',
      name: 'Dual',
      shadowrocketUrl: 'https://example.com/sr.list',
      mihomo: { url: 'https://example.com/mh.yaml', behavior: 'domain', format: 'yaml' },
    };
    const pDual = makeProject([dualRs], [
      { id: 'r1', name: 'R1', matches: [{ kind: 'ruleset', ruleSetId: 'rs-dual' }], target: { kind: 'builtin', name: 'PROXY' }, enabled: true },
    ]);
    const mhUncached = analyzeRoutes(pDual, 'mihomo', { 'https://example.com/sr.list': 'DOMAIN,sr.test\n' });
    expect(mhUncached.ruleSets['rs-dual'].missingCache).toBe(true);

    // Worker cache must not serve recordEntryStatuses:false result to a recordEntryStatuses:true request
    clearAnalysisWorkerCache();
    const pWorker = makeProject([aiRuleSet, msRuleSet], [
      { id: 'r-ai', name: 'AI', matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-other' }], target: { kind: 'builtin', name: 'PROXY' }, enabled: true },
      { id: 'r-ms', name: 'MS', matches: [{ kind: 'ruleset', ruleSetId: 'rs-microsoft' }], target: { kind: 'builtin', name: 'DIRECT' }, enabled: true },
    ]);
    const w1 = handleAnalysisWorkerRequest({
      id: 'w1',
      type: 'analyze',
      project: pWorker,
      target: 'shadowrocket',
      ruleSetContents: contents,
      options: { recordEntryStatuses: false },
    });
    expect(w1.type).toBe('result');
    if (w1.type === 'result') expect(Object.keys(w1.result.entryStatuses)).toHaveLength(0);

    const w2 = handleAnalysisWorkerRequest({
      id: 'w2',
      type: 'analyze',
      project: pWorker,
      target: 'shadowrocket',
      ruleSetContents: contents,
      options: { recordEntryStatuses: true },
    });
    expect(w2.type).toBe('result');
    if (w2.type === 'result') {
      expect(w2.cached).toBe(false);
      expect(Object.keys(w2.result.entryStatuses).length).toBeGreaterThan(0);
    }

    // Multiple rule sets with unsupported lines collapse into a single summary warning
    const rs1: RuleSetEntry = { id: 'rs-u1', name: 'SetOne', shadowrocketUrl: 'https://example.com/u1.list' };
    const rs2: RuleSetEntry = { id: 'rs-u2', name: 'SetTwo', shadowrocketUrl: 'https://example.com/u2.list' };
    const pUnsup = makeProject([rs1, rs2], [
      { id: 'r-u1', name: 'U1', matches: [{ kind: 'ruleset', ruleSetId: 'rs-u1' }], target: { kind: 'builtin', name: 'PROXY' }, enabled: true },
      { id: 'r-u2', name: 'U2', matches: [{ kind: 'ruleset', ruleSetId: 'rs-u2' }], target: { kind: 'builtin', name: 'DIRECT' }, enabled: true },
    ]);
    const unsupRes = analyzeRoutes(pUnsup, 'shadowrocket', {
      'rs-u1': 'DOMAIN,a.test\nPROCESS-NAME,AppA\nPROCESS-NAME,AppB\n',
      'rs-u2': 'DOMAIN,b.test\nPROCESS-NAME,AppC\n',
    });
    const unsupIssues = unsupRes.issues.filter((i) => i.code === 'RULESET_UNSUPPORTED_LINES');
    expect(unsupIssues).toHaveLength(1);
    expect(unsupIssues[0].message).toBe('2 个规则集共 3 条 PROCESS-NAME 规则在小火箭里会被忽略');
    expect(unsupIssues[0].unsupportedRuleSets).toEqual([
      { ruleSetId: 'rs-u1', ruleSetName: 'SetOne', count: 2, types: ['PROCESS-NAME'] },
      { ruleSetId: 'rs-u2', ruleSetName: 'SetTwo', count: 1, types: ['PROCESS-NAME'] },
    ]);
  });
});
