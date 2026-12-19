import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { resolveExitRefName } from '../compile/names';
import { detectConfigFormat } from '../import/detect';
import { importConfig } from '../import/index';
import { importMihomoYaml } from '../import/mihomo';
import type { NodeFilter } from '../model/types';
import { importShadowrocketConf } from '../import/shadowrocket';
import type { Project } from '../model/types';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const GOLDEN_DIR = resolve(__dirname, '../__golden__');

const goldenProject = JSON.parse(
  readFileSync(resolve(GOLDEN_DIR, 'vps-airport.project.json'), 'utf8'),
) as Project;
const goldenSecrets = JSON.parse(
  readFileSync(resolve(GOLDEN_DIR, 'vps-airport.secrets.json'), 'utf8'),
) as Record<string, string>;
const goldenMihomoYaml = readFileSync(resolve(GOLDEN_DIR, 'vps-airport.mihomo.yaml'), 'utf8');
const goldenShadowrocketConf = readFileSync(
  resolve(GOLDEN_DIR, 'vps-airport.shadowrocket.conf'),
  'utf8',
);

function stripFirstLine(text: string): string {
  const nl = text.indexOf('\n');
  return nl >= 0 ? text.slice(nl + 1) : text;
}

/**
 * Strip `subscription.cache` to compare exact metadata-restored project with golden project.
 */
function stripSubCaches(project: Project): Project {
  return {
    ...project,
    subscriptions: project.subscriptions.map((s) => {
      const { cache: _cache, ...rest } = s;
      return rest;
    }),
  };
}

/**
 * Normalize a project into a canonical ID/UI/timestamp-independent structure
 * for Section 7.7.1 structural equivalence checks.
 */
function canonicalizeForEquivalence(project: Project, secrets: Record<string, string>) {
  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));

  const subscriptions = project.subscriptions
    .map((s) => ({
      kind: s.kind,
      url: secrets[s.urlSecretRef] || '',
      shadowrocketMode: s.shadowrocketMode,
      updateIntervalHours: s.updateIntervalHours,
      // Airport subscription names come from provider keys; landing sub name is absent from YAML body
      ...(s.kind === 'airport' ? { name: s.name } : {}),
    }))
    .sort((a, b) => a.url.localeCompare(b.url));

  const policies = project.policies.map((p) => ({
    name: p.name,
    type: p.type,
    healthCheck: p.healthCheck,
    members: p.members.map((m) => {
      if (m.kind === 'filter') {
        return {
          kind: 'filter',
          subUrls: m.filter.subscriptionIds.map((id) => {
            const sub = subById.get(id);
            return sub ? secrets[sub.urlSecretRef] || '' : '';
          }),
          keywordGroups: m.filter.keywordGroups,
          excludeKeywords: m.filter.excludeKeywords,
          ...(m.filter.includeRegex ? { includeRegex: m.filter.includeRegex } : {}),
          ...(m.filter.excludeRegex ? { excludeRegex: m.filter.excludeRegex } : {}),
        };
      }
      return m;
    }),
  }));

  const chains = project.chains.map((c) => ({
    name: c.name,
    landing:
      c.landing.kind === 'sub'
        ? {
            kind: 'sub',
            subUrl: secrets[subById.get(c.landing.subscriptionId)?.urlSecretRef || ''] || '',
            nodeName: c.landing.nodeName,
          }
        : c.landing,
    viaName: resolveExitRefName(project, c.via),
  }));

  const routes = project.routes.map((r) => ({
    matches: r.matches,
    targetName: resolveExitRefName(project, r.target),
    enabled: r.enabled,
  }));

  const finalName = resolveExitRefName(project, project.final);

  return {
    subscriptions,
    manualNodes: project.manualNodes.map((m) => m.name),
    policies,
    chains,
    routes,
    finalName,
    settings: {
      ruleSetIds: project.settings.ruleSets.map((rs) => rs.id),
      ipv6: project.settings.ipv6,
      mihomo: project.settings.mihomo,
      shadowrocket: project.settings.shadowrocket,
    },
    passthrough: project.passthrough,
  };
}

