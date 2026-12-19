import { describe, expect, it } from 'vitest';
import { testRuleMatch } from '../matcher';
import { DEFAULT_HEALTH_CHECK, createEmptyProject } from '../model/defaults';
import {
  addRoute,
  addRouteException,
  deleteChain,
  deleteManualNode,
  deletePolicy,
  deleteRoute,
  detachRouteException,
  removeExceptionMatch,
  reorderRoutes,
} from '../model/ops';
import type { Project } from '../model/types';
import { validateProject } from '../model/validate';
import { parseShadowrocketConf } from '../parser';

const VALID_SECRETS: Record<string, string> = {
  'sec-vps': 'https://vps.example.com/sub?token=VVV',
  'sec-a': 'https://a.example.com/sub?token=AAA',
};

function makeValidProject(): Project {
  const project = createEmptyProject('Valid Project');
  project.id = 'proj-1';
  project.subscriptions = [
    {
      id: 'sub-vps',
      name: '我的 VPS',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
      updateIntervalHours: 24,
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: 'TW VPS', type: 'vless', region: 'TW' },
          { name: '美西 VPS', type: 'vless', region: 'US' },
        ],
      },
    },
    {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sec-a',
      updateIntervalHours: 24,
      shadowrocketMode: 'policy-path',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: '香港 IPLC 专线 01', type: 'trojan', region: 'HK' },
          { name: '日本 IEPL 专线 02', type: 'trojan', region: 'JP' },
          { name: '美国 专线 03', type: 'trojan', region: 'US' },
        ],
      },
    },
  ];
  project.policies = [
    {
      id: 'pol-tw-front',
      name: 'TW 前置',
      type: 'fallback',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-a'],
            keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
            excludeKeywords: [],
          },
        },
      ],
      healthCheck: { ...DEFAULT_HEALTH_CHECK },
      role: 'front',
    },
  ];
  project.chains = [
    {
      id: 'chain-tw',
      name: 'TW 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'TW VPS' },
      via: { kind: 'policy', policyId: 'pol-tw-front' },
    },
  ];
  project.settings.ruleSets = [
    {
      id: 'bm7-openai',
      name: 'OpenAI',
      category: 'AI',
      shadowrocketUrl:
        'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/OpenAI/OpenAI.list',
      mihomo: {
        url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/OpenAI/OpenAI.yaml',
        behavior: 'classical',
        format: 'yaml',
      },
    },
  ];
  project.routes = [
    {
      id: 'route-lan',
      name: '局域网',
      matches: [{ kind: 'preset', preset: 'lan' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    },
    {
      id: 'route-ai',
      name: 'AI 服务',
      matches: [{ kind: 'ruleset', ruleSetId: 'bm7-openai' }],
      target: { kind: 'chain', chainId: 'chain-tw' },
      enabled: true,
    },
  ];
  project.final = { kind: 'chain', chainId: 'chain-tw' };
  return project;
}

describe('shared/model/validate (all 17 Section 10 codes)', () => {
  it('returns zero issues for a valid project', () => {
    const issues = validateProject(makeValidProject(), VALID_SECRETS);
    expect(issues).toEqual([]);
  });

  it('1. NAME_DUPLICATE: duplicate entity names or collision with builtin policy', () => {
    const p = makeValidProject();
    p.policies.push({
      id: 'pol-dup',
      name: 'TW 出口', // collides with chain-tw
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }],
      healthCheck: { ...DEFAULT_HEALTH_CHECK },
    });
    p.chains.push({
      id: 'chain-builtin',
      name: 'DIRECT', // collides with builtin
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '美西 VPS' },
      via: { kind: 'policy', policyId: 'pol-tw-front' },
    });

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'NAME_DUPLICATE');
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => i.severity === 'error')).toBe(true);
  });

  it('2. NAME_COLLIDES_NODE: policy or chain named identically to a cached node', () => {
    const p = makeValidProject();
    p.chains[0].name = 'TW VPS';

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'NAME_COLLIDES_NODE');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].ref).toEqual({ kind: 'chain', id: 'chain-tw' });
  });

  it('3. NAME_INVALID_CHARS: detects comma, equals, brackets, newline, control chars', () => {
    const p = makeValidProject();
    p.policies[0].name = 'TW,前置=bad[1]';

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'NAME_INVALID_CHARS');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].ref).toEqual({ kind: 'policy', id: 'pol-tw-front' });
  });

  it('4. FILTER_EMPTY: error when cache non-empty and 0 matches, warning when cache empty', () => {
    const p1 = makeValidProject();
    p1.policies[0].members = [
      {
        kind: 'filter',
        filter: {
          subscriptionIds: ['sub-a'],
          keywordGroups: [['火星节点']],
          excludeKeywords: [],
        },
      },
    ];
    const errIssues = validateProject(p1, VALID_SECRETS).filter((i) => i.code === 'FILTER_EMPTY');
    expect(errIssues).toHaveLength(1);
    expect(errIssues[0].severity).toBe('error');

    const p2 = makeValidProject();
    p2.subscriptions[1].cache = undefined;
    const warnIssues = validateProject(p2, VALID_SECRETS).filter((i) => i.code === 'FILTER_EMPTY');
    expect(warnIssues).toHaveLength(1);
    expect(warnIssues[0].severity).toBe('warning');
  });

  it('5. FILTER_FEW: warns when fallback or url-test filter matches only 1 node', () => {
    const p = makeValidProject();
    p.policies[0].members = [
      {
        kind: 'filter',
        filter: {
          subscriptionIds: ['sub-a'],
          keywordGroups: [['美国']],
          excludeKeywords: [],
        },
      },
    ];

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'FILTER_FEW');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('warning');
  });

  it('6. REGEX_INVALID: errors when raw includeRegex fails compilation', () => {
    const p = makeValidProject();
    p.policies[0].members = [
      {
        kind: 'filter',
        filter: {
          subscriptionIds: ['sub-a'],
          keywordGroups: [],
          excludeKeywords: [],
          includeRegex: '[unclosed(',
        },
      },
    ];

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'REGEX_INVALID');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
  });

  it('7. REGEX_NOT_RE2: errors with target=mihomo for lookahead / backreference', () => {
    const p = makeValidProject();
    p.policies[0].members = [
      {
        kind: 'filter',
        filter: {
          subscriptionIds: ['sub-a'],
          keywordGroups: [],
          excludeKeywords: [],
          includeRegex: '^(?!.*普通).*香港',
        },
      },
    ];

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'REGEX_NOT_RE2');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].target).toBe('mihomo');
  });

  it('8. REGEX_HAS_COMMA: errors with target=shadowrocket when regex contains comma', () => {
    const p = makeValidProject();
    p.policies[0].members = [
      {
        kind: 'filter',
        filter: {
          subscriptionIds: ['sub-a'],
          keywordGroups: [],
          excludeKeywords: [],
          includeRegex: '香港.{1,3}专线',
        },
      },
    ];

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'REGEX_HAS_COMMA');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].target).toBe('shadowrocket');
  });

  it('9. CHAIN_LANDING_MISSING: warns when landing node is missing from subscription cache', () => {
    const p = makeValidProject();
    p.chains[0].landing = { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'Deleted VPS' };

    const issues = validateProject(p, VALID_SECRETS).filter(
      (i) => i.code === 'CHAIN_LANDING_MISSING',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('warning');
  });

  it('10. CHAIN_CYCLE: detects chain self-cycle, landing-in-via cycle, and policy cycle', () => {
    // (a) Chain via includes chain itself
    const p1 = makeValidProject();
    p1.chains[0].via = { kind: 'chain', chainId: 'chain-tw' };
    expect(validateProject(p1, VALID_SECRETS).some((i) => i.code === 'CHAIN_CYCLE')).toBe(true);

    // (b) Chain via expands to landing node
    const p2 = makeValidProject();
    p2.policies[0].members = [
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'TW VPS' } },
    ];
    expect(validateProject(p2, VALID_SECRETS).some((i) => i.code === 'CHAIN_CYCLE')).toBe(true);

    // (c) Policy A -> Policy B -> Policy A
    const p3 = makeValidProject();
    p3.policies.push(
      {
        id: 'pol-a',
        name: 'Group A',
        type: 'select',
        members: [{ kind: 'policy', policyId: 'pol-b' }],
        healthCheck: { ...DEFAULT_HEALTH_CHECK },
      },
      {
        id: 'pol-b',
        name: 'Group B',
        type: 'select',
        members: [{ kind: 'policy', policyId: 'pol-a' }],
        healthCheck: { ...DEFAULT_HEALTH_CHECK },
      },
    );
    const cycleIssues = validateProject(p3, VALID_SECRETS).filter((i) => i.code === 'CHAIN_CYCLE');
    expect(cycleIssues.length).toBeGreaterThanOrEqual(2);
  });

  it('11. Shadowrocket resolves chain landings from Home regardless of the legacy subscription mode', () => {
    const p = makeValidProject();
    p.subscriptions[0].shadowrocketMode = 'policy-path';

    const issues = validateProject(p, VALID_SECRETS).filter(
      (i) => i.code === 'CHAIN_LANDING_NOT_APP',
    );
    expect(issues).toHaveLength(0);
  });

  it('12. REF_DANGLING: detects dangling policy, chain, ruleset, subscription, and final refs', () => {
    const p = makeValidProject();
    p.routes[1].matches.push({ kind: 'ruleset', ruleSetId: 'non-existent-rs' });
    p.final = { kind: 'policy', policyId: 'non-existent-pol' };

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'REF_DANGLING');
    expect(issues).toHaveLength(2);
    const finalIssue = issues.find((i) => i.ref.kind === 'project');
    expect(finalIssue?.fix?.action).toBe('SET_FINAL_DIRECT');
  });

  it('13. RULESET_NO_TARGET_URL: error when missing shadowrocketUrl, info when missing mihomo', () => {
    const p = makeValidProject();
    p.settings.ruleSets = [
      {
        id: 'rs-no-sr',
        name: 'Only Mihomo',
        mihomo: {
          url: 'https://example.com/only.yaml',
          behavior: 'classical',
          format: 'yaml',
        },
      },
      {
        id: 'rs-no-mihomo',
        name: 'Only SR',
        shadowrocketUrl: 'https://example.com/only.list',
      },
    ];
    p.routes = [];

    const issues = validateProject(p, VALID_SECRETS).filter(
      (i) => i.code === 'RULESET_NO_TARGET_URL',
    );
    expect(issues).toHaveLength(2);
    expect(issues.find((i) => i.ref.id === 'rs-no-sr')).toMatchObject({
      severity: 'error',
      target: 'shadowrocket',
    });
    expect(issues.find((i) => i.ref.id === 'rs-no-mihomo')).toMatchObject({
      severity: 'info',
      target: 'mihomo',
    });
  });

  it('14. RULE_TARGET_ONLY: emits info for Mihomo-only and Shadowrocket-only rules', () => {
    const p = makeValidProject();
    p.routes.push({
      id: 'route-target-only',
      name: 'Target Specific',
      matches: [
        { kind: 'rule', type: 'PROCESS-NAME', value: 'curl' },
        { kind: 'rule', type: 'USER-AGENT', value: 'MicroMessenger*' },
      ],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'RULE_TARGET_ONLY');
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => i.severity === 'info')).toBe(true);
    expect(issues.map((i) => i.target).sort()).toEqual(['mihomo', 'shadowrocket']);
  });

  it('15. ROUTE_UNREACHABLE: warns on shadowed duplicate route and route after always-matching raw rule', () => {
    const p = makeValidProject();
    p.routes.push(
      {
        id: 'route-dup-ai',
        name: 'Duplicate AI',
        matches: [{ kind: 'ruleset', ruleSetId: 'bm7-openai' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'route-catchall',
        name: 'Catch All',
        matches: [{ kind: 'raw', target: 'mihomo', line: 'MATCH,DIRECT' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'route-after-catchall',
        name: 'After Catch All',
        matches: [{ kind: 'rule', type: 'DOMAIN', value: 'example.com' }],
        target: { kind: 'builtin', name: 'REJECT' },
        enabled: true,
      },
    );

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'ROUTE_UNREACHABLE');
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => i.ref.id)).toEqual(['route-dup-ai', 'route-after-catchall']);
  });

  it('16. SUB_NO_SECRET: only Mihomo requires a subscription link', () => {
    const p = makeValidProject();
    const issues = validateProject(p, { 'sec-vps': VALID_SECRETS['sec-vps'] }).filter(
      (i) => i.code === 'SUB_NO_SECRET',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].ref).toEqual({ kind: 'subscription', id: 'sub-a' });
    expect(issues[0].target).toBe('mihomo');
  });

  it('17. POLICY_EMPTY: errors with REMOVE_POLICY fix when policy has no members', () => {
    const p = makeValidProject();
    p.policies.push({
      id: 'pol-empty',
      name: '空策略组',
      type: 'select',
      members: [],
      healthCheck: { ...DEFAULT_HEALTH_CHECK },
    });

    const issues = validateProject(p, VALID_SECRETS).filter((i) => i.code === 'POLICY_EMPTY');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].fix).toEqual({
      label: '删除空策略组',
      action: 'REMOVE_POLICY',
      targetId: 'pol-empty',
    });
  });
});

