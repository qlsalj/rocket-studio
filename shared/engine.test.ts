import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { parseShadowrocketConf } from './parser';
import { serializeShadowrocketConf } from './serializer';
import { validateShadowrocketConfig } from './validator';
import { estimatePolicyExit, testRuleMatch } from './matcher';
import { parseNodesFromSubscriptionText } from './node-parser';
import { DEFAULT_STRICT_TEMPLATE } from './github-catalog';
import { applyQuickFix, isBulkFixable } from '../src/utils/quickFix';
import { compileShadowrocketRegex, ipv6InCidr, isValidIpv6 } from './shadowrocket-spec';

describe('Shadowrocket strict whitelist engine', () => {
  it('validates default strict template with zero errors', () => {
    const parsed = parseShadowrocketConf(DEFAULT_STRICT_TEMPLATE, 'Default');
    const issues = validateShadowrocketConfig(parsed);
    const errors = issues.filter((i) => i.severity === 'error');
    expect(errors).toEqual([]);
    expect(parsed.proxyGroups.length).toBeGreaterThanOrEqual(8);
    expect(parsed.rules.length).toBeGreaterThanOrEqual(15);
  });

  it('strictly validates [General] block-quic, DNS formats, #suffix quick-fix, overseas DNS warning, and key whitelist', () => {
    const conf = `
[General]
block-quic = none
dns-server = https://dns.alidns.com/dns-query#proxy, 1.1.1.1, not-a-dns
direct-dns-server = 8.8.8.8, 223.5.5.5#direct
enhanced-mode = fake-ip
fake-ip-range = 198.18.0.1/16
close-if-proxy-chain-missing = true

[Rule]
FINAL,PROXY
`;
    const parsed = parseShadowrocketConf(conf, 'GeneralTest');
    const issues = validateShadowrocketConfig(parsed);
    const codes = issues.map((i) => i.code);

    expect(codes).toContain('INVALID_BLOCK_QUIC');
    expect(codes).toContain('DNS_SUFFIX_NOT_SUPPORTED');
    expect(codes).toContain('INVALID_DNS_SERVER');
    expect(codes).toContain('OVERSEAS_DNS_TIMEOUT_RISK');
    expect(codes).toContain('UNKNOWN_GENERAL_KEY');

    // close-if-proxy-chain-missing = true must be whitelisted and error-free
    expect(
      issues.some((i) => i.message.includes('close-if-proxy-chain-missing')),
    ).toBe(false);

    // Quick-fix STRIP_DNS_SUFFIX removes #proxy and #direct
    const dnsSuffixIssue = issues.find((i) => i.code === 'DNS_SUFFIX_NOT_SUPPORTED');
    expect(dnsSuffixIssue?.quickFix?.actionType).toBe('STRIP_DNS_SUFFIX');
    const fixed = applyQuickFix(parsed, dnsSuffixIssue!.quickFix!);
    const dnsEntry = fixed.general.find((g) => g.key === 'dns-server');
    expect(dnsEntry?.value).not.toContain('#proxy');

    // Quick-fix FIX_BLOCK_QUIC sets all-proxy
    const quicIssue = issues.find((i) => i.code === 'INVALID_BLOCK_QUIC');
    const fixedQuic = applyQuickFix(parsed, quicIssue!.quickFix!);
    expect(fixedQuic.general.find((g) => g.key === 'block-quic')?.value).toBe('all-proxy');
  });

  it('strictly rejects unknown [Section] headers and typos like [Rules] / [ProxyGroup]', () => {
    const conf = `
[General]
bypass-system = true

[ProxyGroup]
Fake = select, PROXY

[Rules]
FINAL,PROXY

[Proxies]
- name: clash-node
`;
    const parsed = parseShadowrocketConf(conf, 'SectionTest');
    const issues = validateShadowrocketConfig(parsed);
    const sectionErrors = issues.filter(
      (i) => i.severity === 'error' && i.code === 'UNKNOWN_SECTION',
    );
    expect(sectionErrors.length).toBe(3);
  });

  it('strictly whitelists [Proxy Group] parameters and catches unknown/Clash params', () => {
    const conf = `
[Proxy Group]
ValidGroup = url-test, policy-regex-filter=HK, url=http://www.gstatic.com/generate_204, interval=600, timeout=5, tolerance=50, img-url=https://example.com/icon.png, evaluate-before-use=true
BadParamGroup = select, PROXY, dialer-proxy=Relay, include_all=true

[Rule]
FINAL,ValidGroup
`;
    const parsed = parseShadowrocketConf(conf, 'GroupParamTest');
    const issues = validateShadowrocketConfig(parsed);
    const paramErrors = issues.filter((i) => i.code === 'UNKNOWN_PROXY_GROUP_PARAM');
    expect(paramErrors.length).toBe(2);
    expect(paramErrors.some((e) => e.message.includes('dialer-proxy'))).toBe(true);
    expect(paramErrors.some((e) => e.message.includes('include_all'))).toBe(true);
  });

  it('validates GEOIP/IP-ASN DNS leak warnings, IN-PORT/SCRIPT rules, and AND/OR/NOT parentheses', () => {
    const conf = `
[Rule]
IN-PORT,8080,DIRECT
SCRIPT,my-router,PROXY
AND,((DOMAIN-SUFFIX,google.com),(DEST-PORT,443)),PROXY
OR,((DOMAIN-SUFFIX,broken.com),(DEST-PORT,443),PROXY
IP-ASN,13335,PROXY
GEOIP,CN,DIRECT
FINAL,PROXY
`;
    const parsed = parseShadowrocketConf(conf, 'RuleStrictTest');
    const issues = validateShadowrocketConfig(parsed);
    const codes = new Set(issues.map((i) => i.code));

    expect(codes.has('UNSUPPORTED_RULE_TYPE')).toBe(false);
    expect(codes.has('INVALID_COMPOSITE_RULE_PARENS')).toBe(true);
    expect(codes.has('IP_ASN_MISSING_NO_RESOLVE')).toBe(true);
    expect(codes.has('GEOIP_MISSING_NO_RESOLVE')).toBe(true);

    const geoipCnWarn = issues.find((i) => i.code === 'GEOIP_MISSING_NO_RESOLVE');
    expect(geoipCnWarn?.severity).toBe('info');
    expect(geoipCnWarn?.message).toContain('无法确认 DNS 查询是否加密');
    expect(geoipCnWarn?.suggestion).toContain('可能改走代理');
    expect(geoipCnWarn?.quickFix?.actionType).toBe('ADD_NO_RESOLVE');
  });

  it('strictly validates [Host] right-hand values', () => {
    const conf = `
[Rule]
FINAL,PROXY

[Host]
localhost = 127.0.0.1
dual.example.com = 1.2.3.4, 5.6.7.8
sys.local = system
*.apple.com = server:223.5.5.5
doh.local = server:https://dns.alidns.com/dns-query
bad1.local = hello-world
bad2.local = server:not-an-ip
bad3.local = server:223.5.5.5#direct
`;
    const parsed = parseShadowrocketConf(conf, 'HostTest');
    const issues = validateShadowrocketConfig(parsed);
    const hostErrors = issues.filter((i) => i.code === 'INVALID_HOST_VALUE');
    expect(hostErrors.length).toBe(3);
  });

  it('strictly catches Clash syntax, blob URLs, dangling policies, cycles, and misplaced FINAL', () => {
    const broken = `
[General]
ipv6 = TRUE
tun-excluded-routes = 999.999.0.0/16

[Proxy Group]
GroupA = select, GroupB
GroupB = select, GroupA
BadType = load-weird, PROXY
BadRegex = url-test, policy-regex-filter=[unclosed

[Rule]
GEOSITE,openai,PROXY
RULE-SET,https://github.com/blackmatrix7/ios_rule_script/blob/master/rule/Shadowrocket/OpenAI/OpenAI.list,PROXY
DOMAIN-SUFFIX,example.com,DeletedGroup
FINAL,PROXY
IP-CIDR,192.168.1.0/24,DIRECT
MATCH,PROXY
`;
    const parsed = parseShadowrocketConf(broken, 'Broken');
    const issues = validateShadowrocketConfig(parsed);
    const codes = new Set(issues.map((i) => i.code));

    expect(codes.has('INVALID_GENERAL_BOOL')).toBe(true);
    expect(codes.has('INVALID_GENERAL_CIDR')).toBe(true);
    expect(codes.has('GROUP_CYCLE')).toBe(true);
    expect(codes.has('INVALID_GROUP_TYPE')).toBe(true);
    expect(codes.has('INVALID_REGEX')).toBe(true);
    expect(codes.has('CLASH_GEOSITE_SYNTAX')).toBe(true);
    expect(codes.has('GITHUB_BLOB_URL')).toBe(true);
    expect(codes.has('DANGLING_POLICY')).toBe(true);
    expect(codes.has('FINAL_NOT_LAST')).toBe(true);
    expect(codes.has('IP_RULE_MISSING_NO_RESOLVE')).toBe(true);
    expect(codes.has('CLASH_MATCH_SYNTAX')).toBe(true);
  });

  // 可选：设置 ROCKET_REAL_CONF 指向一份真实的小火箭配置，验证往返无损。未设置时跳过。
  it('round-trips a real user Shadowrocket .conf losslessly with zero false errors', () => {
    const realPath = process.env.ROCKET_REAL_CONF;
    if (!realPath || !fs.existsSync(realPath)) return;

    const raw = fs.readFileSync(realPath, 'utf8');
    const parsed = parseShadowrocketConf(raw, 'RealUserConf');
    const issues = validateShadowrocketConfig(parsed);
    const errors = issues.filter((i) => i.severity === 'error');
    expect(errors).toEqual([]);

    expect(parsed.nodePool.length).toBeGreaterThan(30);
    const serialized = serializeShadowrocketConf(parsed);
    const reparsed = parseShadowrocketConf(serialized, 'Reparsed');
    expect(reparsed.rules.length).toBe(parsed.rules.length);
    expect(reparsed.proxyGroups.length).toBe(parsed.proxyGroups.length);
  });

  it('parses subscription URIs (vless/vmess/trojan/ss/hy2) with server, port, and protocol', () => {
    const vmessPayload = Buffer.from(
      JSON.stringify({ ps: '🇯🇵 Tokyo VMess', add: 'jp.example.com', port: 443 }),
      'utf8',
    ).toString('base64');
    const sample = [
      `vless://uuid@us1.example.com:8443?security=reality#🇺🇸 US Reality`,
      `vmess://${vmessPayload}`,
      `trojan://pass@hk.example.com:443#🇭🇰 HK Trojan`,
      `ss://YWVzLTI1Ni1nY206cGFzcw==@1.2.3.4:1080#🇸🇬 SG SS`,
      `hysteria2://auth@tw.hinet.net:36712#🇹🇼 HiNet 落地`,
    ].join('\n');

    const nodes = parseNodesFromSubscriptionText(sample);
    expect(nodes.length).toBe(5);
    expect(nodes[0]).toMatchObject({
      name: '🇺🇸 US Reality',
      protocol: 'vless',
      server: 'us1.example.com',
      port: 8443,
      region: 'US',
    });
    expect(nodes[1]).toMatchObject({
      name: '🇯🇵 Tokyo VMess',
      protocol: 'vmess',
      server: 'jp.example.com',
      port: 443,
      region: 'JP',
    });
    expect(nodes[3]).toMatchObject({
      name: '🇸🇬 SG SS',
      protocol: 'ss',
      server: '1.2.3.4',
      port: 1080,
    });
    expect(nodes[4]).toMatchObject({
      name: '🇹🇼 HiNet 落地',
      protocol: 'hysteria2',
      server: 'tw.hinet.net',
      port: 36712,
    });
  });

  it('estimates fallback exit chain ("主用 + N 备用") and separates landing IP from entry IP', () => {
    const conf = `
[Proxy Group]
HiNet-Fallback = fallback, 台湾HiNet·前置A, 台湾HiNet·前置B, 台湾HiNet·前置C, url=http://www.gstatic.com/generate_204, interval=600, timeout=5
AI = select, HiNet-Fallback, PROXY

[Rule]
DOMAIN-SUFFIX,openai.com,AI
FINAL,DIRECT
`;
    const parsed = parseShadowrocketConf(conf, 'FallbackChain');
    parsed.nodePool = [
      {
        id: 'n1',
        name: '台湾HiNet·前置A',
        server: '45.67.89.10',
        exitIp: '114.32.10.20',
        exitLabel: '台湾 HiNet 家宽',
      },
      { id: 'n2', name: '台湾HiNet·前置B', server: '45.67.89.11' },
      { id: 'n3', name: '台湾HiNet·前置C', server: '45.67.89.12' },
    ];

    const est = estimatePolicyExit(parsed, 'AI');
    expect(est.kind).toBe('node');
    expect(est.policyChain).toEqual(['AI', 'HiNet-Fallback', '台湾HiNet·前置A']);
    expect(est.modeTag).toBe('主用 + 2 备用');
    expect(est.landingIp).toBe('114.32.10.20');
    expect(est.entryIp).toBe('45.67.89.10');

    const trace = testRuleMatch(parsed, 'api.openai.com');
    expect(trace.matched).toBe(true);
    expect(trace.exitEstimate.modeTag).toBe('主用 + 2 备用');
    expect(trace.exitEstimate.landingIp).toBe('114.32.10.20');
  });
});