describe('detectConfigFormat (Section 8.1)', () => {
  it('detects Mihomo YAML from golden file and minimal YAML snippets', () => {
    expect(detectConfigFormat(goldenMihomoYaml)).toBe('mihomo');
    expect(detectConfigFormat(stripFirstLine(goldenMihomoYaml))).toBe('mihomo');
    expect(detectConfigFormat('proxies:\n  - name: A\n    type: ss\n')).toBe('mihomo');
    expect(detectConfigFormat('proxy-groups:\n  - name: G\n    type: select\n')).toBe('mihomo');
    expect(detectConfigFormat('proxy-providers:\n  A:\n    type: http\n')).toBe('mihomo');
    expect(detectConfigFormat('rules:\n  - MATCH,DIRECT\n')).toBe('mihomo');
  });

  it('detects Shadowrocket conf from golden file and bracket section headers', () => {
    expect(detectConfigFormat(goldenShadowrocketConf)).toBe('shadowrocket');
    expect(detectConfigFormat(stripFirstLine(goldenShadowrocketConf))).toBe('shadowrocket');
    expect(detectConfigFormat('[Rule]\nFINAL,DIRECT\n')).toBe('shadowrocket');
    expect(detectConfigFormat('[Proxy Group]\nAuto = url-test, A, B\n')).toBe('shadowrocket');
  });

  it('detects raw subscription URI lists and base64 blobs as subscription', () => {
    expect(detectConfigFormat('ss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:8388#HK-01\n')).toBe(
      'subscription',
    );
    expect(detectConfigFormat('c3M6Ly9ZV1Z6TFRJMU5pMW5ZMjA2Y0dGemN3QDEuMi4zLjQ6ODM4OCNISy0wMQ==')).toBe(
      'subscription',
    );
    expect(detectConfigFormat('')).toBe('subscription');
  });
});

describe('Section 7.7.1: Mihomo golden round-trip', () => {
  it('restores exact project and all secrets when metadata header is intact', () => {
    const res = importConfig(goldenMihomoYaml);

    expect(res.source).toBe('mihomo');
    expect(res.restoredFromMeta).toBe(true);
    expect(res.findings).toHaveLength(0);
    expect(res.project).toEqual(stripSubCaches(goldenProject));
    expect(res.secrets).toEqual(goldenSecrets);
  });

  it('heuristically imports meta-stripped vps-airport.mihomo.yaml into an equivalent project', () => {
    const stripped = stripFirstLine(goldenMihomoYaml);
    const res = importConfig(stripped);

    expect(res.source).toBe('mihomo');
    expect(res.restoredFromMeta).toBe(false);
    expect(res.findings).toHaveLength(0);

    expect(canonicalizeForEquivalence(res.project, res.secrets)).toEqual(
      canonicalizeForEquivalence(goldenProject, goldenSecrets),
    );

    // Recompiling the heuristically imported project should produce matching Mihomo structure
    const recompiled = compileMihomo(res.project, res.secrets);
    expect(recompiled.warnings).toHaveLength(0);
    expect(recompiled.yaml).toContain('dialer-proxy: "TW 前置"');
    expect(recompiled.yaml).toContain('dialer-proxy: "美西 前置"');
    expect(recompiled.yaml).toContain('- "RULE-SET,OpenAI,美西 出口"');
    expect(recompiled.yaml).toContain('- "MATCH,TW 出口"');
  });
});

