import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { TextCache } from '../analysis/tester';
import { compileDomainRegex } from '../analysis/covers';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importMihomoYaml } from '../import/mihomo';
import { importShadowrocketConf } from '../import/shadowrocket';
import { TOOLS } from '../mcp/tools';
import { createEmptyProject } from '../model/defaults';
import { addChain, addManualNode, addRoute, addRouteException, addSubscription } from '../model/ops';
import { parseRuleBatch } from '../model/ruleInput';
import { parseSubscriptionContent, uriToShadowrocketProxyLine } from '../subscription/parse';

describe('review round 6', () => {
  it('a chain landing on a sanitized subscription node filters by the provider’s own name', () => {
    const nodes = parseSubscriptionContent(
      'proxies:\n  - { name: "HK,01", type: ss, server: a.example.com, port: 8388, cipher: aes-128-gcm, password: x }\n',
    );
    let p = createEmptyProject('landing');
    p = addSubscription(p, {
      id: 'sub-a',
      name: '机场A',
      kind: 'landing',
      urlSecretRef: 'sa',
      cache: { fetchedAt: '2026-01-01T00:00:00.000Z', nodes },
    });
    p = addChain(p, {
      id: 'ch',
      name: 'HK',
      landing: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK，01' },
      via: { kind: 'builtin', name: 'DIRECT' },
    });
    const yaml = parseYaml(compileMihomo(p, { sa: 'https://a.example.com/s' }).yaml) as {
      'proxy-providers': Record<string, { filter?: string }>;
    };
    const filters = Object.values(yaml['proxy-providers']).map((pr) => pr.filter);
    expect(filters).toContain('^HK,01$');
    expect(filters).not.toContain('^HK，01$');
  });

  it('export_config shows the agent [MITM] certificates and Mihomo secrets redacted', () => {
    const { project } = importShadowrocketConf(
      [
        '[General]',
        'bypass-system = true',
        '[Rule]',
        'FINAL,DIRECT',
        '[MITM]',
        'hostname = *.example.com',
        'ca-passphrase = hunter2',
        'ca-p12 = MIIKPAIBAzCCCgYGCSqGSIb3DQEHAaCCCfcEggnzMIIJ7zCCBK8',
      ].join('\n'),
    );
    project.passthrough.mihomo = { secret: 'ctrl-secret', 'external-controller': '127.0.0.1:9090' };
    const tool = TOOLS.find((t) => t.name === 'export_config')!;
    for (const target of ['shadowrocket', 'mihomo']) {
      const res = tool.run({ target }, { project, target: 'mihomo', cache: {} as TextCache }, {} as never) as {
        result: { text: string };
      };
      expect(res.result.text).not.toContain('hunter2');
      expect(res.result.text).not.toContain('MIIKPAIB');
      expect(res.result.text).not.toContain('ctrl-secret');
    }
    const sr = tool.run({ target: 'shadowrocket' }, { project, target: 'mihomo', cache: {} as TextCache }, {} as never) as {
      result: { text: string };
    };
    expect(sr.result.text).toContain('hostname = *.example.com');
    expect(sr.result.text).toContain('ca-passphrase = <redacted>');
    // The user's own export keeps them.
    expect(compileShadowrocket(project, {}).conf).toContain('ca-passphrase = hunter2');
  });

  it('DOMAIN-REGEX keeps the pattern’s own case rules', () => {
    expect(compileDomainRegex('^EXAMPLE\\.COM$')?.test('example.com')).toBe(false);
    expect(compileDomainRegex('(?i)^EXAMPLE\\.COM$')?.test('example.com')).toBe(true);
    expect(compileDomainRegex('^example\\.com$')?.test('example.com')).toBe(true);
  });

  it('pasted regexes that differ only in case are both kept, and merge as different exceptions', () => {
    const { rules } = parseRuleBatch('DOMAIN-REGEX,^\\d+\\.example$ DOMAIN-REGEX,^\\D+\\.example$ DOMAIN-SUFFIX,A.com DOMAIN-SUFFIX,a.com');
    expect(rules.map((r) => `${r.type},${r.value}`)).toEqual([
      'DOMAIN-REGEX,^\\d+\\.example$',
      'DOMAIN-REGEX,^\\D+\\.example$',
      'DOMAIN-SUFFIX,A.com',
    ]);
    let p = createEmptyProject('t');
    p = addRoute(p, {
      id: 'parent',
      name: 'P',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'example' }],
      target: { kind: 'builtin', name: 'REJECT' },
      enabled: true,
    });
    for (const value of ['^\\d+\\.example$', '^\\D+\\.example$']) {
      p = addRouteException(p, {
        parentRouteId: 'parent',
        matches: [{ kind: 'rule', type: 'DOMAIN-REGEX', value }],
        target: { kind: 'builtin', name: 'DIRECT' },
      });
    }
    const exc = p.routes.filter((r) => r.exceptionOf === 'parent');
    const values = exc.flatMap((r) => r.matches).map((m) => (m.kind === 'rule' ? m.value : ''));
    expect(values).toEqual(['^\\d+\\.example$', '^\\D+\\.example$']);
  });

  it('refuses transports the [Proxy] line cannot carry instead of exporting plain TCP', () => {
    expect(() => uriToShadowrocketProxyLine('trojan://pw@proxy.example.com:443?type=grpc&serviceName=tunnel#T')).toThrow(/grpc/);
    expect(() => uriToShadowrocketProxyLine('vless://1111-2222@v.example.com:443?type=h2#V')).toThrow(/h2/);
    expect(uriToShadowrocketProxyLine('trojan://pw@proxy.example.com:443?type=ws&path=%2Fx#W')).toContain('ws=true');
    expect(uriToShadowrocketProxyLine('vless://1111-2222@v.example.com:443?type=tcp&security=tls#V')).toContain('tls=true');
  });

  it('Mihomo proxies `HK,01` and `HK，01` import as two manual nodes with distinct names and references', () => {
    const { project } = importMihomoYaml(
      [
        'proxies:',
        '  - { name: "HK,01", type: ss, server: a.example.com, port: 8388, cipher: aes-128-gcm, password: x }',
        '  - { name: "HK，01", type: ss, server: b.example.com, port: 8388, cipher: aes-128-gcm, password: y }',
        'proxy-groups:',
        '  - { name: A, type: select, proxies: ["HK,01"] }',
        '  - { name: B, type: select, proxies: ["HK，01"] }',
        'rules:',
        '  - MATCH,A',
      ].join('\n'),
    );
    const names = project.manualNodes.map((n) => n.name);
    expect(new Set(names).size).toBe(2);
    const byServer = Object.fromEntries(project.manualNodes.map((n) => [n.meta.server, n.id]));
    const member = (policy: string) => {
      const m = project.policies.find((x) => x.name === policy)?.members[0];
      return m?.kind === 'node' && m.node.kind === 'manual' ? m.node.manualNodeId : undefined;
    };
    expect(member('A')).toBe(byServer['a.example.com']);
    expect(member('B')).toBe(byServer['b.example.com']);
  });
});
