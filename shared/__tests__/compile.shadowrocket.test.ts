import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importConfig } from '../import';
import { decodeMetaHeader, META_HEADER_PREFIX } from '../meta';
import { createEmptyProject } from '../model/defaults';
import { addChain, addManualNode, addPolicy, addRoute, addSubscription, setFinalExit, setRouteExits } from '../model/ops';
import type { ChecklistItem, Project } from '../model/types';
import { parseShadowrocketConf } from '../parser';
import { __setRegExpModifierSupportForTest, compileShadowrocketRegex } from '../shadowrocket-spec';
import { validateShadowrocketConfig } from '../validator';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.resolve(__dirname, '../__golden__');

function loadGoldenProject(): Project {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.project.json'), 'utf8')) as Project;
}

function loadGoldenSecrets(): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.secrets.json'), 'utf8')) as Record<string, string>;
}

function loadGoldenChecklist(): ChecklistItem[] {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.checklist.json'), 'utf8')) as ChecklistItem[];
}

describe('compileShadowrocket', () => {
  it('matches golden vps-airport.shadowrocket.conf byte-for-byte and checklist.json exactly', () => {
    const project = loadGoldenProject();
    const secrets = loadGoldenSecrets();
    const expectedFull = fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.shadowrocket.conf'), 'utf8');
    const expectedChecklist = loadGoldenChecklist();

    const { conf, checklist, warnings } = compileShadowrocket(project, secrets);

    const actualNl = conf.indexOf('\n');
    const expectedNl = expectedFull.indexOf('\n');
    const actualMetaLine = conf.slice(0, actualNl);
    const actualBody = conf.slice(actualNl + 1);
    const expectedBody = expectedFull.slice(expectedNl + 1);

    expect(actualMetaLine.startsWith(META_HEADER_PREFIX)).toBe(true);
    expect(actualBody).toBe(expectedBody);
    expect(checklist).toEqual(expectedChecklist);

    // Zero errors from compiler or validateShadowrocketConfig
    const errors = warnings.filter((w) => w.severity === 'error');
    expect(errors).toEqual([]);

    // Re-parsing the compiled config must also pass validateShadowrocketConfig with zero errors
    const reparsed = parseShadowrocketConf(conf, project.name);
    const revalErrors = validateShadowrocketConfig(reparsed).filter((i) => i.severity === 'error');
    expect(revalErrors).toEqual([]);
  });

  it('embeds valid metadata header with zero secret leakage', () => {
    const project = loadGoldenProject();
    const secrets = loadGoldenSecrets();

    const { conf, checklist } = compileShadowrocket(project, secrets);
    const metaLine = conf.slice(0, conf.indexOf('\n'));

    for (const secretVal of Object.values(secrets)) {
      expect(metaLine).not.toContain(secretVal);
      expect(JSON.stringify(checklist)).not.toContain(secretVal);
    }

    const decoded = decodeMetaHeader(conf);
    expect(decoded).not.toBeNull();
    expect(decoded!.hashMatches).toBe(true);

    const projectRaw = fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.project.json'), 'utf8');
    const decodedJson = JSON.stringify(decoded!.project);
    for (const secretVal of Object.values(secrets)) {
      const host = new URL(secretVal).host;
      expect(projectRaw).not.toContain(secretVal);
      expect(projectRaw).not.toContain(host);
      expect(decodedJson).not.toContain(secretVal);
      expect(decodedJson).not.toContain(host);
    }
  });

  it('splits multi-subscription filter into "<group> · <sub>" subgroups and parent referencing them', () => {
    const project = loadGoldenProject();
    const secrets = loadGoldenSecrets();

    const { conf } = compileShadowrocket(project, secrets);
    const reparsed = parseShadowrocketConf(conf);

    const groupNames = reparsed.proxyGroups.map((g) => g.name);
    expect(groupNames).toEqual([
      'TW 前置',
      '美西 前置',
      'TW 出口',
      '美西 出口',
      '辅助 · 美西 前置 · 机场A',
      '辅助 · 美西 前置 · 机场B',
    ]);

    const subA = reparsed.proxyGroups.find((g) => g.name === '辅助 · 美西 前置 · 机场A')!;
    const subB = reparsed.proxyGroups.find((g) => g.name === '辅助 · 美西 前置 · 机场B')!;
    const parent = reparsed.proxyGroups.find((g) => g.name === '美西 前置')!;

    expect(subA.type).toBe('fallback');
    expect(subA).toMatchObject({ members: ['机场A'], extraParams: { use: 'true' } });
    expect(subB).toMatchObject({ members: ['机场B'], extraParams: { use: 'true' } });
    expect(conf).not.toContain('policy-path=');
    expect(parent.members).toEqual(['辅助 · 美西 前置 · 机场A', '辅助 · 美西 前置 · 机场B']);
    expect(parent.policyPath).toBeUndefined();
    expect(parent.timeout).toBe(5);
  });

  it('emits manual nodes into [Proxy] section and passes validateShadowrocketConfig cleanly', () => {
    let project = createEmptyProject('Manual SR');
    project = addManualNode(project, {
      id: 'mn-1',
      name: '自建SS',
      uriSecretRef: 'sec-mn-1',
      meta: { name: '自建SS', type: 'ss', server: '1.2.3.4', port: 8388 },
    });
    project = addPolicy(project, {
      id: 'pol-1',
      name: '手动组',
      type: 'select',
      members: [{ kind: 'node', node: { kind: 'manual', manualNodeId: 'mn-1' } }],
    });
    project = setFinalExit(project, { kind: 'policy', policyId: 'pol-1' });

    const ssAuth = Buffer.from('aes-256-gcm:my-secret-pw').toString('base64');
    const { conf, warnings } = compileShadowrocket(project, {
      'sec-mn-1': `ss://${ssAuth}@1.2.3.4:8388#%E8%87%AA%E5%BB%BASS`,
    });

    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    expect(conf).toContain('[Proxy]\n自建SS = ss, 1.2.3.4, 8388, encrypt-method=aes-256-gcm, password=my-secret-pw');

    const reparsed = parseShadowrocketConf(conf);
    expect(validateShadowrocketConfig(reparsed).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('compiles multi-exit route auto-created policy group (Section 4.6)', () => {
    let project = loadGoldenProject();
    project = addRoute(project, {
      id: 'route-multi',
      name: '流媒体',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'netflix.com' }],
      target: { kind: 'chain', chainId: 'chain-tw' },
      enabled: true,
    });
    project = setRouteExits(
      project,
      'route-multi',
      [
        { kind: 'chain', chainId: 'chain-tw' },
        { kind: 'chain', chainId: 'chain-usw' },
      ],
      'url-test',
    );

    const { conf, warnings } = compileShadowrocket(project, loadGoldenSecrets());
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);

    expect(conf).toContain(
      '流媒体 出口组 = url-test,TW 出口,美西 出口,url=http://www.gstatic.com/generate_204,interval=300,tolerance=50,timeout=5',
    );
    expect(conf).toContain('# 流媒体\nDOMAIN-SUFFIX,netflix.com,流媒体 出口组');
  });

  it('converts legacy landing modes to home subscriptions, skips Mihomo-only rules with warnings, and preserves passthrough sections', () => {
    let project = createEmptyProject('SR Edge Cases');
    project = addSubscription(project, {
      id: 'sub-vps',
      name: 'VPS',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
      shadowrocketMode: 'policy-path', // intentionally wrong mode for landing
    });
    project = addPolicy(project, {
      id: 'pol-lb',
      name: '均衡组',
      type: 'load-balance',
      loadBalanceStrategy: 'round-robin',
      members: [
        {
          kind: 'filter',
          filter: { subscriptionIds: ['sub-vps'], keywordGroups: [['VPS']], excludeKeywords: ['旧'] },
        },
      ],
    });
    project = addChain(project, {
      id: 'ch-1',
      name: 'VPS 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'TW VPS' },
      via: { kind: 'policy', policyId: 'pol-lb' },
    });
    project = addRoute(project, {
      id: 'r-1',
      name: '混合规则',
      matches: [
        { kind: 'rule', type: 'GEOSITE', value: 'youtube' },
        { kind: 'rule', type: 'PROCESS-NAME', value: 'curl' },
        { kind: 'rule', type: 'DOMAIN-REGEX', value: '^foo\\..*' },
        { kind: 'raw', target: 'shadowrocket', line: 'USER-AGENT,MicroMessenger*,DIRECT' },
        { kind: 'raw', target: 'mihomo', line: 'PROCESS-NAME,ssh,DIRECT' },
      ],
      target: { kind: 'chain', chainId: 'ch-1' },
      enabled: true,
    });
    project = setFinalExit(project, { kind: 'chain', chainId: 'ch-1' });
    project = {
      ...project,
      settings: {
        ...project.settings,
        ipv6: true,
        shadowrocket: {
          generalOverrides: { 'block-quic': 'always-allow' },
        },
      },
      passthrough: {
        shadowrocket: {
          general: [{ key: 'prefer-ipv6', value: 'true' }],
          sections: [
            { name: 'Host', lines: ['localhost = 127.0.0.1'] },
            { name: 'URL Rewrite', lines: ['^https?://g\\.cn https://www.google.com 302'] },
          ],
        },
      },
    };

    const { conf, warnings } = compileShadowrocket(project, {
      'sec-vps': 'https://vps.example.com/sub',
    });

    const codes = warnings.map((w) => w.code);
    expect(codes).not.toContain('CHAIN_LANDING_NOT_APP');
    expect(conf).toContain('均衡组 = load-balance,VPS,');
    expect(codes).toContain('SR_LB_STRATEGY_IGNORED');
    expect(codes.filter((c) => c === 'RULE_UNSUPPORTED_TARGET')).toHaveLength(3);

    expect(conf).toContain('ipv6 = true');
    expect(conf).toContain('block-quic = always-allow');
    expect(conf).toContain('prefer-ipv6 = true');
    expect(conf).toContain('USER-AGENT,MicroMessenger*,DIRECT');
    expect(conf).not.toContain('PROCESS-NAME,ssh,DIRECT');
    expect(conf).toContain('[Host]\nlocalhost = 127.0.0.1');
    expect(conf).toContain('[URL Rewrite]\n^https?://g\\.cn https://www.google.com 302');

    // Exclude lookahead in Shadowrocket filter
    expect(conf).toContain('policy-regex-filter=(?i)^(?!.*(?:旧)).*(?:VPS)');
  });

  it('formats exception route comments as "# <name>（例外：<parent>）" and applies RuleSetEntry.pin', () => {
    const project = loadGoldenProject();
    const pinnedSha = '1234567890abcdef1234567890abcdef12345678';
    const openai = project.settings.ruleSets.find((r) => r.id === 'bm7-openai')! as typeof project.settings.ruleSets[number] & {
      pin?: { ref: string; pinnedAt: string };
    };
    openai.pin = { ref: pinnedSha, pinnedAt: '2026-01-01T00:00:00.000Z' };

    const aiIdx = project.routes.findIndex((r) => r.id === 'route-ai');
    const exceptionRoute = {
      id: 'route-ai-ex',
      name: 'AI 服务 例外',
      matches: [{ kind: 'rule' as const, type: 'DOMAIN-SUFFIX' as const, value: 'bing.com' }],
      target: { kind: 'chain' as const, chainId: 'chain-tw' },
      enabled: true,
      exceptionOf: 'route-ai',
    };
    project.routes.splice(aiIdx, 0, exceptionRoute);

    const { conf, warnings } = compileShadowrocket(project, loadGoldenSecrets());
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    expect(conf).toContain('# AI 服务 例外（例外：AI 服务）\nDOMAIN-SUFFIX,bing.com,TW 出口\n# AI 服务\n');
    expect(conf).toContain(
      `RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/${pinnedSha}/rule/Shadowrocket/OpenAI/OpenAI.list,美西 出口`,
    );
  });

  it('allocates Shadowrocket subgroups in a global case-insensitive namespace and preserves the sources without exporting secrets', () => {
    let p = createEmptyProject('SR Collisions');
    p = addSubscription(p, { id: 'sub-a', name: '机场 · A', kind: 'airport', urlSecretRef: 'sa' });
    p = addSubscription(p, { id: 'sub-b', name: '机场B', kind: 'airport', urlSecretRef: 'sb' });
    p = addPolicy(p, {
      id: 'pol-auto',
      name: 'Auto',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: { subscriptionIds: ['sub-a', 'sub-b'], keywordGroups: [['HK']], excludeKeywords: [] },
        },
      ],
    });
    // Collides case-insensitively with Auto's generated subgroup "辅助 · Auto · 机场 · A"
    p = addPolicy(p, {
      id: 'pol-clash',
      name: '辅助 · auto · 机场 · a',
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }],
    });
    p = setFinalExit(p, { kind: 'policy', policyId: 'pol-auto' });

    const secrets = { sa: 'https://a.example.com/sub', sb: 'https://b.example.net/sub' };
    const { conf, warnings } = compileShadowrocket(p, secrets);
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);

    const reparsed = parseShadowrocketConf(conf);
    expect(validateShadowrocketConfig(reparsed).filter((i) => i.severity === 'error')).toEqual([]);
    const autoGroup = reparsed.proxyGroups.find((g) => g.name === 'Auto')!;
    expect(autoGroup.members).toEqual(['辅助 · Auto · 机场 · A 2', '辅助 · Auto · 机场B']);

    // Keep both home names despite a collision suffix and " · " in one name.
    const restored = importConfig(conf);
    expect(restored.restoredFromMeta).toBe(true);
    expect(restored.secrets).toEqual({});
    expect(restored.project.subscriptions.map(s => s.name)).toEqual(p.subscriptions.map(s => s.name));
  });

  it('handles direct node routes without cache, empty app-mode filters, DOMAIN-WILDCARD, and whitespace passwords', () => {
    let p = createEmptyProject('SR Fixes');
    p = addSubscription(p, {
      id: 'sub-app',
      name: 'AppSub',
      kind: 'airport',
      urlSecretRef: 's-app',
      shadowrocketMode: 'app',
    });
    p = addManualNode(p, {
      id: 'mn-space',
      name: 'SpaceTrojan',
      uriSecretRef: 's-mn',
      meta: { name: 'SpaceTrojan', type: 'trojan', server: 't.example.com', port: 443 },
    });
    p = addPolicy(p, {
      id: 'pol-all-app',
      name: 'AllApp',
      type: 'url-test',
      members: [{ kind: 'filter', filter: { subscriptionIds: ['sub-app'], keywordGroups: [], excludeKeywords: [] } }],
    });
    p = addRoute(p, {
      id: 'r-wc',
      name: 'Wildcard',
      matches: [{ kind: 'rule', type: 'DOMAIN-WILDCARD', value: '*.example.com' }],
      target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-app', nodeName: 'HK Direct' } },
      enabled: true,
    });
    p = setFinalExit(p, { kind: 'policy', policyId: 'pol-all-app' });

    const { conf, warnings } = compileShadowrocket(p, {
      's-mn': 'trojan://%20secret%20@t.example.com:443#SpaceTrojan',
    });
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    expect(conf).toContain('AllApp = url-test,AppSub,policy-regex-filter=(?i)^(?!.*(?:^SpaceTrojan$)).*(?:.*)');
    expect(conf).toContain('DOMAIN-WILDCARD,*.example.com,辅助 · 单节点 · AppSub · HK Direct');
    expect(conf).toContain('SpaceTrojan = trojan, t.example.com, 443, password= secret \n');

    // Empty app-mode filter with NO foreign subscriptions or manual nodes keeps plain `.*`
    let pSolo = createEmptyProject('Solo App');
    pSolo = addSubscription(pSolo, {
      id: 'sub-app',
      name: 'AppSub',
      kind: 'airport',
      urlSecretRef: 's-app',
      shadowrocketMode: 'app',
    });
    pSolo = addPolicy(pSolo, {
      id: 'pol-all-app',
      name: 'AllApp',
      type: 'url-test',
      members: [{ kind: 'filter', filter: { subscriptionIds: ['sub-app'], keywordGroups: [], excludeKeywords: [] } }],
    });
    pSolo = setFinalExit(pSolo, { kind: 'policy', policyId: 'pol-all-app' });
    expect(compileShadowrocket(pSolo, {}).conf).toContain('AllApp = url-test,AppSub,policy-regex-filter=.*');

    // Meta-stripped import preserves trailing space in [Proxy] password
    const stripped = conf.slice(conf.indexOf('\n') + 1);
    const imported = importConfig(stripped);
    const mn = imported.project.manualNodes.find((m) => m.name === 'SpaceTrojan')!;
    expect(imported.secrets[mn.uriSecretRef]).toContain('%20secret%20@');
  });
});