describe('Section 7.7.2: Shadowrocket golden round-trip', () => {
  const legacyConf = readFileSync(resolve(GOLDEN_DIR, 'fixtures/legacy-policy-path.conf'), 'utf8');

  it('restores the home-screen project without subscription credentials', () => {
    const res = importConfig(goldenShadowrocketConf);
    const expected = stripSubCaches(goldenProject);
    expect(res.restoredFromMeta).toBe(true);
    expect(res.project).toEqual({
      ...expected,
      subscriptions: expected.subscriptions.map(s => ({
        ...s, shadowrocketMode: 'app',
        ...(s.id === 'sub-a' ? { shadowrocketGuardNames: ['美国 专线 03'] } : {}),
        ...(s.id === 'sub-b' ? { shadowrocketGuardNames: ['US 专线 A1'] } : {}),
      })),
    });
    expect(res.secrets).toEqual({});
    const bare = importConfig(stripFirstLine(goldenShadowrocketConf));
    expect(bare.project.subscriptions.filter(s => s.kind === 'airport').map(s => s.name)).toEqual(['机场A', '机场B']);
    expect(bare.project.routes.map(r => r.name)).toEqual(['局域网', 'AI 服务', '国内']);
    expect(bare.secrets).toEqual({});
  });

  it('restores exact project and policy-path secrets when metadata header is intact', () => {
    const res = importConfig(legacyConf);

    expect(res.source).toBe('shadowrocket');
    expect(res.restoredFromMeta).toBe(true);
    expect(res.findings).toHaveLength(0);
    expect(res.project).toEqual(stripSubCaches(goldenProject));
    // Airport A & B URLs are in policy-path; VPS is app mode so not in conf body
    expect(res.secrets['sec-a']).toBe(goldenSecrets['sec-a']);
    expect(res.secrets['sec-b']).toBe(goldenSecrets['sec-b']);
    expect(res.secrets['sec-vps']).toBeUndefined();
  });

  it('heuristically imports meta-stripped vps-airport.shadowrocket.conf with expected findings and merged multi-sub group', () => {
    const stripped = stripFirstLine(legacyConf);
    const res = importConfig(stripped);

    expect(res.source).toBe('shadowrocket');
    expect(res.restoredFromMeta).toBe(false);

    // Subscriptions: Airport A, Airport B (policy-path) + App 内订阅 (app, no URL)
    const subA = res.project.subscriptions.find((s) => s.name === '机场A');
    const subB = res.project.subscriptions.find((s) => s.name === '机场B');
    const appSub = res.project.subscriptions.find((s) => s.shadowrocketMode === 'app');

    expect(subA).toBeDefined();
    expect(subA?.kind).toBe('airport');
    expect(subA?.shadowrocketMode).toBe('policy-path');
    expect(res.secrets[subA!.urlSecretRef]).toBe(goldenSecrets['sec-a']);

    expect(subB).toBeDefined();
    expect(subB?.kind).toBe('airport');
    expect(subB?.shadowrocketMode).toBe('policy-path');
    expect(res.secrets[subB!.urlSecretRef]).toBe(goldenSecrets['sec-b']);

    expect(appSub).toBeDefined();
    expect(res.secrets[appSub!.urlSecretRef]).toBeUndefined();
    expect(appSub?.cache?.nodes.map((n) => n.name)).toEqual(['TW VPS', '美西 VPS']);

    // missing-sub-url finding for App subscription
    const missingSubFindings = res.findings.filter((f) => f.kind === 'missing-sub-url');
    expect(missingSubFindings).toHaveLength(1);
    expect(missingSubFindings[0].ref).toEqual({ kind: 'subscription', id: appSub!.id });

    // Multi-sub subgroups "美西 前置 · 机场A" & "美西 前置 · 机场B" merged back into "美西 前置"
    expect(res.project.policies.map((p) => p.name)).toEqual([
      'TW 前置',
      '美西 前置',
      'TW 出口',
      '美西 出口',
    ]);

    const polTw = res.project.policies.find((p) => p.name === 'TW 前置')!;
    expect(polTw.type).toBe('fallback');
    expect(polTw.healthCheck.timeoutMs).toBe(5000);
    expect(polTw.members).toEqual([
      {
        kind: 'filter',
        filter: {
          subscriptionIds: [subA!.id],
          keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
          excludeKeywords: [],
        },
      },
    ]);

    const polUsw = res.project.policies.find((p) => p.name === '美西 前置')!;
    expect(polUsw.type).toBe('fallback');
    expect(polUsw.members).toEqual([
      {
        kind: 'filter',
        filter: {
          subscriptionIds: [subA!.id, subB!.id],
          keywordGroups: [['美国', 'US'], ['专线']],
          excludeKeywords: [],
        },
      },
    ]);

    // possible-chain findings for TW 出口 and 美西 出口
    const possibleChainFindings = res.findings.filter((f) => f.kind === 'possible-chain');
    expect(possibleChainFindings).toHaveLength(2);
    expect(possibleChainFindings.map((f) => f.details?.policyName)).toEqual(['TW 出口', '美西 出口']);

    // All 3 routes + final restored
    expect(res.project.routes.map((r) => ({ name: r.name, matches: r.matches, target: resolveExitRefName(res.project, r.target) }))).toEqual([
      { name: '局域网', matches: [{ kind: 'preset', preset: 'lan' }], target: 'DIRECT' },
      {
        name: 'AI 服务',
        matches: [
          { kind: 'ruleset', ruleSetId: 'bm7-openai' },
          { kind: 'ruleset', ruleSetId: 'bm7-claude' },
        ],
        target: '美西 出口',
      },
      { name: '国内', matches: [{ kind: 'preset', preset: 'cn' }], target: 'DIRECT' },
    ]);
    expect(resolveExitRefName(res.project, res.project.final)).toBe('TW 出口');
    expect(res.project.settings.ipv6).toBe(false);
    // The config's own [General] is kept as is, so exporting adds no template keys
    expect(res.project.settings.shadowrocket.generalBase).toBe('imported');
    expect(Object.keys(res.project.settings.shadowrocket.generalOverrides).length).toBeGreaterThan(0);
  });
});

