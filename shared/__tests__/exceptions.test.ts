import { describe, expect, it } from 'vitest';
import { analyzeRoutes } from '../analysis';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importConfig } from '../import';
import { DEFAULT_HEALTH_CHECK, createEmptyProject } from '../model/defaults';
import {
  addRoute,
  addRouteException,
  deleteRoute,
  detachRouteException,
  removeExceptionMatch,
  reorderRoutes,
} from '../model/ops';
import type { Project } from '../model/types';

const MS_SR_URL =
  'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Microsoft/Microsoft.list';
const MS_MIHOMO_URL =
  'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Microsoft/Microsoft.yaml';

const MS_SR_CONTENT = [
  '# Microsoft rules',
  'DOMAIN-SUFFIX,bing.com',
  'DOMAIN-SUFFIX,microsoft.com',
  'DOMAIN,copilot.microsoft.com',
].join('\n');

const MS_MIHOMO_CONTENT = [
  'payload:',
  '  - DOMAIN-SUFFIX,bing.com',
  '  - DOMAIN-SUFFIX,microsoft.com',
  '  - DOMAIN,copilot.microsoft.com',
].join('\n');

const SECRETS: Record<string, string> = {
  'sec-vps': 'https://vps.example.com/sub?token=VVV',
  'sec-a': 'https://a.example.com/sub?token=AAA',
};

