import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { compileMihomo } from '../compile/mihomo';
import { decodeMetaHeader, META_HEADER_PREFIX } from '../meta';
import { createEmptyProject } from '../model/defaults';
import { addChain, addManualNode, addPolicy, addRoute, addSubscription, setFinalExit, setRouteExits } from '../model/ops';
import type { Project } from '../model/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.resolve(__dirname, '../__golden__');

function loadGoldenProject(): Project {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.project.json'), 'utf8')) as Project;
}

function loadGoldenSecrets(): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.secrets.json'), 'utf8')) as Record<string, string>;
}

describe('compileMihomo', () => {
  it('matches golden vps-airport.mihomo.yaml byte-for-byte (meta prefix + exact body)', () => {
    const project = loadGoldenProject();
    const secrets = loadGoldenSecrets();
    const expectedFull = fs.readFileSync(path.join(GOLDEN_DIR, 'vps-airport.mihomo.yaml'), 'utf8');

    const { yaml, warnings } = compileMihomo(project, secrets);

    expect(warnings).toEqual([]);

    const actualNl = yaml.indexOf('\n');
    const expectedNl = expectedFull.indexOf('\n');
    const actualMetaLine = yaml.slice(0, actualNl);
    const actualBody = yaml.slice(actualNl + 1);
    const expectedBody = expectedFull.slice(expectedNl + 1);

    expect(actualMetaLine.startsWith(META_HEADER_PREFIX)).toBe(true);
    expect(actualBody).toBe(expectedBody);

    // Must be valid YAML and have no proxies section when no manual nodes exist
    const parsed = parseYaml(actualBody) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('proxies');
    expect(parsed).toHaveProperty('proxy-providers');
    expect(parsed).toHaveProperty('proxy-groups');
    expect(parsed).toHaveProperty('rule-providers');
    expect(parsed).toHaveProperty('rules');
  });

  it('embeds valid metadata header with zero secret leakage', () => {
    const project = loadGoldenProject();
    const secrets = loadGoldenSecrets();

    const { yaml } = compileMihomo(project, secrets);
    const metaLine = yaml.slice(0, yaml.indexOf('\n'));

    for (const secretVal of Object.values(secrets)) {
      expect(metaLine).not.toContain(secretVal);
    }

    const decoded = decodeMetaHeader(yaml);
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
    expect(decodedJson).not.toContain('token=VVV');
    expect(decodedJson).not.toContain('token=AAA');
    expect(decodedJson).not.toContain('token=BBB');
  });

  it('splits multi-filter policy into hidden subgroups "<name> · <n>"', () => {
    let project = createEmptyProject('Multi Filter');
    project = addSubscription(project, {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sec-a',
    });
    project = addSubscription(project, {
      id: 'sub-b',
      name: '机场B',
      kind: 'airport',
      urlSecretRef: 'sec-b',
    });
    project = addPolicy(project, {
      id: 'pol-multi',
      name: '混合前置',
      type: 'url-test',
      members: [
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-a'],
            keywordGroups: [['HK']],
            excludeKeywords: ['倍率'],
          },
        },
        {
          kind: 'filter',
          filter: {
            subscriptionIds: ['sub-b'],
            keywordGroups: [['JP']],
            excludeKeywords: [],
          },
        },
      ],
    });
    project = setFinalExit(project, { kind: 'policy', policyId: 'pol-multi' });

    const { yaml, warnings } = compileMihomo(project, {
      'sec-a': 'https://a.example.com/sub',
      'sec-b': 'https://b.example.com/sub',
    });

    expect(warnings).toEqual([]);
    const parsed = parseYaml(yaml) as { 'proxy-groups': Record<string, unknown>[] };
    const groups = parsed['proxy-groups'];

    const sub1 = groups.find((g) => g.name === '混合前置 · 1');
    const sub2 = groups.find((g) => g.name === '混合前置 · 2');
    const parent = groups.find((g) => g.name === '混合前置');

    expect(sub1).toBeDefined();
    expect(sub1!.hidden).toBe(true);
    expect(sub1!.type).toBe('url-test');
    expect(sub1!.tolerance).toBe(50);
    expect(sub1!.use).toEqual(['机场A']);
    expect(sub1!['exclude-filter']).toBe('(?i)(?:倍率)');

    expect(sub2).toBeDefined();
    expect(sub2!.hidden).toBe(true);
    expect(sub2!.use).toEqual(['机场B']);

    expect(parent).toBeDefined();
    expect(parent!.proxies).toEqual(['混合前置 · 1', '混合前置 · 2']);
    expect(parent!.use).toBeUndefined();
  });

  it('compiles manual nodes into proxies: and attaches dialer-proxy for manual landing chain', () => {
    let project = createEmptyProject('Manual Node Chain');
    project = addSubscription(project, {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sec-a',
    });
    project = addManualNode(project, {
      id: 'mn-1',
      name: '自建落地',
      uriSecretRef: 'sec-mn-1',
      meta: { name: '自建落地', type: 'ss', server: '1.2.3.4', port: 8388 },
    });
    project = addPolicy(project, {
      id: 'pol-front',
      name: '前置组',
      type: 'fallback',
      members: [
        {
          kind: 'filter',
          filter: { subscriptionIds: ['sub-a'], keywordGroups: [['HK']], excludeKeywords: [] },
        },
      ],
    });
    project = addChain(project, {
      id: 'ch-manual',
      name: '手动出口',
      landing: { kind: 'manual', manualNodeId: 'mn-1' },
      via: { kind: 'policy', policyId: 'pol-front' },
    });
    project = setFinalExit(project, { kind: 'chain', chainId: 'ch-manual' });

    const ssAuth = Buffer.from('aes-256-gcm:my-secret-pw').toString('base64');
    const { yaml, warnings } = compileMihomo(project, {
      'sec-a': 'https://a.example.com/sub',
      'sec-mn-1': `ss://${ssAuth}@1.2.3.4:8388#%E8%87%AA%E5%BB%BA%E8%90%BD%E5%9C%B0`,
    });

    expect(warnings).toEqual([]);
    const parsed = parseYaml(yaml) as {
      proxies: Record<string, unknown>[];
      'proxy-groups': Record<string, unknown>[];
    };

    expect(parsed.proxies).toHaveLength(1);
    expect(parsed.proxies[0].name).toBe('自建落地');
    expect(parsed.proxies[0].type).toBe('ss');
    expect(parsed.proxies[0]['dialer-proxy']).toBe('前置组');

    const exitGroup = parsed['proxy-groups'].find((g) => g.name === '手动出口');
    expect(exitGroup).toEqual({
      name: '手动出口',
      type: 'select',
      proxies: ['自建落地'],
    });
  });

  it('supports multi-hop chains and node-via wrapper group "<chain> · 前置"', () => {
    let project = createEmptyProject('Multi-Hop');
    project = addSubscription(project, {
      id: 'sub-vps',
      name: 'VPS',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
    });
    project = addSubscription(project, {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sec-a',
    });
    // Hop 1: via is a single subscription node
    project = addChain(project, {
      id: 'ch-1',
      name: '第一跳',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'JP VPS' },
      via: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK 01' } },
    });
    // Hop 2: via is chain ch-1
    project = addChain(project, {
      id: 'ch-2',
      name: '第二跳',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'US VPS' },
      via: { kind: 'chain', chainId: 'ch-1' },
    });
    project = setFinalExit(project, { kind: 'chain', chainId: 'ch-2' });

    const { yaml, warnings } = compileMihomo(project, {
      'sec-vps': 'https://vps.example.com/sub',
      'sec-a': 'https://a.example.com/sub',
    });

    expect(warnings).toEqual([]);
    const parsed = parseYaml(yaml) as {
      'proxy-providers': Record<string, Record<string, unknown>>;
      'proxy-groups': Record<string, unknown>[];
    };

    // Node via wrapper group
    const wrapper = parsed['proxy-groups'].find((g) => g.name === '第一跳 · 前置');
    expect(wrapper).toEqual({
      name: '第一跳 · 前置',
      type: 'select',
      use: ['机场A'],
      filter: '^HK 01$',
    });

    // Hop 1 provider dials wrapper group
    expect(
      (parsed['proxy-providers']['第一跳 · 落地'].override as Record<string, unknown>)['dialer-proxy'],
    ).toBe('第一跳 · 前置');

    // Hop 2 provider dials Hop 1 exit group
    expect(
      (parsed['proxy-providers']['第二跳 · 落地'].override as Record<string, unknown>)['dialer-proxy'],
    ).toBe('第一跳');
  });

  it('compiles multi-exit route auto-created policy group (Section 4.6)', () => {
    let project = loadGoldenProject();
    project = addRoute(project, {
      id: 'route-multi',
      name: '多出口服务',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'example.com' }],
      target: { kind: 'chain', chainId: 'chain-tw' },
      enabled: true,
    });
    project = setRouteExits(
      project,
      'route-multi',
      [
        { kind: 'chain', chainId: 'chain-usw' },
        { kind: 'chain', chainId: 'chain-tw' },
      ],
      'fallback',
    );

    const { yaml, warnings } = compileMihomo(project, loadGoldenSecrets());
    expect(warnings).toEqual([]);

    const parsed = parseYaml(yaml) as {
      'proxy-groups': Record<string, unknown>[];
      rules: string[];
    };

    const autoGroup = parsed['proxy-groups'].find((g) => g.name === '多出口服务 出口组');
    expect(autoGroup).toBeDefined();
    expect(autoGroup!.type).toBe('fallback');
    expect(autoGroup!.proxies).toEqual(['美西 出口', 'TW 出口']);
    expect(parsed.rules).toContain('DOMAIN-SUFFIX,example.com,多出口服务 出口组');
  });

  it('warns and converts random policy to load-balance round-robin, handles fallback rulesets, target-only rules, raw and passthrough', () => {
    let project = createEmptyProject('Edge Cases');
    project = addSubscription(project, {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sec-a',
      userAgent: 'clash.meta/1.18',
    });
    project = addPolicy(project, {
      id: 'pol-rand',
      name: '随机组',
      type: 'random',
      members: [
        {
          kind: 'filter',
          filter: { subscriptionIds: ['sub-a'], keywordGroups: [['US']], excludeKeywords: [] },
        },
      ],
    });
    project = {
      ...project,
      settings: {
        ...project.settings,
        ruleSets: [
          {
            id: 'sr-only-rs',
            name: 'OnlySR',
            shadowrocketUrl: 'https://example.com/rules/only-sr.list',
          },
        ],
      },
      passthrough: {
        mihomo: {
          sniffer: { enable: true },
        },
      },
    };
    project = addRoute(project, {
      id: 'r-edge',
      name: '边界规则',
      matches: [
        { kind: 'ruleset', ruleSetId: 'sr-only-rs' },
        { kind: 'rule', type: 'USER-AGENT', value: 'MicroMessenger*' },
        { kind: 'rule', type: 'URL-REGEX', value: '^https://ads\\.example\\.com' },
        { kind: 'raw', target: 'mihomo', line: 'PROCESS-NAME,curl,DIRECT' },
        { kind: 'raw', target: 'shadowrocket', line: 'PROTOCOL,UDP,REJECT' },
      ],
      target: { kind: 'policy', policyId: 'pol-rand' },
      enabled: true,
    });
    project = setFinalExit(project, { kind: 'policy', policyId: 'pol-rand' });

    const { yaml, warnings } = compileMihomo(project, {
      'sec-a': 'https://a.example.com/sub',
    });

    const codes = warnings.map((w) => w.code);
    expect(codes).toContain('POLICY_RANDOM_FALLBACK');
    expect(codes).toContain('RULESET_FALLBACK_TEXT');
    expect(codes.filter((c) => c === 'RULE_UNSUPPORTED_TARGET')).toHaveLength(2);

    const parsed = parseYaml(yaml) as {
      'proxy-providers': Record<string, Record<string, unknown>>;
      'proxy-groups': Record<string, unknown>[];
      'rule-providers': Record<string, Record<string, unknown>>;
      rules: string[];
      sniffer: Record<string, unknown>;
    };

    expect(parsed['proxy-providers']['机场A'].header).toEqual({
      'User-Agent': ['clash.meta/1.18'],
    });

    const randGroup = parsed['proxy-groups'].find((g) => g.name === '随机组');
    expect(randGroup!.type).toBe('load-balance');
    expect(randGroup!.strategy).toBe('round-robin');

    expect(parsed['rule-providers'].OnlySR).toEqual({
      type: 'http',
      behavior: 'classical',
      format: 'text',
      url: 'https://example.com/rules/only-sr.list',
      path: './rules/sr-only-rs.list',
      interval: 86400,
    });

    expect(parsed.rules).toContain('RULE-SET,OnlySR,随机组');
    expect(parsed.rules).toContain('PROCESS-NAME,curl,DIRECT');
    expect(parsed.rules).not.toContain('PROTOCOL,UDP,REJECT');
    expect(parsed.sniffer).toEqual({ enable: true });
  });

  it('outputs pinned commit URL when RuleSetEntry.pin is set', () => {
    const project = loadGoldenProject();
    const pinnedSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const openai = project.settings.ruleSets.find((r) => r.id === 'bm7-openai')! as typeof project.settings.ruleSets[number] & {
      pin?: { ref: string; pinnedAt: string };
    };
    openai.pin = { ref: pinnedSha, pinnedAt: '2026-01-01T00:00:00.000Z' };

    const { yaml } = compileMihomo(project, loadGoldenSecrets());
    const parsed = parseYaml(yaml) as {
      'rule-providers': Record<string, Record<string, unknown>>;
    };
    expect(parsed['rule-providers'].OpenAI.url).toBe(
      `https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/${pinnedSha}/rule/Clash/OpenAI/OpenAI.yaml`,
    );
  });
});