describe('Tampered metadata handling (Section 8.4)', () => {
  it('detects externally edited Mihomo YAML, emits meta-modified, respects edits, and enriches from meta', () => {
    const edited = goldenMihomoYaml.replace('  - "MATCH,TW 出口"', '  - "DOMAIN,custom.example.com,美西 出口"\n  - "MATCH,DIRECT"');
    const res = importConfig(edited);

    expect(res.restoredFromMeta).toBe(false);
    expect(res.findings.some((f) => f.kind === 'meta-modified')).toBe(true);
    // Respects edited final = DIRECT and added custom rule
    expect(res.project.final).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(
      res.project.routes.some((r) =>
        r.matches.some((m) => m.kind === 'rule' && m.type === 'DOMAIN' && m.value === 'custom.example.com'),
      ),
    ).toBe(true);
    // Enriched landing subscription name and project name from meta
    expect(res.project.name).toBe('VPS 落地 + 机场前置');
    expect(res.project.subscriptions.some((s) => s.name === '我的 VPS' && s.kind === 'landing')).toBe(true);
  });

  it('detects externally edited Shadowrocket conf, respects edits, and upgrades chains from meta', () => {
    const edited = goldenShadowrocketConf.replace(
      'FINAL,TW 出口',
      'DOMAIN-SUFFIX,edited.example.org,美西 出口\nFINAL,TW 出口',
    );
    const res = importConfig(edited);

    expect(res.restoredFromMeta).toBe(false);
    expect(res.findings.some((f) => f.kind === 'meta-modified')).toBe(true);
    // Added rule from edited body is present
    expect(
      res.project.routes.some((r) =>
        r.matches.some(
          (m) => m.kind === 'rule' && m.type === 'DOMAIN-SUFFIX' && m.value === 'edited.example.org',
        ),
      ),
    ).toBe(true);
    // Chains restored from meta rather than left as possible-chain select policies
    expect(res.project.chains.map((c) => c.name)).toEqual(['TW 出口', '美西 出口']);
    expect(res.findings.some((f) => f.kind === 'possible-chain')).toBe(false);
  });
});