function makeBaseProject(): Project {
  const project = createEmptyProject('Exceptions Test');
  project.id = 'proj-exc';
  project.createdAt = '2026-01-01T00:00:00.000Z';
  project.updatedAt = '2026-01-01T00:00:00.000Z';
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
        nodes: [{ name: '美西 VPS', type: 'vless', region: 'US' }],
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
          { name: '美国 专线 01', type: 'trojan', region: 'US' },
          { name: '美国 专线 02', type: 'trojan', region: 'US' },
        ],
      },
    },
  ];
  project.policies = [
    {
      id: 'pol-usw-front',
      name: '美西 前置',
      type: 'fallback',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-a'],
            keywordGroups: [['美国', 'US'], ['专线']],
            excludeKeywords: [],
          },
        },
      ],
      healthCheck: { ...DEFAULT_HEALTH_CHECK },
      role: 'front',
    },
    {
      id: 'pol-proxy',
      name: '代理',
      type: 'select',
      members: [{ kind: 'policy', policyId: 'pol-usw-front' }],
      healthCheck: { ...DEFAULT_HEALTH_CHECK },
      role: 'general',
    },
  ];
  project.chains = [
    {
      id: 'chain-usw',
      name: '美西 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '美西 VPS' },
      via: { kind: 'policy', policyId: 'pol-usw-front' },
    },
  ];
  project.settings.ruleSets = [
    {
      id: 'bm7-microsoft',
      name: 'Microsoft',
      category: '苹果与微软',
      shadowrocketUrl: MS_SR_URL,
      mihomo: {
        url: MS_MIHOMO_URL,
        behavior: 'classical',
        format: 'yaml',
      },
    },
  ];

  let p = addRoute(project, {
    id: 'route-lan',
    name: '局域网',
    matches: [{ kind: 'preset', preset: 'lan' }],
    target: { kind: 'builtin', name: 'DIRECT' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'route-ms',
    name: 'Microsoft',
    matches: [{ kind: 'ruleset', ruleSetId: 'bm7-microsoft' }],
    target: { kind: 'policy', policyId: 'pol-proxy' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'route-cn',
    name: '国内',
    matches: [{ kind: 'preset', preset: 'cn' }],
    target: { kind: 'builtin', name: 'DIRECT' },
    enabled: true,
  });
  p.final = { kind: 'chain', chainId: 'chain-usw' };
  return p;
}

describe('Section 4.7 & 14.1 route exceptions', () => {
  it('1. creating an exception places it directly above its parent route', () => {
    const base = makeBaseProject();
    const next = addRouteException(base, {
      id: 'exc-bing',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });

    expect(next.routes.map((r) => r.id)).toEqual([
      'route-lan',
      'exc-bing',
      'route-ms',
      'route-cn',
    ]);
    const exc = next.routes[1];
    expect(exc.name).toBe('Microsoft 例外');
    expect(exc.exceptionOf).toBe('route-ms');
    expect(exc.target).toEqual({ kind: 'chain', chainId: 'chain-usw' });
  });

  it('2. dragging the parent route moves its attached exceptions together with it', () => {
    let p = makeBaseProject();
    p = addRouteException(p, {
      id: 'exc-usw',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });
    p = addRouteException(p, {
      id: 'exc-direct',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' }],
      target: { kind: 'builtin', name: 'DIRECT' },
    });
    // [route-lan, exc-usw, exc-direct, route-ms, route-cn]
    expect(p.routes.map((r) => r.id)).toEqual([
      'route-lan',
      'exc-usw',
      'exc-direct',
      'route-ms',
      'route-cn',
    ]);

    // Dragging an exception directly is a no-op
    expect(reorderRoutes(p, 1, 4).routes.map((r) => r.id)).toEqual([
      'route-lan',
      'exc-usw',
      'exc-direct',
      'route-ms',
      'route-cn',
    ]);

    // Drag parent route-ms (index 3) to top (index 0)
    const movedUp = reorderRoutes(p, 3, 0);
    expect(movedUp.routes.map((r) => r.id)).toEqual([
      'exc-usw',
      'exc-direct',
      'route-ms',
      'route-lan',
      'route-cn',
    ]);

    // Drag parent route-ms (index 2) to bottom (index 4)
    const movedDown = reorderRoutes(movedUp, 2, 4);
    expect(movedDown.routes.map((r) => r.id)).toEqual([
      'route-lan',
      'route-cn',
      'exc-usw',
      'exc-direct',
      'route-ms',
    ]);
  });

  it('3. multiple exceptions under the same parent with the same target automatically merge', () => {
    let p = makeBaseProject();
    p = addRouteException(p, {
      id: 'exc-usw',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });
    p = addRouteException(p, {
      parentRouteId: 'route-ms',
      matches: [
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }, // duplicate ignored
        { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
      ],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });

    const exceptions = p.routes.filter((r) => r.exceptionOf === 'route-ms');
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0].id).toBe('exc-usw');
    expect(exceptions[0].matches).toEqual([
      { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' },
      { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
    ]);

    // Removing matches works and deletes the exception route once empty
    p = removeExceptionMatch(p, 'exc-usw', 0);
    expect(p.routes.find((r) => r.id === 'exc-usw')?.matches).toHaveLength(1);
    p = removeExceptionMatch(p, 'exc-usw', 0);
    expect(p.routes.some((r) => r.id === 'exc-usw')).toBe(false);
  });

  it('4. deleting the parent route deletes its attached exceptions (unless detached)', () => {
    let p = makeBaseProject();
    p = addRouteException(p, {
      id: 'exc-stay-attached',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });
    p = addRouteException(p, {
      id: 'exc-detached',
      parentRouteId: 'route-ms',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' }],
      target: { kind: 'builtin', name: 'DIRECT' },
    });
    p = detachRouteException(p, 'exc-detached');

    const { project: afterDelete } = deleteRoute(p, 'route-ms');
    expect(afterDelete.routes.map((r) => r.id)).toEqual([
      'route-lan',
      'exc-detached',
      'route-cn',
    ]);
  });

  it('5. both Mihomo and Shadowrocket compilers emit exception lines before the parent RULE-SET line', () => {
    const p = addRouteException(makeBaseProject(), {
      id: 'exc-bing',
      parentRouteId: 'route-ms',
      matches: [
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' },
        { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
      ],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });

    const mihomo = compileMihomo(p, SECRETS);
    const mBingIdx = mihomo.yaml.indexOf('"DOMAIN-SUFFIX,bing.com,美西 出口"');
    const mCopilotIdx = mihomo.yaml.indexOf('"DOMAIN,copilot.microsoft.com,美西 出口"');
    const mRuleSetIdx = mihomo.yaml.indexOf('"RULE-SET,Microsoft,代理"');
    expect(mBingIdx).toBeGreaterThan(-1);
    expect(mCopilotIdx).toBeGreaterThan(mBingIdx);
    expect(mRuleSetIdx).toBeGreaterThan(mCopilotIdx);

    const sr = compileShadowrocket(p, SECRETS);
    const srCommentIdx = sr.conf.indexOf('# Microsoft 例外（例外：Microsoft）');
    const srBingIdx = sr.conf.indexOf('DOMAIN-SUFFIX,bing.com,美西 出口');
    const srCopilotIdx = sr.conf.indexOf('DOMAIN,copilot.microsoft.com,美西 出口');
    const srRuleSetIdx = sr.conf.indexOf(`RULE-SET,${MS_SR_URL},代理`);
    expect(srCommentIdx).toBeGreaterThan(-1);
    expect(srBingIdx).toBeGreaterThan(srCommentIdx);
    expect(srCopilotIdx).toBeGreaterThan(srBingIdx);
    expect(srRuleSetIdx).toBeGreaterThan(srCopilotIdx);
  });

  it('6. importConfig with ruleSetContents recognizes the structure back as an exception for both targets', () => {
    const p = addRouteException(makeBaseProject(), {
      id: 'exc-bing',
      parentRouteId: 'route-ms',
      matches: [
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' },
        { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
      ],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });

    // Strip metadata lines so heuristic import + ruleSetContents inference runs
    const mihomoBody = compileMihomo(p, SECRETS).yaml.split('\n').slice(1).join('\n');
    const srBody = compileShadowrocket(p, SECRETS).conf.split('\n').slice(1).join('\n');

    const mImported = importConfig(mihomoBody, {
      ruleSetContents: {
        [MS_MIHOMO_URL]: MS_MIHOMO_CONTENT,
      },
    });
    expect(mImported.restoredFromMeta).toBe(false);
    const mParent = mImported.project.routes.find((r) =>
      r.matches.some((m) => m.kind === 'ruleset' && m.ruleSetId === 'bm7-microsoft'),
    );
    const mExc = mImported.project.routes.find((r) =>
      r.matches.some((m) => m.kind === 'rule' && m.value === 'bing.com'),
    );
    expect(mParent).toBeDefined();
    expect(mExc).toBeDefined();
    expect(mExc!.exceptionOf).toBe(mParent!.id);

    const srImported = importConfig(srBody, {
      ruleSetContents: {
        [MS_SR_URL]: MS_SR_CONTENT,
      },
    });
    expect(srImported.restoredFromMeta).toBe(false);
    const srParent = srImported.project.routes.find((r) =>
      r.matches.some((m) => m.kind === 'ruleset' && m.ruleSetId === 'bm7-microsoft'),
    );
    const srExc = srImported.project.routes.find((r) =>
      r.matches.some((m) => m.kind === 'rule' && m.value === 'bing.com'),
    );
    expect(srParent).toBeDefined();
    expect(srExc).toBeDefined();
    expect(srExc!.exceptionOf).toBe(srParent!.id);
  });

  it('7. analyzeRoutes does NOT report the exception shadowing its parent as a RULE_SHADOWED problem', () => {
    const p = addRouteException(makeBaseProject(), {
      id: 'exc-bing',
      parentRouteId: 'route-ms',
      matches: [
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' },
        { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
      ],
      target: { kind: 'chain', chainId: 'chain-usw' },
    });

    const srAnalysis = analyzeRoutes(p, 'shadowrocket', {
      'bm7-microsoft': MS_SR_CONTENT,
    });
    const srShadowed = srAnalysis.issues.filter(
      (i) =>
        i.code === 'RULE_SHADOWED' &&
        i.ref.id === 'route-ms' &&
        i.byRouteId === 'exc-bing',
    );
    expect(srShadowed).toEqual([]);

    const mihomoAnalysis = analyzeRoutes(p, 'mihomo', {
      'bm7-microsoft': MS_MIHOMO_CONTENT,
    });
    const mShadowed = mihomoAnalysis.issues.filter(
      (i) =>
        i.code === 'RULE_SHADOWED' &&
        i.ref.id === 'route-ms' &&
        i.byRouteId === 'exc-bing',
    );
    expect(mShadowed).toEqual([]);
  });

  it('8. inferRouteExceptions matches leading-dot DOMAIN-SUFFIX lines and preserves case in DOMAIN-REGEX', () => {
    const yaml = `
proxy-groups:
  - name: "US-Exit"
    type: select
    proxies: ["DIRECT"]
  - name: "General"
    type: select
    proxies: ["DIRECT"]
rule-providers:
  Custom:
    type: http
    behavior: classical
    format: yaml
    url: "https://example.com/custom.yaml"
    path: "./rules/custom.yaml"
    interval: 86400
rules:
  - "DOMAIN-SUFFIX,bing.com,US-Exit"
  - "DOMAIN-REGEX,^API\\\\.Example\\\\.,US-Exit"
  - "RULE-SET,Custom,General"
  - "MATCH,DIRECT"
`;
    const imported = importConfig(yaml, {
      ruleSetContents: {
        'https://example.com/custom.yaml': 'payload:\n  - DOMAIN-SUFFIX,.bing.com\n  - DOMAIN-REGEX,^API\\.Example\\.\n',
      },
    });
    const parent = imported.project.routes.find((r) => r.matches.some((m) => m.kind === 'ruleset'))!;
    const exc = imported.project.routes.find((r) => r.matches.some((m) => m.kind === 'rule'))!;
    expect(exc.exceptionOf).toBe(parent.id);

    // Different-case DOMAIN-REGEX must NOT falsely match
    const mismatch = importConfig(yaml, {
      ruleSetContents: {
        'https://example.com/custom.yaml': 'payload:\n  - DOMAIN-SUFFIX,.bing.com\n  - DOMAIN-REGEX,^api\\.example\\.\n',
      },
    });
    expect(mismatch.project.routes.every((r) => r.exceptionOf === undefined)).toBe(true);
  });
});