describe('compileMihomo · review fixes', () => {
  const secrets = { 'sub-a-url': 'https://a.example.com/sub', 'sub-b-url': 'https://b.example.net/sub' };
  const twoAirports = (): Project => {
    let p = createEmptyProject('t');
    p = addSubscription(p, { id: 'sub-a', name: '机场A', kind: 'airport', urlSecretRef: 'sub-a-url' });
    p = addSubscription(p, { id: 'sub-b', name: '机场B', kind: 'airport', urlSecretRef: 'sub-b-url' });
    return p;
  };
  type Parsed = {
    'proxy-providers'?: Record<string, unknown>;
    'proxy-groups': { name: string; use?: string[]; proxies?: string[]; filter?: string }[];
    rules: string[];
  };

  it('the synthesized PROXY group offers every airport subscription, even unreferenced ones', () => {
    let p = twoAirports();
    p = setFinalExit(p, { kind: 'builtin', name: 'PROXY' });
    const { yaml, warnings } = compileMihomo(p, secrets);
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);
    const parsed = parseYaml(yaml) as Parsed;
    expect(Object.keys(parsed['proxy-providers'] ?? {})).toEqual(['机场A', '机场B']);
    const proxy = parsed['proxy-groups'].find((g) => g.name === 'PROXY');
    expect(proxy?.use).toEqual(['机场A', '机场B']);
    expect(proxy?.proxies).toBeUndefined();
  });

  it('an airport without a link is left out of PROXY quietly when nothing else uses it', () => {
    let p = twoAirports();
    p = setFinalExit(p, { kind: 'builtin', name: 'PROXY' });
    const { yaml, warnings } = compileMihomo(p, { 'sub-a-url': secrets['sub-a-url'] });
    expect(warnings.filter((w) => w.code === 'SUB_NO_SECRET')).toEqual([]);
    const proxy = (parseYaml(yaml) as Parsed)['proxy-groups'].find((g) => g.name === 'PROXY');
    expect(proxy?.use).toEqual(['机场A']);
  });

  it('same-named nodes from two subscriptions get separate wrapper groups', () => {
    let p = twoAirports();
    p = addRoute(p, {
      id: 'r-a',
      name: 'A',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'a.example.com' }],
      target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: '香港 01' } },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-b',
      name: 'B',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'b.example.net' }],
      target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-b', nodeName: '香港 01' } },
      enabled: true,
    });
    const { yaml } = compileMihomo(p, secrets);
    const parsed = parseYaml(yaml) as Parsed;
    const a = parsed['proxy-groups'].find((g) => g.name === '香港 01 · 机场A');
    const b = parsed['proxy-groups'].find((g) => g.name === '香港 01 · 机场B');
    expect(a?.use).toEqual(['机场A']);
    expect(b?.use).toEqual(['机场B']);
    expect(parsed.rules).toContain('DOMAIN-SUFFIX,a.example.com,香港 01 · 机场A');
    expect(parsed.rules).toContain('DOMAIN-SUFFIX,b.example.net,香港 01 · 机场B');
  });

  it('a lone node keeps its own name as the wrapper', () => {
    let p = twoAirports();
    p = setFinalExit(p, { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: '日本 02' } });
    const parsed = parseYaml(compileMihomo(p, secrets).yaml) as Parsed;
    expect(parsed['proxy-groups'].map((g) => g.name)).toContain('日本 02');
    expect(parsed.rules.at(-1)).toBe('MATCH,日本 02');
  });
});