describe('Mihomo importer edge cases (Section 8.2)', () => {
  it('converts deprecated type: relay group into a Chain with deprecated-relay finding', () => {
    const yaml = `
proxies:
  - name: "Front-SS"
    type: ss
    server: 1.2.3.4
    port: 8388
    cipher: aes-256-gcm
    password: secret
  - name: "Landing-Trojan"
    type: trojan
    server: 5.6.7.8
    port: 443
    password: pass
proxy-groups:
  - name: "My-Relay"
    type: relay
    proxies:
      - "Front-SS"
      - "Landing-Trojan"
rules:
  - "MATCH,My-Relay"
`;
    const res = importMihomoYaml(yaml);

    expect(res.project.manualNodes).toHaveLength(2);
    expect(res.project.chains).toHaveLength(1);
    const chain = res.project.chains[0];
    expect(chain.name).toBe('My-Relay');
    expect(chain.landing).toEqual({
      kind: 'manual',
      manualNodeId: res.project.manualNodes[1].id,
    });
    expect(chain.via).toEqual({
      kind: 'node',
      node: { kind: 'manual', manualNodeId: res.project.manualNodes[0].id },
    });
    expect(res.project.final).toEqual({ kind: 'chain', chainId: chain.id });

    const relayFinding = res.findings.find((f) => f.kind === 'deprecated-relay');
    expect(relayFinding).toBeDefined();
    expect(relayFinding?.ref).toEqual({ kind: 'chain', id: chain.id });
  });

  it('handles file/inline providers, ambiguous chain filter, manual dialer-proxy, raw rules, overrides and passthrough', () => {
    const yaml = `
mixed-port: 9090
ipv6: true
tun:
  enable: true
  stack: system
proxies:
  - name: "VPS-Manual"
    type: trojan
    server: 9.9.9.9
    port: 443
    password: mypw
    dialer-proxy: "Airport-Group"
proxy-providers:
  LocalFile:
    type: file
    path: ./local.yaml
  InlineProv:
    type: inline
    payload:
      - name: "Inline-SS"
        type: ss
        server: 2.2.2.2
        port: 8388
        cipher: aes-256-gcm
        password: pw2
  Airport:
    type: http
    url: "https://airport.example.com/sub"
    interval: 43200
  AmbiguousChainProv:
    type: http
    url: "https://vps.example.com/sub"
    filter: "TW|JP"
    override:
      dialer-proxy: "Airport-Group"
proxy-groups:
  - name: "Airport-Group"
    type: url-test
    use:
      - "Airport"
    filter: "(?i)(?:HK|香港)"
    exclude-filter: "(?i)(?:倍率|到期)"
  - name: "Manual-Exit"
    type: select
    proxies:
      - "VPS-Manual"
  - name: "Ambiguous-Exit"
    type: select
    use:
      - "AmbiguousChainProv"
rules:
  - "PROCESS-NAME,curl,DIRECT"
  - "AND,((DOMAIN,a.com),(DST-PORT,443)),Airport-Group"
  - "MATCH,Manual-Exit"
`;
    const res = importMihomoYaml(yaml);

    // Settings overrides & passthrough
    expect(res.project.settings.ipv6).toBe(true);
    expect(res.project.settings.mihomo.overrides['mixed-port']).toBe(9090);
    expect(res.project.passthrough.mihomo).toEqual({ tun: { enable: true, stack: 'system' } });

    // Unsupported providers (file & inline) + inline converted to ManualNode
    const unsupportedFindings = res.findings.filter((f) => f.kind === 'unsupported-provider');
    expect(unsupportedFindings).toHaveLength(2);
    expect(res.project.manualNodes.map((n) => n.name)).toContain('Inline-SS');
    expect(res.project.manualNodes.map((n) => n.name)).toContain('VPS-Manual');

    // Manual dialer-proxy node wrapped by Manual-Exit select group becomes a Chain named Manual-Exit
    const manualChain = res.project.chains.find((c) => c.name === 'Manual-Exit');
    expect(manualChain).toBeDefined();
    expect(manualChain?.landing.kind).toBe('manual');
    expect(resolveExitRefName(res.project, manualChain!.via)).toBe('Airport-Group');

    // Ambiguous chain filter finding
    const ambiguousFinding = res.findings.find((f) => f.kind === 'ambiguous-chain-landing');
    expect(ambiguousFinding).toBeDefined();

    // Filter with include + exclude decompiled
    const airportPol = res.project.policies.find((p) => p.name === 'Airport-Group')!;
    expect(airportPol.members[0]).toMatchObject({
      kind: 'filter',
      filter: {
        keywordGroups: [['HK', '香港']],
        excludeKeywords: ['倍率', '到期'],
      },
    });

    // PROCESS-NAME modeled as rule; AND kept as raw mihomo rule with raw-rule finding
    expect(
      res.project.routes.some((r) =>
        r.matches.some((m) => m.kind === 'rule' && m.type === 'PROCESS-NAME' && m.value === 'curl'),
      ),
    ).toBe(true);
    expect(
      res.project.routes.some((r) =>
        r.matches.some(
          (m) =>
            m.kind === 'raw' &&
            m.target === 'mihomo' &&
            m.line === 'AND,((DOMAIN,a.com),(DST-PORT,443)),Airport-Group',
        ),
      ),
    ).toBe(true);
    expect(res.findings.some((f) => f.kind === 'raw-rule')).toBe(true);
  });
});