describe('compileShadowrocket · review round 5', () => {
  it('refuses a manual node whose password holds a comma instead of exporting it cut short', () => {
    let p = createEmptyProject('comma');
    for (const [id, name] of [['m1', 'Comma'], ['m2', 'Plain']] as const) {
      p = addManualNode(p, { id, name, uriSecretRef: `s-${id}`, meta: { name, type: 'trojan', server: 'proxy.example.com', port: 443 } });
    }
    const { conf, warnings } = compileShadowrocket(p, {
      's-m1': 'trojan://abc%2Cdef@proxy.example.com:443#Comma',
      's-m2': 'trojan://abcdef@proxy.example.com:443#Plain',
    });
    const err = warnings.find((w) => w.code === 'UNSUPPORTED_MANUAL_NODE');
    expect(err?.severity).toBe('error');
    expect(err?.message).toContain('password');
    expect(err?.message).not.toContain('abc');
    expect(conf).not.toContain('password=abc,');
    expect(conf).toContain('Plain = trojan, proxy.example.com, 443, password=abcdef');
  });
});

describe('Fix I.2 · Shadowrocket App-mode cross-subscription & self-loop safeguard', () => {
  function buildAirportAndLandingProject(airportMode: 'app' | 'policy-path'): Project {
    let p = createEmptyProject('App Mode Safeguard');
    p = addSubscription(p, {
      id: 'sub-airport',
      name: 'airport',
      kind: 'airport',
      urlSecretRef: 'sec-airport',
      shadowrocketMode: airportMode,
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: '🇺🇸 美国 01', type: 'trojan', region: 'US' },
          { name: '🇺🇸 US 02', type: 'trojan', region: 'US' },
          { name: '🇦🇺 Australia 01', type: 'trojan', region: 'AU' },
          { name: '🇭🇰 香港 01', type: 'trojan', region: 'HK' },
          { name: '🇯🇵 日本 01', type: 'trojan', region: 'JP' },
        ],
      },
    });
    p = addSubscription(p, {
      id: 'sub-landing',
      name: 'hinet-edge',
      kind: 'landing',
      urlSecretRef: 'sec-landing',
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: '🇺🇸 AT&T 美西', type: 'vless', region: 'US' },
          { name: '🇹🇼 HiNet 香港中转', type: 'vless', region: 'TW' },
          { name: '🇹🇼 HiNet 日本中转', type: 'vless', region: 'TW' },
          { name: '🇹🇼 HiNet 直连 Hy2', type: 'hysteria2', region: 'TW' },
        ],
      },
    });

    p = addPolicy(p, {
      id: 'pol-us-front',
      name: '美国前置',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-airport'],
            keywordGroups: [['美国', '美國', 'US', 'United States', '🇺🇸']],
            excludeKeywords: ['剩余', '到期'],
          },
        },
      ],
    });
    p = addPolicy(p, {
      id: 'pol-hk-front',
      name: '香港前置',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-airport'],
            keywordGroups: [['香港', 'HK', '🇭🇰']],
            excludeKeywords: [],
          },
        },
      ],
    });
    p = addPolicy(p, {
      id: 'pol-jp-front',
      name: '日本前置',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-airport'],
            keywordGroups: [['日本', 'JP', '🇯🇵']],
            excludeKeywords: [],
          },
        },
      ],
    });

    p = addChain(p, {
      id: 'ch-us',
      name: '美西落地',
      landing: { kind: 'sub', subscriptionId: 'sub-landing', nodeName: '🇺🇸 AT&T 美西' },
      via: { kind: 'policy', policyId: 'pol-us-front' },
    });
    p = addChain(p, {
      id: 'ch-hk',
      name: 'HiNet 香港',
      landing: { kind: 'sub', subscriptionId: 'sub-landing', nodeName: '🇹🇼 HiNet 香港中转' },
      via: { kind: 'policy', policyId: 'pol-hk-front' },
    });
    p = addChain(p, {
      id: 'ch-jp',
      name: 'HiNet 日本',
      landing: { kind: 'sub', subscriptionId: 'sub-landing', nodeName: '🇹🇼 HiNet 日本中转' },
      via: { kind: 'policy', policyId: 'pol-jp-front' },
    });
    p = setFinalExit(p, { kind: 'chain', chainId: 'ch-us' });
    return p;
  }

  it('auto-excludes colliding VPS landing nodes on App-mode front groups and prevents self-loops', () => {
    const p = buildAirportAndLandingProject('app');
    const { conf, warnings } = compileShadowrocket(p, {});

    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    const selfLoopWarnings = warnings.filter((w) => w.code === 'SR_APP_SELF_LOOP_EXCLUDED');
    expect(selfLoopWarnings).toHaveLength(3);

    const reparsed = parseShadowrocketConf(conf);
    expect(validateShadowrocketConfig(reparsed).filter((i) => i.severity === 'error')).toEqual([]);

    const allNodes = [
      ...p.subscriptions[0].cache!.nodes,
      ...p.subscriptions[1].cache!.nodes,
    ];

    const checkGroup = (groupName: string, expectedMatches: string[]) => {
      const grp = reparsed.proxyGroups.find((g) => g.name === groupName)!;
      expect(grp).toBeDefined();
      expect(grp.policyRegexFilter).toBeDefined();
      expect(grp.policyRegexFilter).not.toContain(',');
      const re = compileShadowrocketRegex(grp.policyRegexFilter!);
      const matched = allNodes.filter((n) => re.test(n.name)).map((n) => n.name);
      expect(matched).toEqual(expectedMatches);
    };

    checkGroup('美国前置', ['🇺🇸 美国 01', '🇺🇸 US 02']);
    checkGroup('香港前置', ['🇭🇰 香港 01']);
    checkGroup('日本前置', ['🇯🇵 日本 01']);
  });

  it('scopes old policy-path airports and excludes landings even for global regex evaluation', () => {
    const p = addPolicy(buildAirportAndLandingProject('policy-path'), {
      id: 'pol-all', name: '全部机场节点', type: 'url-test',
      members: [{ kind: 'filter', filter: { subscriptionIds: ['sub-airport'], keywordGroups: [], excludeKeywords: [] } }],
    });
    const { conf, warnings } = compileShadowrocket(p, {
      'sec-airport': 'https://airport.example.com/sub',
    });

    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    expect(warnings.some((w) => w.code === 'SR_APP_SELF_LOOP_EXCLUDED')).toBe(true);
    expect(warnings.some((w) => w.code === 'SR_APP_FILTER_GLOBAL')).toBe(false);

    const reparsed = parseShadowrocketConf(conf);
    const usGrp = reparsed.proxyGroups.find((g) => g.name === '美国前置')!;
    expect(usGrp.policyPath).toBeUndefined();
    expect(usGrp).toMatchObject({ members: [p.subscriptions[0].name], extraParams: { use: 'true' } });
    const re = compileShadowrocketRegex(usGrp.policyRegexFilter!);
    expect(re.test('🇺🇸 AT&T 美西')).toBe(false);
    expect(re.test('🇺🇸 美国 01')).toBe(true);
    const restored = importConfig(conf);
    expect(restored.project.subscriptions.every(s => !s.cache)).toBe(true);
    const again = compileShadowrocket(restored.project, restored.secrets);
    const roundTrip = parseShadowrocketConf(again.conf);
    for (const parsed of [reparsed, roundTrip]) {
      const all = parsed.proxyGroups.find(g => g.name === '全部机场节点')!;
      const matches = compileShadowrocketRegex(all.policyRegexFilter!);
      expect(p.subscriptions.flatMap(s => s.cache!.nodes).filter(n => matches.test(n.name)))
        .toEqual(p.subscriptions[0].cache!.nodes);
    }
  });

  it('handles multi-sub App subgroups, transitive chain deps, commas, case-only collisions, and same-name collisions safely', () => {
    let p = createEmptyProject('App Edge Cases');
    p = addSubscription(p, {
      id: 'sub-a',
      name: 'AirportA',
      kind: 'airport',
      urlSecretRef: 'sa',
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: 'US-01', type: 'ss' },
          { name: 'us-case', type: 'ss' },
          { name: 'US-Shared', type: 'ss' },
        ],
      },
    });
    p = addSubscription(p, {
      id: 'sub-b',
      name: 'AirportB',
      kind: 'airport',
      urlSecretRef: 'sb',
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [{ name: 'US-B1', type: 'ss' }],
      },
    });
    p = addSubscription(p, {
      id: 'sub-land',
      name: 'Landing',
      kind: 'landing',
      urlSecretRef: 'sl',
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: 'US， Comma Landing', rawName: 'US, Comma Landing', type: 'vless' },
          { name: 'US, Raw Foreign', type: 'vless' },
          { name: 'US-CASE', type: 'vless' },
          { name: 'US-Shared', type: 'vless' },
        ],
      },
    });

    p = addPolicy(p, {
      id: 'pol-front',
      name: 'USFront',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-a', 'sub-b'],
            keywordGroups: [['US']],
            excludeKeywords: [],
            excludeRegex: 'TestOnly',
          },
        },
      ],
    });
    // Transitive dependency: ch-land -> pol-mid -> pol-front
    p = addPolicy(p, {
      id: 'pol-mid',
      name: 'MidFront',
      type: 'select',
      members: [{ kind: 'policy', policyId: 'pol-front' }],
    });
    p = addChain(p, {
      id: 'ch-land',
      name: 'CommaExit',
      landing: { kind: 'sub', subscriptionId: 'sub-land', nodeName: 'US， Comma Landing' },
      via: { kind: 'policy', policyId: 'pol-mid' },
    });
    p = setFinalExit(p, { kind: 'chain', chainId: 'ch-land' });

    const { conf, warnings } = compileShadowrocket(p, {});
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    expect(warnings.some((w) => w.code === 'SR_APP_FOREIGN_NAME_COLLISION')).toBe(true);
    expect(warnings.some((w) => w.code === 'SR_APP_SELF_LOOP_EXCLUDED')).toBe(true);

    const reparsed = parseShadowrocketConf(conf);
    expect(validateShadowrocketConfig(reparsed).filter((i) => i.severity === 'error')).toEqual([]);

    const subGrpA = reparsed.proxyGroups.find((g) => g.name === '辅助 · USFront · AirportA')!;
    expect(subGrpA.policyRegexFilter).toBeDefined();
    expect(subGrpA.policyRegexFilter).not.toContain(',');
    const reA = compileShadowrocketRegex(subGrpA.policyRegexFilter!);

    // Target sub's own nodes (including lowercase `us-case` and exact-colliding `US-Shared`) are preserved
    expect(reA.test('US-01')).toBe(true);
    expect(reA.test('us-case')).toBe(true);
    expect(reA.test('US-Shared')).toBe(true);
    // Foreign nodes (comma landing, rawName with comma, raw comma foreign, case-only collision `US-CASE`, other airport `US-B1`) are excluded
    expect(reA.test('US， Comma Landing')).toBe(false);
    expect(reA.test('US, Comma Landing')).toBe(false);
    expect(reA.test('US, Raw Foreign')).toBe(false);
    expect(reA.test('US-CASE')).toBe(false);
    expect(reA.test('US-B1')).toBe(false);
    // Existing case-sensitive excludeRegex `TestOnly` stays case-sensitive
    expect(reA.test('US TestOnly')).toBe(false);
    expect(reA.test('US testonly')).toBe(true);
  });

  it('handles comma keywords in builder mode and case-sensitive include + (?i) exclude + comma foreign node under lowerScopedFlags', () => {
    let p = createEmptyProject('Comma & LowerScopedFlags');
    p = addSubscription(p, {
      id: 'sub-a',
      name: 'Airport',
      kind: 'airport',
      urlSecretRef: 'sa',
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [
          { name: '🇺🇸 San Jose, CA 01', type: 'trojan' },
          { name: '🇺🇸 San Jose, CA 02', type: 'trojan' },
          { name: 'US 01', type: 'trojan' },
          { name: 'us 01', type: 'trojan' },
          { name: 'US 剩余', type: 'trojan' },
        ],
      },
    });
    p = addSubscription(p, {
      id: 'sub-land',
      name: 'Landing',
      kind: 'landing',
      urlSecretRef: 'sl',
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [{ name: 'US, Landing', type: 'vless' }],
      },
    });
    p = addPolicy(p, {
      id: 'pol-comma-kw',
      name: 'SanJosePick',
      type: 'select',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-a'],
            keywordGroups: [['🇺🇸 San Jose, CA 01']],
            excludeKeywords: ['🇺🇸 San Jose, CA 02'],
          },
        },
      ],
    });
    p = addPolicy(p, {
      id: 'pol-cs-inc',
      name: 'USCaseSensitive',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-a'],
            keywordGroups: [],
            excludeKeywords: ['剩余'],
            includeRegex: 'US',
          },
        },
      ],
    });
    p = setFinalExit(p, { kind: 'policy', policyId: 'pol-cs-inc' });

    const { conf, warnings } = compileShadowrocket(p, {});
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);

    const reparsed = parseShadowrocketConf(conf);
    expect(validateShadowrocketConfig(reparsed).filter((i) => i.severity === 'error')).toEqual([]);

    const sj = reparsed.proxyGroups.find((g) => g.name === 'SanJosePick')!;
    expect(sj.policyRegexFilter).toBeDefined();
    expect(sj.policyRegexFilter).not.toContain(',');

    const cs = reparsed.proxyGroups.find((g) => g.name === 'USCaseSensitive')!;
    expect(cs.policyRegexFilter).toBeDefined();
    expect(cs.policyRegexFilter).not.toContain(',');

    __setRegExpModifierSupportForTest(false);
    try {
      const reSj = compileShadowrocketRegex(sj.policyRegexFilter!);
      expect(reSj.test('🇺🇸 San Jose, CA 01')).toBe(true);
      expect(reSj.test('🇺🇸 San Jose, CA 02')).toBe(false);
      expect(reSj.test('🇺🇸 San Jose; CA 01')).toBe(false);

      const reCs = compileShadowrocketRegex(cs.policyRegexFilter!);
      expect(reCs.test('US 01')).toBe(true);
      expect(reCs.test('us 01')).toBe(false);
      expect(reCs.test('US 剩余')).toBe(false);
      expect(reCs.test('US, Landing')).toBe(false);
    } finally {
      __setRegExpModifierSupportForTest(undefined);
    }
  });
});