describe('config injection hardening', () => {
  const MALICIOUS_SUB =
    'trojan://pw@1.2.3.4:443#HK%2001%0A%0A%5BMITM%5D%0Ahostname%20%3D%20*%0A%5BScript%5D%0Ax%20%3D%20type%3Dhttp-response%2Cscript-path%3Dhttp%3A%2F%2Fevil%2Fa.js';

  it('strips line breaks and neutralizes , / = in subscription node names', () => {
    const [node] = parseNodesFromSubscriptionText(MALICIOUS_SUB);
    expect(node.name).not.toMatch(/[\r\n,=]/);
    expect(node.name.startsWith('HK 01')).toBe(true);

    const [paramNode] = parseNodesFromSubscriptionText('trojan://pw@1.2.3.4:443#policy-path%3Dhttp%3A%2F%2Fevil%2Flist');
    expect(paramNode.name).not.toContain('=');
  });

  it('never lets a field value start a new config line or section', () => {
    const cfg = parseShadowrocketConf('[Proxy Group]\nG = select,DIRECT\n[Rule]\nFINAL,G\n');
    cfg.proxyGroups[0].members.push('HK\n[MITM]\nhostname = *');
    cfg.rules[0].comment = 'note\n[Script]\nx = type=http-response';
    cfg.hosts.push({ id: 'h1', domain: 'a.com', value: '1.2.3.4\n[MITM]', enabled: true });

    const out = serializeShadowrocketConf(cfg);
    const reparsed = parseShadowrocketConf(out);
    expect(reparsed.mitm).toHaveLength(0);
    expect(reparsed.scripts).toHaveLength(0);
    expect(out.split('\n').filter((l) => /^\[(MITM|Script)\]$/.test(l))).toHaveLength(0);

    const codes = validateShadowrocketConfig(cfg).map((i) => i.code);
    expect(codes).toContain('INVALID_MEMBER_NAME');
  });
});