describe('Shadowrocket importer edge cases (Section 8.3)', () => {
  it('imports [Proxy] manual nodes, generalOverrides, passthrough sections, and exclude lookahead regex', () => {
    const conf = `[General]
bypass-system = false
ipv6 = true
custom-experimental-flag = yes

[Proxy]
My-Trojan = trojan, trojan.example.com, 443, password=secretpw, sni=trojan.example.com

[Proxy Group]
HK-Clean = url-test, policy-path=https://sub.example.com/sr, policy-regex-filter=(?i)^(?!.*(?:倍率|官网)).*(?:香港|HK), url=http://www.gstatic.com/generate_204, interval=600, tolerance=80, timeout=10
Direct-Exit = select, My-Trojan

[Rule]
DOMAIN-SUFFIX,example.com,Direct-Exit
FINAL,HK-Clean

[Host]
localhost = 127.0.0.1

[URL Rewrite]
^https?://g\\.cn https://www.google.com 302
`;

    const res = importShadowrocketConf(conf);

    // [General] overrides vs passthrough
    expect(res.project.settings.ipv6).toBe(true);
    expect(res.project.settings.shadowrocket.generalOverrides).toEqual({
      'bypass-system': 'false',
      ipv6: 'true',
    });
    // Export writes back exactly the config's own [General] keys, in its order
    const exported = compileShadowrocket(res.project, res.secrets).conf;
    const generalKeys = exported
      .split('[General]')[1]
      .split(/\n\[/)[0]
      .split('\n')
      .map((l) => l.split('=')[0].trim())
      .filter((k) => k && !k.startsWith('#'));
    expect(generalKeys).toEqual(['bypass-system', 'ipv6', 'custom-experimental-flag']);
    expect(res.project.passthrough.shadowrocket?.general).toEqual([
      { key: 'custom-experimental-flag', value: 'yes' },
    ]);

    // [Host] and [URL Rewrite] preserved in passthrough.shadowrocket.sections, [Proxy] excluded
    expect(res.project.passthrough.shadowrocket?.sections?.map((s) => s.name)).toEqual([
      'Host',
      'URL Rewrite',
    ]);

    // [Proxy] -> ManualNode with URI in secrets
    expect(res.project.manualNodes).toHaveLength(1);
    const mn = res.project.manualNodes[0];
    expect(mn.name).toBe('My-Trojan');
    expect(mn.meta.type).toBe('trojan');
    expect(res.secrets[mn.uriSecretRef]).toContain('trojan://secretpw@trojan.example.com:443');

    // Exclude lookahead decompiled cleanly
    const hkPol = res.project.policies.find((p) => p.name === 'HK-Clean')!;
    expect(hkPol.healthCheck.timeoutMs).toBe(10000);
    expect(hkPol.healthCheck.toleranceMs).toBe(80);
    expect(hkPol.members[0]).toMatchObject({
      kind: 'filter',
      filter: {
        keywordGroups: [['香港', 'HK']],
        excludeKeywords: ['倍率', '官网'],
      },
    });

    // Single manual-node select group still emits possible-chain finding
    expect(res.findings.some((f) => f.kind === 'possible-chain' && f.details?.policyName === 'Direct-Exit')).toBe(
      true,
    );
  });
});

describe('Route exception inference on import (Section 4.7 & 8.3)', () => {
  const microsoftSrUrl =
    'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Microsoft/Microsoft.list';
  const microsoftMihomoUrl =
    'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Microsoft/Microsoft.yaml';
  const microsoftListContent = [
    '# Microsoft rules',
    'DOMAIN-SUFFIX,bing.com',
    'DOMAIN-SUFFIX,microsoft.com',
    'DOMAIN,copilot.microsoft.com',
  ].join('\n');
  const microsoftYamlContent = [
    'payload:',
    '  - DOMAIN-SUFFIX,bing.com',
    '  - DOMAIN-SUFFIX,microsoft.com',
    '  - DOMAIN,copilot.microsoft.com',
  ].join('\n');

  it('marks single-rule route immediately above a RULE-SET route as exceptionOf when ruleSetContents matches (Shadowrocket)', () => {
    const conf = `[General]
ipv6 = false

[Proxy Group]
US-Exit = select, DIRECT
General-Proxy = select, DIRECT

[Rule]
# Microsoft 例外（例外：Microsoft）
DOMAIN-SUFFIX,bing.com,US-Exit
# Microsoft
RULE-SET,${microsoftSrUrl},General-Proxy
FINAL,DIRECT
`;

    // Without ruleSetContents: stays a normal route
    const withoutContents = importConfig(conf);
    expect(withoutContents.project.routes).toHaveLength(2);
    expect(withoutContents.project.routes[0].exceptionOf).toBeUndefined();

    // With ruleSetContents (keyed by URL): recognized as exception of Microsoft route
    const withContents = importConfig(conf, {
      ruleSetContents: {
        [microsoftSrUrl]: microsoftListContent,
      },
    });
    expect(withContents.project.routes).toHaveLength(2);
    const [excRoute, parentRoute] = withContents.project.routes;
    expect(excRoute.exceptionOf).toBe(parentRoute.id);
    expect(excRoute.name).toBe('Microsoft 例外');
    expect(excRoute.matches).toEqual([{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' }]);
    expect(parentRoute.matches[0].kind).toBe('ruleset');
  });

  it('marks single-rule route immediately above a RULE-SET route as exceptionOf when ruleSetContents matches (Mihomo)', () => {
    const yaml = `
proxy-groups:
  - name: "US-Exit"
    type: select
    proxies:
      - "DIRECT"
  - name: "General-Proxy"
    type: select
    proxies:
      - "DIRECT"
rule-providers:
  Microsoft:
    type: http
    behavior: classical
    format: yaml
    url: "${microsoftMihomoUrl}"
    path: "./rules/microsoft.yaml"
    interval: 86400
rules:
  - "DOMAIN-SUFFIX,bing.com,US-Exit"
  - "DOMAIN,copilot.microsoft.com,US-Exit"
  - "RULE-SET,Microsoft,General-Proxy"
  - "MATCH,DIRECT"
`;

    // Without ruleSetContents: normal route
    const withoutContents = importMihomoYaml(yaml);
    expect(withoutContents.project.routes).toHaveLength(3);
    expect(withoutContents.project.routes.slice(0, 2).map(r => r.name)).toEqual(['bing.com', 'microsoft.com']);
    expect(withoutContents.project.routes.every(r => !r.exceptionOf)).toBe(true);

    // With ruleSetContents: recognized as exceptionOf parent Microsoft route
    const withContents = importMihomoYaml(yaml, {
      ruleSetContents: {
        [microsoftMihomoUrl]: microsoftYamlContent,
      },
    });
    expect(withContents.project.routes).toHaveLength(2);
    const [excRoute, parentRoute] = withContents.project.routes;
    expect(excRoute.exceptionOf).toBe(parentRoute.id);
    expect(excRoute.name).toBe('Microsoft 例外');
    expect(excRoute.matches).toEqual([
      { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'bing.com' },
      { kind: 'rule', type: 'DOMAIN', value: 'copilot.microsoft.com' },
    ]);

    // Same target as parent must NOT be marked as exception
    const sameTargetYaml = yaml.replace(
      '- "DOMAIN-SUFFIX,bing.com,US-Exit"\n  - "DOMAIN,copilot.microsoft.com,US-Exit"',
      '- "DOMAIN-SUFFIX,bing.com,General-Proxy"',
    );
    const sameTarget = importMihomoYaml(sameTargetYaml, {
      ruleSetContents: {
        [microsoftMihomoUrl]: microsoftYamlContent,
      },
    });
    expect(sameTarget.project.routes.every((r) => r.exceptionOf === undefined)).toBe(true);
  });
});

describe('Mihomo import keeps provider-level filters', () => {
  const yamlWith = (groupExtra: string, provExtra: string) => `
proxy-providers:
  HKOnly:
    type: http
    url: https://a.example.com/sub
    interval: 86400
${provExtra}
  All:
    type: http
    url: https://b.example.net/sub
    interval: 86400
proxy-groups:
  - name: HK
    type: select
    use: [HKOnly, All]
${groupExtra}
rules:
  - MATCH,HK
`;

  it('a provider filter becomes its own filter member and survives re-export', () => {
    const res = importMihomoYaml(yamlWith('', '    filter: "^HK"\n    exclude-filter: "IPLC"'));
    const policy = res.project.policies.find((p) => p.name === 'HK')!;
    const filters = policy.members.filter((m) => m.kind === 'filter').map((m) => (m as { filter: NodeFilter }).filter);
    expect(filters).toHaveLength(2);
    const hkSub = res.project.subscriptions.find((s) => s.name === 'HKOnly')!;
    const restricted = filters.find((f) => f.subscriptionIds.includes(hkSub.id))!;
    expect(restricted.includeRegex).toBe('^HK');
    expect(restricted.excludeRegex ?? restricted.excludeKeywords.join()).toBe('IPLC');
    const out = compileMihomo(res.project, res.secrets).yaml;
    expect(out).toContain('^HK');
    expect(res.findings.filter((f) => f.kind === 'provider-filter')).toEqual([]);
  });

  it('group and provider keyword filters are AND-ed; regexes that cannot merge leave a finding', () => {
    const merged = importMihomoYaml(yamlWith('    filter: "(?i)(?:IPLC)"', '    filter: "(?i)(?:HK|香港)"'));
    const policy = merged.project.policies.find((p) => p.name === 'HK')!;
    const kw = policy.members
      .filter((m) => m.kind === 'filter')
      .map((m) => (m as { filter: NodeFilter }).filter.keywordGroups);
    expect(kw).toContainEqual([['HK', '香港'], ['IPLC']]);

    const clash = importMihomoYaml(yamlWith('    filter: "^JP"', '    filter: "^HK"'));
    expect(clash.findings.some((f) => f.kind === 'provider-filter')).toBe(true);
  });

  it('merges mixed-case provider and group exclude-filters via scoped (?i:...) without dropping either', () => {
    const res = importMihomoYaml(
      yamlWith('    exclude-filter: "(?i)(?:倍率)"', '    exclude-filter: "Test"'),
    );
    expect(res.findings.filter((f) => f.kind === 'provider-filter')).toEqual([]);
    const policy = res.project.policies.find((p) => p.name === 'HK')!;
    const hkSub = res.project.subscriptions.find((s) => s.name === 'HKOnly')!;
    const restricted = policy.members
      .filter((m): m is Extract<typeof m, { kind: 'filter' }> => m.kind === 'filter')
      .map((m) => m.filter)
      .find((f) => f.subscriptionIds.includes(hkSub.id))!;
    expect(restricted.excludeRegex).toBe('(?:(?:Test)|(?i:(?:倍率)))');
  });

  it('does not fold hidden Mihomo subgroups referenced elsewhere or using filtered providers, and keeps duplicate chain-provider select groups', () => {
    const yaml = `
proxy-providers:
  ProvA:
    type: http
    url: https://a.example.com/sub
    interval: 86400
  ProvFiltered:
    type: http
    url: https://b.example.net/sub
    filter: "^SG"
    interval: 86400
  ChainLand:
    type: http
    url: https://vps.example.com/sub
    filter: "^TW VPS$"
    override:
      dialer-proxy: "Parent"
proxy-groups:
  - name: "Parent · 1"
    type: select
    hidden: true
    use: [ProvA]
    filter: "(?i)HK"
  - name: "Parent · 2"
    type: select
    hidden: true
    use: [ProvFiltered]
  - name: "Parent"
    type: select
    proxies: ["Parent · 1", "Parent · 2"]
  - name: "Exit1"
    type: select
    use: [ChainLand]
  - name: "Exit2"
    type: select
    use: [ChainLand]
rules:
  - "DOMAIN,a.example.com,Parent · 1"
  - "MATCH,Exit1"
`;
    const res = importMihomoYaml(yaml);
    // "Parent · 1" is referenced by a rule too, so it must stay as its own Policy
    expect(res.project.policies.some((p) => p.name === 'Parent · 1')).toBe(true);
    // "Parent · 2" uses a filtered provider, so it stays as a Policy carrying the provider filter "^SG"
    const p2 = res.project.policies.find((p) => p.name === 'Parent · 2');
    expect(p2).toBeDefined();
    expect(p2!.members[0]).toMatchObject({ kind: 'filter', filter: { includeRegex: '^SG' } });
    // Chain keeps Exit1's name; Exit2 stays a Policy referencing the chain
    expect(res.project.chains).toHaveLength(1);
    expect(res.project.chains[0].name).toBe('Exit1');
    const exit2 = res.project.policies.find((p) => p.name === 'Exit2');
    expect(exit2).toBeDefined();
    expect(exit2!.members).toEqual([{ kind: 'chain', chainId: res.project.chains[0].id }]);
  });

  it('populates both policies when a hand-written Shadowrocket conf has duplicate [Proxy Group] names', () => {
    const conf = `[Proxy Group]
Dup = select, DIRECT
Dup = select, REJECT

[Rule]
FINAL,Dup
`;
    const res = importShadowrocketConf(conf);
    expect(res.project.policies).toHaveLength(2);
    expect(res.project.policies[0].members).toEqual([{ kind: 'builtin', name: 'DIRECT' }]);
    expect(res.project.policies[1].members).toEqual([{ kind: 'builtin', name: 'REJECT' }]);
  });
});