describe('compileMihomo · review round 2', () => {
  it('a policy holding same-named nodes from two subscriptions keeps both as separate members', () => {
    let p = createEmptyProject('t');
    p = addSubscription(p, { id: 'sub-a', name: '机场A', kind: 'airport', urlSecretRef: 'sa' });
    p = addSubscription(p, { id: 'sub-b', name: '机场B', kind: 'airport', urlSecretRef: 'sb' });
    p = addPolicy(p, {
      id: 'pol',
      name: 'Auto',
      type: 'select',
      members: [
        { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK 01' } },
        { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-b', nodeName: 'HK 01' } },
        { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'JP 01' } },
      ],
    });
    const { yaml } = compileMihomo(p, { sa: 'https://a.example.com/s', sb: 'https://b.example.net/s' });
    const groups = (parseYaml(yaml) as { 'proxy-groups': { name: string; use?: string[]; proxies?: string[] }[] })[
      'proxy-groups'
    ];
    const names = groups.map((g) => g.name);
    expect(new Set(names).size).toBe(names.length);
    expect(groups.find((g) => g.name === 'Auto')?.proxies).toEqual([
      'Auto · HK 01 · 机场A',
      'Auto · HK 01 · 机场B',
      'Auto · JP 01',
    ]);
    expect(groups.find((g) => g.name === 'Auto · HK 01 · 机场B')?.use).toEqual(['机场B']);
  });
});

describe('compileMihomo · review round 3', () => {
  it('keeps chains whose front hop leads back to PROXY out of the synthesized PROXY group', () => {
    let p = createEmptyProject('t');
    p = addSubscription(p, { id: 'sub-a', name: '机场A', kind: 'airport', urlSecretRef: 'sa' });
    p = addSubscription(p, { id: 'land', name: '落地', kind: 'landing', urlSecretRef: 'sl' });
    p = addPolicy(p, { id: 'fwd', name: 'Forward', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }] });
    p = addPolicy(p, {
      id: 'ok',
      name: 'Front',
      type: 'select',
      members: [{ kind: 'filter', filter: { subscriptionIds: ['sub-a'], keywordGroups: [], excludeKeywords: [] } }],
    });
    p = addChain(p, { id: 'c-loop', name: 'VPS', landing: { kind: 'sub', subscriptionId: 'land', nodeName: 'L1' }, via: { kind: 'policy', policyId: 'fwd' } });
    p = addChain(p, { id: 'c-ok', name: 'VPS2', landing: { kind: 'sub', subscriptionId: 'land', nodeName: 'L2' }, via: { kind: 'policy', policyId: 'ok' } });
    p = setFinalExit(p, { kind: 'builtin', name: 'PROXY' });
    const { yaml } = compileMihomo(p, { sa: 'https://a.example.com/s', sl: 'https://l.example.net/s' });
    const proxy = (parseYaml(yaml) as { 'proxy-groups': { name: string; proxies?: string[] }[] })['proxy-groups'].find(
      (g) => g.name === 'PROXY',
    );
    expect(proxy?.proxies).toEqual(['VPS2']);
  });
});