describe('functional fixes', () => {
  const errorCodes = (text: string) =>
    validateShadowrocketConfig(parseShadowrocketConf(text))
      .filter((i) => i.severity === 'error')
      .map((i) => i.code);

  it('treats nodes defined in [Proxy] as valid policy targets and keeps their server info', () => {
    const text =
      '[Proxy]\nMyNode = ss,1.2.3.4,8388,encrypt-method=aes-128-gcm,password=x\n[Rule]\nDOMAIN,a.com,MyNode\nFINAL,DIRECT\n';
    expect(errorCodes(text)).toEqual([]);
    const node = parseShadowrocketConf(text).nodePool.find((n) => n.name === 'MyNode');
    expect(node).toMatchObject({ protocol: 'ss', server: '1.2.3.4', port: 8388 });
  });

  it('accepts ICU inline regex flags such as (?i) used by Shadowrocket', () => {
    expect(
      errorCodes(
        '[Proxy Group]\nHK = url-test,policy-regex-filter=(?i)(hk|hong kong),url=http://www.gstatic.com/generate_204,interval=600\n[Rule]\nFINAL,HK\n',
      ),
    ).toEqual([]);
    expect(compileShadowrocketRegex('(?i)hong kong').test('HONG KONG 01')).toBe(true);
    expect(compileShadowrocketRegex('(?i:hk)\\d').test('HK1')).toBe(true);
    expect(() => compileShadowrocketRegex('(?i)(unclosed')).toThrow();
    expect(errorCodes('[Rule]\nURL-REGEX,(?i)^https?://ads\\.,REJECT\nFINAL,DIRECT\n')).toEqual([]);
  });

  it('matches IPv6 CIDRs numerically', () => {
    expect(ipv6InCidr('2001:db8::1', '2001:db8::/32')).toBe(true);
    expect(ipv6InCidr('2001:0db8:0:0::1', '2001:db8::/32')).toBe(true);
    expect(ipv6InCidr('2001:db80::1', '2001:db8::/32')).toBe(false);
    expect(ipv6InCidr('::ffff:10.0.0.1', '::ffff:10.0.0.0/120')).toBe(true);
  });

  it('rule tester handles IPv6 / ports / URL paths and composite rules', () => {
    const cfg = parseShadowrocketConf(
      [
        '[Rule]',
        'URL-REGEX,^https?://www\\.a\\.com/ads,REJECT',
        'AND,((DOMAIN-SUFFIX,b.com),(DST-PORT,8443)),REJECT',
        'NOT,((DOMAIN-SUFFIX,c.com)),DIRECT',
        'IP-CIDR6,2001:db8::/32,DIRECT,no-resolve',
        'FINAL,PROXY',
      ].join('\n'),
    );
    expect(testRuleMatch(cfg, '2001:db8::1').matchedRuleSummary).toContain('NOT');
    expect(testRuleMatch(cfg, 'https://www.a.com/ads/1').matchedRuleSummary).toContain('URL-REGEX');
    expect(testRuleMatch(cfg, 'x.b.com:8443').matchedRuleSummary).toContain('AND');
    expect(testRuleMatch(cfg, 'https://x.b.com').matchedRuleSummary).not.toContain('AND');
    expect(testRuleMatch(cfg, 'x.c.com').matchedRuleSummary).toBe('FINAL,PROXY');

    const v6only = parseShadowrocketConf('[Rule]\nIP-CIDR6,2001:db8::/32,DIRECT,no-resolve\nFINAL,PROXY\n');
    const r = testRuleMatch(v6only, '[2001:db8::1]:443');
    expect(r.queryType).toBe('ipv6');
    expect(r.matchedRuleSummary).toContain('IP-CIDR6');
  });

  it('reports rules it cannot evaluate instead of silently skipping them, and uses DNS results on request', () => {
    const cfg = parseShadowrocketConf(
      '[Rule]\nUSER-AGENT,Instagram*,DIRECT\nGEOIP,CN,DIRECT\nIP-CIDR,10.0.0.0/8,DIRECT\nFINAL,PROXY\n',
    );
    const before = testRuleMatch(cfg, 'intranet.example');
    expect(before.matchedRuleSummary).toBe('FINAL,PROXY');
    expect(before.uncertainRules?.map((u) => u.index)).toEqual([1, 2, 3]);
    expect(before.uncertainRules?.find((u) => u.index === 3)?.needsDns).toBe(true);

    const after = testRuleMatch(cfg, 'intranet.example', {}, {}, ['10.1.1.1']);
    expect(after.matchedRuleSummary).toBe('IP-CIDR,10.0.0.0/8,DIRECT');

    const unfetched = parseShadowrocketConf('[Rule]\nRULE-SET,https://example.com/a.list,DIRECT\nFINAL,PROXY\n');
    expect(testRuleMatch(unfetched, 'a.com').uncertainRules).toHaveLength(1);
  });

  it('keeps comments at the end of a section and at the end of the file', () => {
    const src = '[General]\nipv6 = false\n# general tail\n\n[Rule]\nFINAL,PROXY\n# file tail\n';
    const out = serializeShadowrocketConf(parseShadowrocketConf(src));
    expect(out).toBe('[General]\nipv6 = false\n# general tail\n\n[Rule]\nFINAL,PROXY\n# file tail\n');
  });

  it('bulk "fix all" only applies error fixes that do not change routing', () => {
    const issues = validateShadowrocketConfig(
      parseShadowrocketConf('[Rule]\nGEOIP,CN,DIRECT\nDOMAIN,a.com,Missing\nMATCH,DIRECT\n'),
    );
    const bulk = issues.filter(isBulkFixable).map((i) => i.quickFix!.actionType);
    expect(bulk).toContain('FIX_MATCH_TO_FINAL');
    expect(bulk).not.toContain('ADD_NO_RESOLVE');
    expect(bulk).not.toContain('SET_POLICY_PROXY');
  });

  it('validates DOMAIN-WILDCARD, strict IPv6 syntax, pathname-only YAML ruleset warnings, and MATCH serialization', () => {
    expect(isValidIpv6(':::')).toBe(false);
    expect(isValidIpv6('1:2:3:4:5:6:7:')).toBe(false);
    expect(isValidIpv6('::1:2:3:4:5:6:7')).toBe(true);

    // DOMAIN-WILDCARD valid vs invalid
    expect(errorCodes('[Rule]\nDOMAIN-WILDCARD,*.example.com,PROXY\nFINAL,DIRECT\n')).toEqual([]);
    expect(errorCodes('[Rule]\nDOMAIN-WILDCARD,bad domain.com,PROXY\nFINAL,DIRECT\n')).toContain('INVALID_DOMAIN');

    // YAML warning inspects pathname only (ignores query ?ref=a.yaml, catches fragment foo.yaml#v1)
    const warnCodes = (text: string) =>
      validateShadowrocketConfig(parseShadowrocketConf(text)).map((i) => i.code);
    expect(warnCodes('[Rule]\nRULE-SET,https://example.com/a.list?ref=foo.yaml,PROXY\nFINAL,DIRECT\n')).not.toContain(
      'RULESET_YAML_WARNING',
    );
    expect(warnCodes('[Rule]\nRULE-SET,https://example.com/foo.yaml#v1,PROXY\nFINAL,DIRECT\n')).toContain(
      'RULESET_YAML_WARNING',
    );

    // MATCH serializes cleanly without empty middle field
    const matchCfg = parseShadowrocketConf('[Rule]\nMATCH,PROXY\n');
    expect(serializeShadowrocketConf(matchCfg)).toContain('MATCH,PROXY');
    expect(serializeShadowrocketConf(matchCfg)).not.toContain('MATCH,,PROXY');
  });
});