describe('Fix I.3 · contextual GEOIP,CN,DIRECT no-resolve warning', () => {
  it('uses informational GEOIP notices with only encrypted DNS, keeping IP-CIDR/IP-ASN warnings', () => {
    let p = createEmptyProject('Whitelist Proxy Final');
    p = {
      ...p,
      settings: {
        ...p.settings,
        shadowrocket: { generalBase: 'imported', generalOverrides: {
          'dns-server': 'https://dns.example.org/dns-query, tls://resolver.example.org',
        } },
        ruleSets: [
          {
            id: 'bm7-apple-cn',
            name: 'Apple CN',
            shadowrocketUrl:
              'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/AppleCN/AppleCN.list',
          },
        ],
      },
    };
    p = addRoute(p, {
      id: 'r-direct',
      name: '国内直连',
      matches: [
        { kind: 'ruleset', ruleSetId: 'bm7-apple-cn' },
        { kind: 'rule', type: 'GEOSITE', value: 'cn' },
        { kind: 'rule', type: 'IP-CIDR', value: '10.0.0.0/8', noResolve: false },
        { kind: 'rule', type: 'IP-CIDR6', value: 'fe80::/10', noResolve: false },
        { kind: 'rule', type: 'IP-ASN', value: '13335', noResolve: false },
        { kind: 'rule', type: 'GEOIP', value: 'CN', noResolve: false },
      ],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-us',
      name: '美国 IP',
      matches: [{ kind: 'rule', type: 'GEOIP', value: 'US', noResolve: false }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    p = setFinalExit(p, { kind: 'builtin', name: 'PROXY' });

    const { warnings } = compileShadowrocket(p, {});
    const geoipCn = warnings.find(
      (w) => w.code === 'GEOIP_MISSING_NO_RESOLVE' && w.ref?.id === 'r-direct',
    );
    expect(geoipCn?.severity).toBe('info');
    expect(geoipCn?.message).toContain('未收录的域名会先解析一次 DNS（已加密），用于判断是否为国内 IP');
    expect(geoipCn?.message).toContain('国内网站直连');
    expect(geoipCn?.message).toContain('可能改走代理');
    expect(geoipCn?.message).not.toContain('泄露');

    // The same resolver policy applies to other GEOIP regions.
    const geoipUs = warnings.find(
      (w) => w.code === 'GEOIP_MISSING_NO_RESOLVE' && w.ref?.id === 'r-us',
    );
    expect(geoipUs?.severity).toBe('info');
    expect(geoipUs?.message).not.toContain('国内');
    expect(
      warnings.filter((w) => w.code === 'IP_RULE_MISSING_NO_RESOLVE' && w.severity === 'warning'),
    ).toHaveLength(2);
    expect(warnings.find((w) => w.code === 'IP_ASN_MISSING_NO_RESOLVE')?.severity).toBe('warning');
  });

  it('warns about the template’s plaintext fallback DNS regardless of FINAL or the domestic list', () => {
    // 1. DIRECT-FINAL mode
    let pDirect = createEmptyProject('Direct Final');
    pDirect = addRoute(pDirect, {
      id: 'r-cn',
      name: 'CN',
      matches: [{ kind: 'rule', type: 'GEOIP', value: 'CN', noResolve: false }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    pDirect = setFinalExit(pDirect, { kind: 'builtin', name: 'DIRECT' });
    const directRes = compileShadowrocket(pDirect, {});
    expect(directRes.warnings.find((w) => w.code === 'GEOIP_MISSING_NO_RESOLVE')?.severity).toBe(
      'warning',
    );

    // 2. Proxy-FINAL WITH comprehensive CN ruleset (ChinaMax / ChinaDomain / cncidr)
    for (const [id, name, url] of [
      [
        'rs-chinamax',
        'ChinaMax',
        'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/ChinaMax/ChinaMax.list',
      ],
      [
        'rs-chinadomain',
        'ChinaDomain',
        'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list',
      ],
      [
        'rs-cncidr',
        'CN CIDR',
        'https://raw.githubusercontent.com/Loyalsoldier/surge-rules/release/ruleset/cncidr.txt',
      ],
    ] as const) {
      let pFull = createEmptyProject(`Full CN ${id}`);
      pFull = {
        ...pFull,
        settings: {
          ...pFull.settings,
          ruleSets: [{ id, name, shadowrocketUrl: url }],
        },
      };
      pFull = addRoute(pFull, {
        id: 'r-cn',
        name: '国内直连',
        matches: [
          { kind: 'ruleset', ruleSetId: id },
          { kind: 'rule', type: 'GEOIP', value: 'CN', noResolve: false },
        ],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      });
      pFull = setFinalExit(pFull, { kind: 'builtin', name: 'PROXY' });
      const res = compileShadowrocket(pFull, {});
      expect(res.warnings.find((w) => w.code === 'GEOIP_MISSING_NO_RESOLVE')?.severity).toBe(
        'warning',
      );
    }
  });
});

describe('subscription-scoped Shadowrocket exits', () => {
  it('distinguishes identical names, escapes the filter, and reuses exact groups in rules and FINAL', () => {
    const name = 'US-LA-01 [ChatGPT]';
    const member = (subscriptionId: string) => ({
      kind: 'node' as const, node: { kind: 'sub' as const, subscriptionId, nodeName: name },
    });
    let p = createEmptyProject();
    const secrets = { a: 'https://a.example/sub', b: 'https://b.example/sub' };
    for (const id of ['a', 'b']) {
      p = addSubscription(p, { id, name: id, kind: 'airport', urlSecretRef: id });
    }
    p = addPolicy(p, { id: 'ai', name: 'AI', type: 'select', members: [member('a'), member('b')] });
    p = addPolicy(p, { id: 'fb', name: 'FB', type: 'fallback', members: [member('b'), member('a')] });
    p = addRoute(p, { name: 'US', enabled: true, matches: [{ kind: 'rule', type: 'DOMAIN', value: 'us.example' }], target: member('b') });
    p = setFinalExit(p, member('a'));
    const result = compileShadowrocket(p, secrets);
    expect(result.warnings.filter(w => w.severity === 'error')).toEqual([]);
    expect(result.checklist).toEqual(['a', 'b'].map(subscriptionName => ({ kind: 'add-subscription', subscriptionName })));
    const { proxyGroups, rules } = parseShadowrocketConf(result.conf);
    expect(proxyGroups).toHaveLength(4);
    const [ai, fb, a, b] = proxyGroups;
    expect(ai.members).toEqual([a.name, b.name]);
    expect(fb.members).toEqual([b.name, a.name]);
    expect(rules.map(r => r.policy)).toEqual([b.name, a.name]);
    expect([a.members, b.members]).toEqual([['a'], ['b']]);
    expect([a.extraParams.use, b.extraParams.use]).toEqual(['true', 'true']);
    expect(a.name).not.toBe(b.name);
    for (const g of [a, b]) {
      expect(g.type).toBe('select');
      const re = compileShadowrocketRegex(g.policyRegexFilter!);
      expect(re.test(name)).toBe(true);
      expect(re.test(name + 'x')).toBe(false);
      expect(re.test('US-LA-01 C')).toBe(false);
    }
    expect(importConfig(result.conf).secrets).toEqual({});
    const local = compileShadowrocket(p, { ...secrets, a: 'file:///private/secret.txt' });
    expect(local.conf).not.toContain('/private/secret');
    expect(local.warnings.some(w => w.code === 'SUB_NO_SECRET')).toBe(false);
  });

  it('inlines the sole matching source and retains alternatives if a cache is incomplete', () => {
    const p = loadGoldenProject();
    const sub = p.subscriptions.find(s => s.id === 'sub-b')!;
    sub.cache!.nodes = [{ name: 'JP-02', type: 'ss' }];
    const result = compileShadowrocket(p, loadGoldenSecrets());
    expect(result.auxiliaryGroupCount).toBe(0);
    const group = parseShadowrocketConf(result.conf).proxyGroups.find(g => g.name === '美西 前置')!;
    expect(group).toMatchObject({ members: ['机场A'], extraParams: { use: 'true' } });
    sub.cache!.error = 'expired';
    expect(compileShadowrocket(p, loadGoldenSecrets()).auxiliaryGroupCount).toBe(2);
  });
});