describe('compileMihomo · review round 4', () => {
  it('hidden subgroups never take a name a user policy already has', () => {
    let p = createEmptyProject('t');
    p = addSubscription(p, { id: 'sub-a', name: '机场A', kind: 'airport', urlSecretRef: 'sa' });
    const f = (kw: string) => ({ kind: 'filter' as const, filter: { subscriptionIds: ['sub-a'], keywordGroups: [[kw]], excludeKeywords: [] } });
    p = addPolicy(p, { id: 'auto', name: 'Auto', type: 'url-test', members: [f('HK'), f('JP')] });
    p = addPolicy(p, { id: 'auto1', name: 'Auto · 1', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    const groups = (parseYaml(compileMihomo(p, { sa: 'https://a.example.com/s' }).yaml) as {
      'proxy-groups': { name: string; proxies?: string[] }[];
    })['proxy-groups'];
    const names = groups.map((g) => g.name);
    expect(new Set(names).size).toBe(names.length);
    expect(groups.find((g) => g.name === 'Auto')?.proxies).toEqual(['Auto · 1 (2)', 'Auto · 2']);
    expect(groups.find((g) => g.name === 'Auto · 1')?.proxies).toEqual(['DIRECT']);
  });

  it('prevents collisions across chain-via wrappers, cloned manual proxies, direct node wrappers, providers, and rule-providers', () => {
    let p = createEmptyProject('collisions');
    p = addSubscription(p, { id: 'sub-a', name: '机场A', kind: 'airport', urlSecretRef: 'sa' });
    // Subscription deliberately named like a chain landing provider
    p = addSubscription(p, { id: 'sub-land', name: 'TW · 落地', kind: 'landing', urlSecretRef: 'sl' });
    p = addManualNode(p, {
      id: 'mn-1',
      name: 'VPS-1',
      uriSecretRef: 'sm1',
      meta: { name: 'VPS-1', type: 'trojan', server: '1.2.3.4', port: 443 },
    });
    // Policies deliberately colliding with generated wrapper/clone names
    p = addPolicy(p, { id: 'p-via', name: 'TW · 前置', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    p = addPolicy(p, { id: 'p-clone', name: 'M2 · 落地', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    p = addPolicy(p, {
      id: 'p-sub',
      name: 'UseLand',
      type: 'select',
      members: [{ kind: 'filter', filter: { subscriptionIds: ['sub-land'], keywordGroups: [], excludeKeywords: [] } }],
    });
    // Chain with node via (wants "TW · 前置") and sub landing (wants provider "TW · 落地")
    p = addChain(p, {
      id: 'ch-tw',
      name: 'TW',
      landing: { kind: 'sub', subscriptionId: 'sub-land', nodeName: 'L1' },
      via: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK 01' } },
    });
    // Two chains sharing the same manual node; second clone wants "M2 · 落地"
    p = addChain(p, {
      id: 'ch-m1',
      name: 'M1',
      landing: { kind: 'manual', manualNodeId: 'mn-1' },
      via: { kind: 'policy', policyId: 'p-via' },
    });
    p = addChain(p, {
      id: 'ch-m2',
      name: 'M2',
      landing: { kind: 'manual', manualNodeId: 'mn-1' },
      via: { kind: 'policy', policyId: 'p-via' },
    });
    // Two distinct rule sets that share the same name
    p = {
      ...p,
      settings: {
        ...p.settings,
        ruleSets: [
          {
            id: 'rs-1',
            name: 'Shared',
            mihomo: { url: 'https://raw.githubusercontent.com/a/b/refs/tags/v1/one.yaml', behavior: 'classical', format: 'yaml' },
            pin: { ref: 'deadbeef', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
          {
            id: 'rs-2',
            name: 'Shared',
            mihomo: { url: 'https://cdn.jsdelivr.net/gh/a/b/two.yaml', behavior: 'classical', format: 'yaml' },
            pin: { ref: 'cafebabe', pinnedAt: '2026-01-01T00:00:00.000Z' },
          },
        ],
      },
    };
    // Routes targeting a subscription node named "PROXY" (builtin!) and "VPS-1" (manual node!) plus builtin PROXY
    p = addRoute(p, {
      id: 'r-node-proxy',
      name: 'NodeNamedProxy',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-1' }],
      target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'PROXY' } },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-node-manual',
      name: 'NodeNamedManual',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-2' }],
      target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'VPS-1' } },
      enabled: true,
    });
    p = setFinalExit(p, { kind: 'builtin', name: 'PROXY' });

    const { yaml, warnings } = compileMihomo(p, {
      sa: 'https://a.example.com/s',
      sl: 'https://l.example.net/s',
      sm1: 'trojan://pw@1.2.3.4:443#VPS-1',
    });
    expect(warnings.filter((w) => w.severity === 'error')).toEqual([]);

    const parsed = parseYaml(yaml) as {
      proxies: { name: string; 'dialer-proxy'?: string }[];
      'proxy-providers': Record<string, { override?: { 'dialer-proxy'?: string } }>;
      'proxy-groups': { name: string; proxies?: string[]; use?: string[]; filter?: string }[];
      'rule-providers': Record<string, { url: string }>;
      rules: string[];
    };

    // Global uniqueness across proxies + proxy-groups
    const allProxyAndGroupNames = [
      ...parsed.proxies.map((x) => x.name),
      ...parsed['proxy-groups'].map((x) => x.name),
    ];
    expect(new Set(allProxyAndGroupNames).size).toBe(allProxyAndGroupNames.length);

    // Chain via wrapper avoided colliding with explicit policy "TW · 前置"
    expect(parsed['proxy-groups'].some((g) => g.name === 'TW · 前置 (2)')).toBe(true);
    // Chain landing provider avoided overwriting regular sub provider "TW · 落地"
    expect(parsed['proxy-providers']['TW · 落地']).toBeDefined();
    expect(parsed['proxy-providers']['TW · 落地 (2)']?.override?.['dialer-proxy']).toBe('TW · 前置 (2)');
    expect(parsed['proxy-groups'].find((g) => g.name === 'TW')?.use).toEqual(['TW · 落地 (2)']);

    // Second manual chain clone avoided colliding with policy "M2 · 落地"
    expect(parsed.proxies.some((x) => x.name === 'M2 · 落地 (2)')).toBe(true);
    expect(parsed['proxy-groups'].find((g) => g.name === 'M2')?.proxies).toEqual(['M2 · 落地 (2)']);

    // Subscription nodes named "PROXY" and "VPS-1" got disambiguated wrappers, and builtin PROXY was still synthesized
    expect(parsed['proxy-groups'].find((g) => g.name === 'PROXY')?.use).toContain('机场A');
    expect(parsed['proxy-groups'].some((g) => g.name === 'PROXY · 机场A')).toBe(true);
    expect(parsed['proxy-groups'].some((g) => g.name === 'VPS-1 · 机场A')).toBe(true);
    expect(parsed.rules).toContain('RULE-SET,Shared,PROXY · 机场A');
    expect(parsed.rules).toContain('RULE-SET,Shared (2),VPS-1 · 机场A');

    // Pinned refs/tags and @branch-less jsDelivr URLs
    expect(parsed['rule-providers'].Shared.url).toBe(
      'https://raw.githubusercontent.com/a/b/deadbeef/one.yaml',
    );
    expect(parsed['rule-providers']['Shared (2)'].url).toBe(
      'https://cdn.jsdelivr.net/gh/a/b@cafebabe/two.yaml',
    );
  });
});

describe('compileMihomo · review round 5', () => {
  it('exact node filters match the name the provider sends, not the sanitized cache name', async () => {
    const { parseSubscriptionContent } = await import('../subscription/parse');
    const nodes = parseSubscriptionContent(
      [
        'proxies:',
        '  - { name: "HK,01", type: ss, server: a.example.com, port: 8388, cipher: aes-128-gcm, password: x }',
        '  - { name: "JP   02", type: ss, server: b.example.com, port: 8388, cipher: aes-128-gcm, password: y }',
        '  - { name: "US 03", type: ss, server: c.example.com, port: 8388, cipher: aes-128-gcm, password: z }',
      ].join('\n'),
    );
    expect(nodes.map((n) => [n.name, n.rawName])).toEqual([
      ['HK，01', 'HK,01'],
      ['JP 02', 'JP   02'],
      ['US 03', undefined],
    ]);
    let p = createEmptyProject('raw-names');
    p = addSubscription(p, {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sa',
      cache: { fetchedAt: '2026-01-01T00:00:00.000Z', nodes },
    });
    const node = (nodeName: string) => ({ kind: 'node' as const, node: { kind: 'sub' as const, subscriptionId: 'sub-a', nodeName } });
    p = addPolicy(p, { id: 'pick', name: 'Pick', type: 'select', members: [node('HK，01')] });
    p = addRoute(p, {
      id: 'r1',
      name: 'US',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'example.org' }],
      target: node('US 03'),
      enabled: true,
    });
    p = addManualNode(p, { id: 'mn', name: 'VPS', uriSecretRef: 'sm', meta: { name: 'VPS', type: 'trojan', server: 'v.example.com', port: 443 } });
    p = addChain(p, { id: 'ch', name: 'Via', landing: { kind: 'manual', manualNodeId: 'mn' }, via: node('JP 02') });
    const groups = (parseYaml(compileMihomo(p, { sa: 'https://a.example.com/s', sm: 'trojan://pw@v.example.com:443#VPS' }).yaml) as {
      'proxy-groups': { name: string; filter?: string }[];
    })['proxy-groups'];
    const filters = groups.map((g) => g.filter).filter(Boolean);
    expect(filters).toContain('^HK,01$');
    expect(filters).toContain('^JP   02$');
    expect(filters).toContain('^US 03$');
    expect(filters.some((f) => f?.includes('，'))).toBe(false);
  });
});