describe('Section 4.7 route exception ops & Section 13.7 matcher shadowed[]', () => {
  it('places exceptions above parent, merges same-target exceptions, moves together on reorder, detaches, removes, and cascades delete', () => {
    let p = createEmptyProject('Exceptions');
    p = addRoute(p, {
      id: 'r-top',
      name: 'Top',
      matches: [{ kind: 'preset', preset: 'lan' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-ms',
      name: 'Microsoft',
      matches: [{ kind: 'ruleset', ruleSetId: 'bm7-microsoft' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-bottom',
      name: 'Bottom',
      matches: [{ kind: 'preset', preset: 'cn' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });

    // Add first exception -> placed immediately above r-ms
    p = addRouteException(p, {
      id: 'exc-1',
      parentRouteId: 'r-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'builtin', name: 'REJECT' },
    });
    expect(p.routes.map((r) => r.id)).toEqual(['r-top', 'exc-1', 'r-ms', 'r-bottom']);
    expect(p.routes[1].name).toBe('Microsoft 例外');
    expect(p.routes[1].exceptionOf).toBe('r-ms');

    // Add another match with SAME target -> merges into exc-1 (deduping existing match)
    p = addRouteException(p, {
      parentRouteId: 'r-ms',
      matches: [
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' },
        { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
      ],
      target: { kind: 'builtin', name: 'REJECT' },
    });
    expect(p.routes.map((r) => r.id)).toEqual(['r-top', 'exc-1', 'r-ms', 'r-bottom']);
    expect(p.routes[1].matches).toHaveLength(2);

    // Dragging an exception directly is disallowed
    const afterExcDrag = reorderRoutes(p, 1, 3);
    expect(afterExcDrag.routes.map((r) => r.id)).toEqual(['r-top', 'exc-1', 'r-ms', 'r-bottom']);

    // Dragging parent r-ms (index 2) to top (index 0) moves [exc-1, r-ms] together
    p = reorderRoutes(p, 2, 0);
    expect(p.routes.map((r) => r.id)).toEqual(['exc-1', 'r-ms', 'r-top', 'r-bottom']);

    // Dragging parent r-ms (index 1) to bottom (index 3) moves [exc-1, r-ms] together
    p = reorderRoutes(p, 1, 3);
    expect(p.routes.map((r) => r.id)).toEqual(['r-top', 'r-bottom', 'exc-1', 'r-ms']);

    // removeExceptionMatch deletes 1 match, and deletes the exception route when empty
    let pRemoved = removeExceptionMatch(p, 'exc-1', 0);
    expect(pRemoved.routes.find((r) => r.id === 'exc-1')?.matches).toHaveLength(1);
    pRemoved = removeExceptionMatch(pRemoved, 'exc-1', 0);
    expect(pRemoved.routes.some((r) => r.id === 'exc-1')).toBe(false);

    // detachRouteException turns it into a regular route
    const pDetached = detachRouteException(p, 'exc-1');
    expect(pDetached.routes.find((r) => r.id === 'exc-1')?.exceptionOf).toBeUndefined();

    // deleteRoute on parent also deletes attached exceptions
    const deleted = deleteRoute(p, 'r-ms');
    expect(deleted.project.routes.map((r) => r.id)).toEqual(['r-top', 'r-bottom']);
  });

  it('testRuleMatch continues scanning after first hit and returns shadowed competing rules (excluding FINAL)', () => {
    const conf = `
[Rule]
RULE-SET,https://example.com/ai.list,AI
RULE-SET,https://example.com/ms.list,PROXY
DOMAIN-SUFFIX,bing.com,DIRECT
FINAL,DIRECT
`;
    const parsed = parseShadowrocketConf(conf, 'ShadowTest');
    const trace = testRuleMatch(parsed, 'www.bing.com', {
      'https://example.com/ai.list': ['DOMAIN-SUFFIX,bing.com'],
      'https://example.com/ms.list': ['DOMAIN-SUFFIX,bing.com', 'DOMAIN-SUFFIX,microsoft.com'],
    });

    expect(trace.matched).toBe(true);
    expect(trace.matchedRuleIndex).toBe(1);
    expect(trace.matchedRuleSummary).toBe('RULE-SET,https://example.com/ai.list,AI');
    expect(trace.checkedCount).toBe(1);
    expect(trace.shadowed).toHaveLength(2);
    expect(trace.shadowed![0]).toMatchObject({
      ruleIndex: 2,
      ruleSummary: 'RULE-SET,https://example.com/ms.list,PROXY',
      policy: 'PROXY',
      insideRuleSetLine: 'DOMAIN-SUFFIX,bing.com',
    });
    expect(trace.shadowed![1]).toMatchObject({
      ruleIndex: 3,
      ruleSummary: 'DOMAIN-SUFFIX,bing.com,DIRECT',
      policy: 'DIRECT',
    });
  });

  it('validates blank names, dangling exceptionOf, target-scoped raw catch-alls, airport-via-PROXY cycles, and delete warnings', () => {
    const p = makeValidProject();
    p.policies[0].name = '   ';
    p.routes.push(
      {
        id: 'r-orphan-exc',
        name: 'Orphan',
        matches: [{ kind: 'rule', type: 'DOMAIN', value: 'a.test' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
        exceptionOf: 'missing-parent',
      },
      {
        id: 'r-mh-catchall',
        name: 'MH Catchall',
        matches: [{ kind: 'raw', target: 'mihomo', line: 'MATCH,DIRECT' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'r-sr-only',
        name: 'SR Only',
        matches: [{ kind: 'raw', target: 'shadowrocket', line: 'DOMAIN,sr.test,PROXY' }],
        target: { kind: 'builtin', name: 'PROXY' },
        enabled: true,
      },
    );
    const issues = validateProject(p, VALID_SECRETS);
    expect(issues.some((i) => i.code === 'NAME_INVALID_CHARS' && i.ref.id === 'pol-tw-front')).toBe(true);
    expect(issues.some((i) => i.code === 'REF_DANGLING' && i.ref.id === 'r-orphan-exc')).toBe(true);
    // Shadowrocket-only route after a Mihomo-only MATCH must NOT be flagged unreachable
    expect(issues.some((i) => i.code === 'ROUTE_UNREACHABLE' && i.ref.id === 'r-sr-only')).toBe(false);

    // Airport landing via PROXY creates a cycle in Mihomo (PROXY uses all airport subs), while landing sub via PROXY does not
    const pProxyCycle = makeValidProject();
    pProxyCycle.chains.push({
      id: 'c-airport-proxy',
      name: 'AirportProxyLoop',
      landing: { kind: 'sub', subscriptionId: 'sub-a', nodeName: '美国 专线 03' },
      via: { kind: 'builtin', name: 'PROXY' },
    });
    pProxyCycle.chains.push({
      id: 'c-landing-proxy',
      name: 'LandingProxyOk',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '美西 VPS' },
      via: { kind: 'builtin', name: 'PROXY' },
    });
    const proxyIssues = validateProject(pProxyCycle, VALID_SECRETS).filter((i) => i.code === 'CHAIN_CYCLE');
    expect(proxyIssues.some((i) => i.ref.id === 'c-airport-proxy')).toBe(true);
    expect(proxyIssues.some((i) => i.ref.id === 'c-landing-proxy')).toBe(false);

    // ops.ts delete warnings & safety guards
    const pOps = makeValidProject();
    pOps.policies.push({
      id: 'pol-wrapper',
      name: 'Wrapper',
      type: 'select',
      members: [{ kind: 'policy', policyId: 'pol-tw-front' }],
      healthCheck: { ...DEFAULT_HEALTH_CHECK },
    });
    expect(deletePolicy(pOps, 'pol-tw-front').warnings.some((w) => w.includes('Wrapper'))).toBe(true);
    expect(deleteChain(pOps, 'chain-tw').warnings.some((w) => w.includes('Final'))).toBe(true);
    pOps.manualNodes.push({
      id: 'm-1',
      name: 'Manual1',
      uriSecretRef: 'sec-m1',
      meta: { name: 'Manual1', type: 'ss' },
    });
    pOps.final = { kind: 'node', node: { kind: 'manual', manualNodeId: 'm-1' } };
    expect(deleteManualNode(pOps, 'm-1').warnings.some((w) => w.includes('Final'))).toBe(true);
    // reorderRoutes with NaN returns project unchanged without throwing
    expect(reorderRoutes(pOps, 0, Number.NaN)).toBe(pOps);
    // addRouteException refuses nesting an exception on an exception
    const pWithExc = addRouteException(pOps, {
      id: 'exc-top',
      parentRouteId: 'route-ai',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'x.test' }],
      target: { kind: 'builtin', name: 'DIRECT' },
    });
    expect(
      addRouteException(pWithExc, {
        parentRouteId: 'exc-top',
        matches: [{ kind: 'rule', type: 'DOMAIN', value: 'y.test' }],
        target: { kind: 'builtin', name: 'REJECT' },
      }),
    ).toBe(pWithExc);
  });
});

describe('validateProject: half-done changes', () => {
  function half(): Project {
    let p = createEmptyProject('Half');
    const node = { kind: 'node' as const, node: { kind: 'manual' as const, manualNodeId: 'm1' } };
    p = {
      ...p,
      manualNodes: [{ id: 'm1', name: 'VPS', type: 'ss', server: '1.2.3.4', port: 443, params: {} } as unknown as Project['manualNodes'][number]],
      policies: [
        { id: 'front', name: '美国前置', type: 'fallback', members: [{ kind: 'builtin', name: 'DIRECT' }], healthCheck: DEFAULT_HEALTH_CHECK },
        { id: 'ai', name: 'AI', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }], healthCheck: DEFAULT_HEALTH_CHECK },
        { id: 'used', name: 'Used', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }], healthCheck: DEFAULT_HEALTH_CHECK },
      ],
      chains: [{ id: 'c1', name: 'VPS 出口', landing: node.node, via: { kind: 'policy', policyId: 'front' } }],
      final: { kind: 'policy', policyId: 'used' },
    };
    return p;
  }

  it('reminds about a group and a chain that nothing uses, not about the unused chain’s 前置', () => {
    const issues = validateProject(half()).filter((i) => i.code.startsWith('UNUSED_'));
    expect(issues.map((i) => [i.code, i.ref.id, i.severity])).toEqual([
      ['UNUSED_POLICY', 'ai', 'warning'],
      ['UNUSED_CHAIN', 'c1', 'warning'],
    ]);
  });

  it('is quiet once they are used', () => {
    const p = half();
    const done: Project = {
      ...p,
      policies: p.policies.map((x) =>
        x.id === 'ai' ? { ...x, members: [{ kind: 'chain', chainId: 'c1' }, ...x.members] } : x,
      ),
      final: { kind: 'policy', policyId: 'ai' },
    };
    // 'used' is now unused instead
    expect(validateProject(done).filter((i) => i.code.startsWith('UNUSED_')).map((i) => i.ref.id)).toEqual(['used']);
  });
});
