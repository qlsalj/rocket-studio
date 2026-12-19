import { describe, expect, it } from 'vitest';
import {
  appendExactExcludesToRegex,
  compileNodeFilter,
  compileShadowrocketFilterRegex,
  escapeRegex,
  isRe2Compatible,
  matchNodesByFilter,
  tryDecompileFilterRegex,
} from '../compile/filters';
import {
  escapeExactNodeFilter,
  hasInvalidNameChars,
  resolveExitRefName,
  resolveNodeRefName,
} from '../compile/names';
import {
  CN_ACL4SSR_URL,
  expandPresetMihomo,
  expandPresetShadowrocket,
} from '../compile/presets';
import { catalogToRuleSetEntry, findCatalogByUrl } from '../compile/rulesets';
import { GITHUB_RULESET_CATALOG } from '../github-catalog';
import { createEmptyProject } from '../model/defaults';
import type { CachedNode, NodeFilter } from '../model/types';
import {
  mihomoProxyToUri,
  parseSubscriptionContent,
  uriToMihomoProxy,
  uriToShadowrocketProxyLine,
} from '../subscription/parse';
import { parseSubscriptionUserinfo } from '../subscription/userinfo';
import { shadowrocketProxyLineToManualNodeData } from '../import/shadowrocket';
import { parseNodesFromSubscriptionText } from '../node-parser';
import { __setRegExpModifierSupportForTest, compileShadowrocketRegex } from '../shadowrocket-spec';

const SAMPLE_NODES: CachedNode[] = [
  { name: '香港 IPLC 专线 01', type: 'trojan', region: 'HK' },
  { name: '日本 IEPL 专线 02', type: 'trojan', region: 'JP' },
  { name: '美国 专线 03', type: 'vless', region: 'US' },
  { name: '香港 普通 04', type: 'ss', region: 'HK' },
  { name: '专线 HK-05 (高倍率)', type: 'vmess', region: 'HK' },
  { name: '新加坡 [IPLC] +1.5x', type: 'hysteria2', region: 'SG' },
  { name: '剩余流量：100GB', type: 'ss', region: 'OTHER' },
];

describe('shared/compile/filters', () => {
  it('matches the exact Section 4.4 2-group example', () => {
    const filter: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
      excludeKeywords: [],
    };
    const compiled = compileNodeFilter(filter);
    expect(compiled.include).toBe(
      '(?i)(?:(?:港|(?:^|[^A-Za-z])HK(?:[^A-Za-z]|$)|日本|(?:^|[^A-Za-z])JP(?:[^A-Za-z]|$)).*(?:专线)|(?:专线).*(?:港|(?:^|[^A-Za-z])HK(?:[^A-Za-z]|$)|日本|(?:^|[^A-Za-z])JP(?:[^A-Za-z]|$))|专线HK(?:[^A-Za-z]|$)|(?:^|[^A-Za-z])HK专线|专线JP(?:[^A-Za-z]|$)|(?:^|[^A-Za-z])JP专线)',
    );
    expect(compiled.exclude).toBeUndefined();
    expect(isRe2Compatible(compiled.include)).toBe(true);

    const matched = matchNodesByFilter(SAMPLE_NODES, filter).map((n) => n.name);
    expect(matched).toEqual(['香港 IPLC 专线 01', '日本 IEPL 专线 02', '专线 HK-05 (高倍率)']);
  });

  it('compiles excludeKeywords and filters out matching nodes', () => {
    const filter: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
      excludeKeywords: ['高倍率', 'IEPL'],
    };
    const compiled = compileNodeFilter(filter);
    expect(compiled.exclude).toBe('(?i)(?:高倍率|IEPL)');
    expect(isRe2Compatible(compiled.exclude!)).toBe(true);

    const matched = matchNodesByFilter(SAMPLE_NODES, filter).map((n) => n.name);
    expect(matched).toEqual(['香港 IPLC 专线 01']);
  });

  it('escapes regex metacharacters like .()+[]', () => {
    expect(escapeRegex('a.b(c)+[d]*?^${}|\\')).toBe('a\\.b\\(c\\)\\+\\[d\\]\\*\\?\\^\\$\\{\\}\\|\\\\');

    const filter: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['[IPLC]'], ['+1.5x']],
      excludeKeywords: ['(高倍率)'],
    };
    const compiled = compileNodeFilter(filter);
    expect(compiled.include).toContain('\\[IPLC\\]');
    expect(compiled.include).toContain('\\+1\\.5x');
    expect(compiled.exclude).toBe('(?i)(?:\\(高倍率\\))');

    const matched = matchNodesByFilter(SAMPLE_NODES, filter).map((n) => n.name);
    expect(matched).toEqual(['新加坡 [IPLC] +1.5x']);
  });

  it('generates all 6 permutations for 3 keyword groups and stays RE2-compatible', () => {
    const filter: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['HK', '香港'], ['IPLC'], ['01']],
      excludeKeywords: [],
    };
    const compiled = compileNodeFilter(filter);
    expect(isRe2Compatible(compiled.include)).toBe(true);
    expect(tryDecompileFilterRegex(compiled.include).keywordGroups).toEqual([
      ['HK', '香港'],
      ['IPLC'],
      ['01'],
    ]);

    const extraNodes: CachedNode[] = [
      ...SAMPLE_NODES,
      { name: 'HK01 IPLC', type: 'trojan' },
      { name: 'IPLC HK01', type: 'trojan' },
      { name: 'AHK01 IPLC', type: 'trojan' },
    ];
    const matched = matchNodesByFilter(extraNodes, filter).map((n) => n.name);
    expect(matched).toEqual(['香港 IPLC 专线 01', 'HK01 IPLC', 'IPLC HK01']);
  });

  it('ignores keywordGroups when includeRegex is set', () => {
    const filter: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['香港']],
      excludeKeywords: ['普通'],
      includeRegex: '(?i)美国',
      excludeRegex: '04',
    };
    const compiled = compileNodeFilter(filter);
    expect(compiled.include).toBe('(?i)美国');
    expect(compiled.exclude).toBe('04');

    const matched = matchNodesByFilter(SAMPLE_NODES, filter).map((n) => n.name);
    expect(matched).toEqual(['美国 专线 03']);
  });

  it('checks RE2 compatibility accurately', () => {
    expect(isRe2Compatible('(?i)(?:HK|JP).*(?:IPLC)')).toBe(true);
    expect(isRe2Compatible('^[a-z0-9_+]+$')).toBe(true);
    expect(isRe2Compatible('foo\\1bar')).toBe(false);
    expect(isRe2Compatible('foo\\\\1bar')).toBe(true); // escaped backslash + literal 1
    expect(isRe2Compatible('(?=foo)')).toBe(false);
    expect(isRe2Compatible('(?!foo)')).toBe(false);
    expect(isRe2Compatible('(?<=foo)')).toBe(false);
    expect(isRe2Compatible('(?<!foo)')).toBe(false);
    expect(isRe2Compatible('(?>foo)')).toBe(false);
    expect(isRe2Compatible('a*+')).toBe(false);
    expect(isRe2Compatible('a++')).toBe(false);
    expect(isRe2Compatible('a?+')).toBe(false);
    expect(isRe2Compatible('[a*+?+]')).toBe(true); // literal inside char class
  });

  it('compiles Shadowrocket ICU filter regex with and without exclude', () => {
    const { include } = compileNodeFilter({
      subscriptionIds: ['sub-a'],
      keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
      excludeKeywords: [],
    });
    expect(compileShadowrocketFilterRegex(include)).toBe(include);
    expect(compileShadowrocketFilterRegex('(?i)hk|jp')).toBe('(?i)(?:hk|jp)');
    expect(compileShadowrocketFilterRegex('(?i)(?:港|HK)', '(?i)(?:剩余|过期)')).toBe(
      '(?i)^(?!.*(?:剩余|过期)).*(?:港|HK)',
    );
  });

  it('decompiles canonical 1/2/3-group regexes and Shadowrocket lookahead back to keywords', () => {
    // 2 groups + exclude (Mihomo)
    const f2: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
      excludeKeywords: ['剩余', '到期'],
    };
    const c2 = compileNodeFilter(f2);
    expect(tryDecompileFilterRegex(c2.include, c2.exclude)).toEqual({
      keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
      excludeKeywords: ['剩余', '到期'],
    });

    // 3 groups (Mihomo)
    const f3: NodeFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [['HK'], ['IPLC', 'IEPL'], ['01']],
      excludeKeywords: [],
    };
    const c3 = compileNodeFilter(f3);
    expect(tryDecompileFilterRegex(c3.include)).toEqual({
      keywordGroups: [['HK'], ['IPLC', 'IEPL'], ['01']],
      excludeKeywords: [],
    });

    // Shadowrocket combined ICU lookahead
    const sr = compileShadowrocketFilterRegex(c2.include, c2.exclude);
    expect(tryDecompileFilterRegex(sr)).toEqual({
      keywordGroups: [['港', 'HK', '日本', 'JP'], ['专线']],
      excludeKeywords: ['剩余', '到期'],
    });

    // Non-canonical raw regex falls back to includeRegex
    const raw = tryDecompileFilterRegex('^HK-\\d{2}$');
    expect(raw.includeRegex).toBe('^HK-\\d{2}$');
    expect(raw.keywordGroups).toEqual([]);
  });
});

describe('shared/compile/presets, names, rulesets', () => {
  it('expands lan and cn presets for Mihomo and Shadowrocket', () => {
    const mLan = expandPresetMihomo('lan', 'DIRECT');
    const srLan = expandPresetShadowrocket('lan', 'DIRECT');
    expect(mLan).toEqual([
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
      'IP-CIDR6,fe80::/10,DIRECT,no-resolve',
    ]);
    expect(srLan).toEqual(mLan);

    expect(expandPresetMihomo('cn', 'DIRECT')).toEqual([
      'GEOSITE,CN,DIRECT',
      'GEOIP,CN,DIRECT,no-resolve',
    ]);
    expect(expandPresetShadowrocket('cn', 'DIRECT')).toEqual([
      `RULE-SET,${CN_ACL4SSR_URL},DIRECT`,
      'GEOIP,CN,DIRECT,no-resolve',
    ]);
  });

  it('resolves names and catalog rulesets cleanly', () => {
    expect(escapeExactNodeFilter('TW VPS')).toBe('^TW VPS$');
    expect(escapeExactNodeFilter('Node (1).a')).toBe('^Node \\(1\\)\\.a$');
    expect(hasInvalidNameChars('TW 出口')).toBe(false);
    expect(hasInvalidNameChars('Bad,Name')).toBe(true);
    expect(hasInvalidNameChars('Bad=Name')).toBe(true);

    const project = createEmptyProject('Test');
    project.subscriptions.push({
      id: 'sub-1',
      name: 'VPS',
      kind: 'landing',
      urlSecretRef: 'sec-1',
      updateIntervalHours: 24,
      shadowrocketMode: 'app',
    });
    expect(resolveNodeRefName(project, { kind: 'sub', subscriptionId: 'sub-1', nodeName: 'TW VPS' })).toBe(
      'TW VPS',
    );
    expect(resolveExitRefName(project, { kind: 'builtin', name: 'DIRECT' })).toBe('DIRECT');

    const openaiCatalog = GITHUB_RULESET_CATALOG.find((c) => c.id === 'bm7-openai')!;
    const entry = catalogToRuleSetEntry(openaiCatalog);
    expect(entry.id).toBe('bm7-openai');
    expect(entry.name).toBe('OpenAI');
    expect(entry.shadowrocketUrl).toBe(openaiCatalog.url);
    expect(entry.mihomo?.url).toBe(
      'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/OpenAI/OpenAI.yaml',
    );
    expect(findCatalogByUrl(openaiCatalog.url)?.id).toBe('bm7-openai');
    expect(findCatalogByUrl(entry.mihomo!.url)?.id).toBe('bm7-openai');
  });
});

describe('shared/subscription/userinfo & parse', () => {
  it('parses Subscription-Userinfo header', () => {
    const info = parseSubscriptionUserinfo(
      'upload=123456; download=789012; total=10737418240; expire=1735689600',
    );
    expect(info).toEqual({
      upload: 123456,
      download: 789012,
      total: 10737418240,
      expire: 1735689600,
    });
  });

  it('parses Clash YAML and URI subscriptions with sanitized names', () => {
    const yamlSub = `
proxies:
  - name: "香港, 节点=01"
    type: trojan
    server: hk.example.com
    port: 443
    password: secret
  - name: "TW VPS"
    type: hy2
    server: tw.example.com
    port: 8443
    password: secret
`;
    const nodes = parseSubscriptionContent(yamlSub);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({
      name: '香港， 节点＝01',
      type: 'trojan',
      server: 'hk.example.com',
      port: 443,
      region: 'HK',
    });
    expect(nodes[1]).toMatchObject({
      name: 'TW VPS',
      type: 'hysteria2',
      region: 'TW',
    });
  });

  it('round-trips supported protocols between URI and Mihomo proxy and builds Shadowrocket lines', () => {
    const uris = [
      'ss://YWVzLTI1Ni1nY206cGFzc3dvcmQ=@ss.example.com:8388#SS%20Node',
      'trojan://secretpass@tr.example.com:443?sni=tr.example.com&allowInsecure=1#Trojan%20Node',
      'vless://11111111-2222-3333-4444-555555555555@vl.example.com:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=PUBKEY123&sid=abcd&type=tcp#VLESS%20Reality',
      'hysteria2://hy2pass@hy.example.com:443?sni=hy.example.com&obfs=salamander&obfs-password=obfspw#HY2%20Node',
      'tuic://11111111-2222-3333-4444-555555555555:tuicpass@tu.example.com:443?sni=tu.example.com&congestion_control=bbr&alpn=h3#TUIC%20Node',
      `vmess://${Buffer.from(
        JSON.stringify({
          v: '2',
          ps: 'VMess WS',
          add: 'vm.example.com',
          port: '443',
          id: '11111111-2222-3333-4444-555555555555',
          aid: '0',
          scy: 'auto',
          net: 'ws',
          host: 'cdn.example.com',
          path: '/ws',
          tls: 'tls',
          sni: 'cdn.example.com',
        }),
      ).toString('base64')}`,
    ];

    for (const uri of uris) {
      const proxy = uriToMihomoProxy(uri);
      const backUri = mihomoProxyToUri(proxy);
      const proxy2 = uriToMihomoProxy(backUri);
      expect(proxy2).toEqual(proxy);

      const srLine = uriToShadowrocketProxyLine(uri);
      expect(srLine).toContain(`${proxy.name} = ${proxy.type}, ${proxy.server}, ${proxy.port}`);
    }

    expect(() => uriToMihomoProxy('wireguard://abc@1.2.3.4:51820#WG')).toThrow(
      /Unsupported proxy protocol/i,
    );
  });
});

describe('review fixes · filters and URIs', () => {
  it('AND groups match when one keyword contains or overlaps another', () => {
    const nodes = ['HK01', 'HK 02', 'JP01', 'ABCD'].map((name) => ({ name, type: 'ss' }));
    const pick = (keywordGroups: string[][]) =>
      matchNodesByFilter(nodes, { subscriptionIds: [], keywordGroups, excludeKeywords: [] }).map((n) => n.name);
    expect(pick([['HK'], ['HK01']])).toEqual(['HK01']);
    expect(pick([['hk01'], ['HK']])).toEqual(['HK01']);
    expect(pick([['ABC'], ['BCD']])).toEqual(['ABCD']);
    expect(pick([['HK'], ['0'], ['1']])).toEqual(['HK01']);
  });

  it('keeps the plain permutation form (and round-trips) when nothing overlaps', () => {
    const plain = compileNodeFilter({
      subscriptionIds: [],
      keywordGroups: [['港', '香港'], ['专线']],
      excludeKeywords: [],
    });
    expect(plain.include).toBe('(?i)(?:(?:港|香港).*(?:专线)|(?:专线).*(?:港|香港))');
    expect(tryDecompileFilterRegex(plain.include).keywordGroups).toEqual([['港', '香港'], ['专线']]);

    const bounded = compileNodeFilter({
      subscriptionIds: [],
      keywordGroups: [['港', 'HK'], ['专线']],
      excludeKeywords: [],
    });
    expect(isRe2Compatible(bounded.include)).toBe(true);
    expect(tryDecompileFilterRegex(bounded.include).keywordGroups).toEqual([['港', 'HK'], ['专线']]);

    const overlapping = compileNodeFilter({ subscriptionIds: [], keywordGroups: [['HK'], ['HK01']], excludeKeywords: [] });
    expect(isRe2Compatible(overlapping.include)).toBe(true);
    expect(tryDecompileFilterRegex(overlapping.include).keywordGroups).toEqual([['HK'], ['HK01']]);
  });

  it('keeps an explicit port 80 in URI nodes', () => {
    for (const uri of [
      'trojan://pw@trojan.example.com:80?security=none#T',
      'vless://11111111-2222-3333-4444-555555555555@vless.example.com:80?type=ws#V',
      'hysteria2://pw@hy.example.com:80#H',
      'ss://aes-128-gcm:pw@ss.example.com:80#S',
    ]) {
      expect(uriToMihomoProxy(uri).port).toBe(80);
    }
    expect(uriToMihomoProxy('trojan://pw@[2001:db8::1]:80#T6').port).toBe(80);
    expect(uriToMihomoProxy('trojan://pw@trojan.example.com:443#T').port).toBe(443);
  });
});

describe('review round 3 · case-sensitive filters', () => {
  it('keeps a case-sensitive literal as regex, decompiles (?i) or caseless ones to keywords', () => {
    expect(tryDecompileFilterRegex('HK', 'Test')).toMatchObject({ keywordGroups: [], includeRegex: 'HK', excludeRegex: 'Test' });
    expect(tryDecompileFilterRegex('(?i)(?:HK)').keywordGroups).toEqual([['HK']]);
    expect(tryDecompileFilterRegex('香港|01', '过期').keywordGroups).toEqual([['香港', '01']]);
    expect(tryDecompileFilterRegex('香港|01', '过期').excludeKeywords).toEqual(['过期']);
  });
});

describe('review round 4', () => {
  it('Shadowrocket filter regex keeps each part’s case rule', () => {
    // both case-insensitive (the app's own keywords): unchanged golden form
    expect(compileShadowrocketFilterRegex('(?i)(?:HK)', '(?i)(?:过期)')).toBe('(?i)^(?!.*(?:过期)).*(?:HK)');
    expect(compileShadowrocketFilterRegex('(?i)(?:HK)')).toBe('(?i)(?:HK)');
    // case-sensitive include stays case-sensitive
    expect(compileShadowrocketFilterRegex('HK')).toBe('(?:HK)');
    expect(compileShadowrocketFilterRegex('HK', 'Test')).toBe('^(?!.*(?:Test)).*(?:HK)');
    // mixed: only the (?i) part is case-insensitive
    expect(compileShadowrocketFilterRegex('HK', '(?i)(?:test)')).toBe('^(?!.*(?i:(?:test))).*(?:HK)');
    // match-all include with keyword excludes keeps the global form
    expect(compileShadowrocketFilterRegex('.*', '(?i)(?:过期)')).toBe('(?i)^(?!.*(?:过期)).*(?:.*)');
  });

  it('keeps leading and trailing spaces in passwords', () => {
    const uri = mihomoProxyToUri({ name: 'T', type: 'trojan', server: 't.example.com', port: 443, password: ' secret ' });
    expect(uriToMihomoProxy(uri).password).toBe(' secret ');
  });

  it('keeps JS matchNodesByFilter, Shadowrocket ICU regex, and decompile round-trip identical for mixed case', () => {
    const nodes: CachedNode[] = [
      { name: 'HK-01', type: 'ss' },
      { name: 'hk-01', type: 'ss' },
      { name: 'HK-Test', type: 'ss' },
      { name: 'HK-test', type: 'ss' },
      { name: 'hk-Test', type: 'ss' },
      { name: 'hk-test', type: 'ss' },
    ];

    const cases: { filter: NodeFilter; expected: string[] }[] = [
      {
        filter: { subscriptionIds: [], keywordGroups: [], excludeKeywords: [], includeRegex: 'HK' },
        expected: ['HK-01', 'HK-Test', 'HK-test'],
      },
      {
        filter: { subscriptionIds: [], keywordGroups: [], excludeKeywords: ['test'], includeRegex: 'HK' },
        expected: ['HK-01'],
      },
      {
        filter: { subscriptionIds: [], keywordGroups: [['HK']], excludeKeywords: [], excludeRegex: 'Test' },
        expected: ['HK-01', 'hk-01', 'HK-test', 'hk-test'],
      },
      {
        filter: { subscriptionIds: [], keywordGroups: [], excludeKeywords: [], includeRegex: 'HK', excludeRegex: 'Test' },
        expected: ['HK-01', 'HK-test'],
      },
    ];

    for (const { filter, expected } of cases) {
      expect(matchNodesByFilter(nodes, filter).map((n) => n.name)).toEqual(expected);
      const compiled = compileNodeFilter(filter);
      const srPattern = compileShadowrocketFilterRegex(compiled.include, compiled.exclude);
      const srRe = compileShadowrocketRegex(srPattern);
      expect(nodes.filter((n) => srRe.test(n.name)).map((n) => n.name)).toEqual(expected);
    }

    // Round-trip decompile of mixed scoped (?i:...) lookahead patterns
    const sr1 = compileShadowrocketFilterRegex('HK', '(?i)(?:test)');
    expect(tryDecompileFilterRegex(sr1)).toEqual({
      keywordGroups: [],
      excludeKeywords: ['test'],
      includeRegex: '(?:HK)',
    });
    const sr2 = compileShadowrocketFilterRegex('(?i)(?:HK|港)', 'Test');
    expect(tryDecompileFilterRegex(sr2)).toEqual({
      keywordGroups: [['HK', '港']],
      excludeKeywords: [],
      excludeRegex: '(?:Test)',
    });
    expect(compileShadowrocketFilterRegex('(?i)(?:HK|港)', '(?:Test)')).toBe(sr2);
  });

  it('handles negated and mid-pattern inline flags in compileShadowrocketRegex without false global promotion', () => {
    expect(compileShadowrocketRegex('(?-i)HK').test('HK')).toBe(true);
    expect(compileShadowrocketRegex('(?-i)HK').test('hk')).toBe(false);
    expect(compileShadowrocketRegex('(?i)(?-i)HK').test('hk')).toBe(false);
    expect(compileShadowrocketRegex('(?i)a(?-i)B').test('AB')).toBe(true);
    expect(compileShadowrocketRegex('(?i)a(?-i)B').test('Ab')).toBe(false);
    expect(compileShadowrocketRegex('(?:(?i)hk)|JP').test('hk')).toBe(true);
    expect(compileShadowrocketRegex('(?:(?i)hk)|JP').test('JP')).toBe(true);
    expect(compileShadowrocketRegex('(?:(?i)hk)|JP').test('jp')).toBe(false);
    // Alternation precedence: (?i)(?:a(?-i)b|c) means (a (?-i:b)) | (?-i:c)
    const altRe = compileShadowrocketRegex('(?i)(?:a(?-i)b|c)');
    expect(altRe.test('Ab')).toBe(true);
    expect(altRe.test('aB')).toBe(false);
    expect(altRe.test('c')).toBe(true);
    expect(altRe.test('C')).toBe(false);
    // Unclosed scoped group must still throw
    expect(() => compileShadowrocketRegex('(?i:unclosed')).toThrow();
  });

  it('preserves whitespace and special chars in credentials across URI, Mihomo, Shadowrocket, and node-parser', () => {
    const proxies: Record<string, unknown>[] = [
      { name: 'SS', type: 'ss', server: 'ss.example.com', port: 80, cipher: '2022-blake3-aes-128-gcm', password: ' k1:k2 ' },
      { name: 'TR', type: 'trojan', server: 'tr.example.com', port: 80, password: ' p@ss:100%?a#b ' },
      { name: 'HY', type: 'hysteria2', server: 'hy.example.com', port: 443, password: ' user:pass ', obfs: 'salamander', 'obfs-password': ' obfs pw ' },
      { name: 'TU', type: 'tuic', server: 'tu.example.com', port: 443, uuid: ' uuid-1 ', password: ' tu:pw ' },
      { name: 'VL', type: 'vless', server: 'vl.example.com', port: 443, uuid: ' 1111-2222 ', tls: true, 'reality-opts': { 'public-key': ' pubkey ', 'short-id': ' abcd ' } },
      { name: 'VM', type: 'vmess', server: 'vm.example.com', port: 80, uuid: ' vmess-id ', alterId: 0, cipher: 'auto' },
    ];
    for (const p of proxies) {
      const uri = mihomoProxyToUri(p);
      const back = uriToMihomoProxy(uri);
      if (p.password !== undefined) expect(back.password).toBe(p.password);
      if (p['obfs-password'] !== undefined) expect(back['obfs-password']).toBe(p['obfs-password']);
      if (p.uuid !== undefined) expect(back.uuid).toBe(p.uuid);
      if (p['reality-opts']) expect(back['reality-opts']).toEqual(p['reality-opts']);
      expect(back.port).toBe(p.port);
    }

    // Raw unencoded colons, @, # in node name, and explicit port 80
    const rawTrojan = uriToMihomoProxy('trojan://user:pass@tr.example.com:80?sni=tr.example.com#HK #1');
    expect(rawTrojan.password).toBe('user:pass');
    expect(rawTrojan.port).toBe(80);
    expect(rawTrojan.name).toBe('HK #1');

    const colonEnd = uriToMihomoProxy('trojan://user:@tr.example.com:443#T');
    expect(colonEnd.password).toBe('user:');
    const colonStart = uriToMihomoProxy('trojan://:pass@tr.example.com:443#T');
    expect(colonStart.password).toBe(':pass');
    const atInPw = uriToMihomoProxy('trojan://p@ss@tr.example.com:80#T');
    expect(atInPw.password).toBe('p@ss');
    expect(atInPw.port).toBe(80);
    const hyColonEnd = uriToMihomoProxy('hysteria2://user:@hy.example.com:80#H');
    expect(hyColonEnd.password).toBe('user:');
    expect(hyColonEnd.port).toBe(80);

    // SIP002 percent-encoded colon + @ in query + # in name + port 80
    const rawSs = uriToMihomoProxy('ss://aes-256-gcm%3A%20pw%20@ss.example.com:80/?plugin=obfs;host=a@b.com#SS #2');
    expect(rawSs.cipher).toBe('aes-256-gcm');
    expect(rawSs.password).toBe(' pw ');
    expect(rawSs.port).toBe(80);
    expect(rawSs.name).toBe('SS #2');

    // Shadowrocket [Proxy] line preserves whitespace passwords both middle and end of line
    const srLine = uriToShadowrocketProxyLine(
      mihomoProxyToUri({ name: 'TR', type: 'trojan', server: 'tr.example.com', port: 443, password: ' secret ' }),
    );
    expect(srLine).toBe('TR = trojan, tr.example.com, 443, password= secret ');
    const parsedBack = shadowrocketProxyLineToManualNodeData(srLine);
    expect(parsedBack).not.toBeNull();
    expect(uriToMihomoProxy(parsedBack!.uri).password).toBe(' secret ');

    // node-parser preserves port 80, # in fragment, and @ in SS password
    const parsedNodes = parseNodesFromSubscriptionText([
      'trojan://pw@t.example.com:80#HK #1',
      'ss://aes-256-gcm:p@ss@s.example.com:80/?plugin=obfs;host=x@y#SS #2',
    ].join('\n'));
    expect(parsedNodes).toHaveLength(2);
    expect(parsedNodes[0]).toMatchObject({ name: 'HK #1', server: 't.example.com', port: 80 });
    expect(parsedNodes[1]).toMatchObject({ name: 'SS #2', server: 's.example.com', port: 80 });
  });
});

describe('Fix I.1 · 2-letter ASCII country-code word boundaries', () => {
  const mkNodes = (names: string[]): CachedNode[] => names.map((name) => ({ name, type: 'ss' }));
  const runBoth = (names: string[], filter: NodeFilter) => {
    const nodes = mkNodes(names);
    const byMatch = matchNodesByFilter(nodes, filter).map((n) => n.name);
    const compiled = compileNodeFilter(filter);
    expect(isRe2Compatible(compiled.include)).toBe(true);
    if (compiled.exclude) expect(isRe2Compatible(compiled.exclude)).toBe(true);
    const srPattern = compileShadowrocketFilterRegex(compiled.include, compiled.exclude);
    const srRe = compileShadowrocketRegex(srPattern);
    const bySr = nodes.filter((n) => srRe.test(n.name)).map((n) => n.name);
    expect(bySr).toEqual(byMatch);
    return { matched: byMatch, compiled, srPattern };
  };

  it('prevents US/DE/KR/CA from falsely matching longer country names while matching real regional nodes', () => {
    const usNames = [
      '🇺🇸 United States 01',
      'US 01',
      'US01',
      '🇺🇸US-02',
      '美国US',
      'us',
      '🇦🇺 Australia 01',
      '🇦🇺 Australia 02',
      '🇷🇺 Russia',
      'Austria',
      'USA',
      'AUS',
    ];
    const usFilter: NodeFilter = {
      subscriptionIds: [],
      keywordGroups: [['美国', '美國', 'US', 'United States', '🇺🇸']],
      excludeKeywords: [],
    };
    const { matched: usMatched, compiled: usCompiled } = runBoth(usNames, usFilter);
    expect(usMatched).toEqual([
      '🇺🇸 United States 01',
      'US 01',
      'US01',
      '🇺🇸US-02',
      '美国US',
      'us',
    ]);
    expect(usCompiled.include).toContain('(?:^|[^A-Za-z])US(?:[^A-Za-z]|$)');

    expect(
      runBoth(['🇩🇪 DE 01', 'DE01', '🇸🇪 Sweden', 'Node 01'], {
        subscriptionIds: [],
        keywordGroups: [['DE']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['🇩🇪 DE 01', 'DE01']);

    expect(
      runBoth(['🇰🇷 KR 01', 'KR02', '🇺🇦 Ukraine'], {
        subscriptionIds: [],
        keywordGroups: [['KR']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['🇰🇷 KR 01', 'KR02']);

    expect(
      runBoth(['🇨🇦 CA 01', 'CA-02', '🇿🇦 South Africa', 'Local'], {
        subscriptionIds: [],
        keywordGroups: [['CA']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['🇨🇦 CA 01', 'CA-02']);

    // Also applies to excludeKeywords: excluding US must not exclude Australia or Russia
    expect(
      runBoth(['US 01', 'US01', '🇦🇺 Australia 01', '🇷🇺 Russia'], {
        subscriptionIds: [],
        keywordGroups: [],
        excludeKeywords: ['US'],
      }).matched,
    ).toEqual(['🇦🇺 Australia 01', '🇷🇺 Russia']);
  });

  it('handles multi-group AND adjacent/overlap/shared-separator merges cleanly', () => {
    // Adjacent non-letter after/before 2-letter code: [['US'], ['01']]
    expect(
      runBoth(
        ['US01', '🇺🇸US01', 'US 01', '01US', '01 US', 'Australia 01', 'Russia 01', 'AUS01', '01USA'],
        { subscriptionIds: [], keywordGroups: [['US'], ['01']], excludeKeywords: [] },
      ).matched,
    ).toEqual(['US01', '🇺🇸US01', 'US 01', '01US', '01 US']);

    // Adjacent CJK keyword: [['HK'], ['专线']]
    expect(
      runBoth(['HK专线', '专线HK', '香港 HK 专线', 'BankHK 专线', '专线HKBank'], {
        subscriptionIds: [],
        keywordGroups: [['HK'], ['专线']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['HK专线', '专线HK', '香港 HK 专线']);

    // Overlap with boundary preservation: [['HK'], ['HK01']] must reject AHK01
    expect(
      runBoth(['HK01', '🇺🇸HK01', 'AHK01', 'AHK01HK', 'HK 01'], {
        subscriptionIds: [],
        keywordGroups: [['HK'], ['HK01']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['HK01', '🇺🇸HK01', 'AHK01HK']);

    // Duplicate 2-letter group: [['US'], ['US']]
    expect(
      runBoth(['US', 'US 01', '🇺🇸US01', 'Australia', 'Russia', 'USA'], {
        subscriptionIds: [],
        keywordGroups: [['US'], ['US']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['US', 'US 01', '🇺🇸US01']);

    // 2-letter code inside a longer English word must NOT merge: [['US'], ['Australia']]
    expect(
      runBoth(['Australia', 'US Australia', 'Australia US'], {
        subscriptionIds: [],
        keywordGroups: [['US'], ['Australia']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['US Australia', 'Australia US']);

    // Two 2-letter codes separated by 1 non-letter char: [['US'], ['LA']]
    expect(
      runBoth(['US-LA', 'US LA', '🇺🇸US/LA01', 'LA-US', 'USLA', 'Australia-LA', 'US-Latin'], {
        subscriptionIds: [],
        keywordGroups: [['US'], ['LA']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['US-LA', 'US LA', '🇺🇸US/LA01', 'LA-US']);

    // 3-group merge across separator: [['US'], ['LA'], ['-']]
    expect(
      runBoth(['US-LA', 'LA-US', 'US - LA', 'Australia-LA', 'US-Latin'], {
        subscriptionIds: [],
        keywordGroups: [['US'], ['LA'], ['-']],
        excludeKeywords: [],
      }).matched,
    ).toEqual(['US-LA', 'LA-US', 'US - LA']);
  });

  it('round-trips bounded 2-letter codes in tryDecompileFilterRegex while preserving case-sensitivity', () => {
    const f1: NodeFilter = {
      subscriptionIds: [],
      keywordGroups: [['美国', '美國', 'US', 'United States', '🇺🇸']],
      excludeKeywords: ['DE', '剩余'],
    };
    const c1 = compileNodeFilter(f1);
    expect(tryDecompileFilterRegex(c1.include, c1.exclude)).toEqual({
      keywordGroups: [['美国', '美國', 'US', 'United States', '🇺🇸']],
      excludeKeywords: ['DE', '剩余'],
    });
    const sr1 = compileShadowrocketFilterRegex(c1.include, c1.exclude);
    expect(tryDecompileFilterRegex(sr1)).toEqual({
      keywordGroups: [['美国', '美國', 'US', 'United States', '🇺🇸']],
      excludeKeywords: ['DE', '剩余'],
    });

    // Multi-group AND with 2-letter code round-trips cleanly
    const f2: NodeFilter = {
      subscriptionIds: [],
      keywordGroups: [['US'], ['01']],
      excludeKeywords: [],
    };
    const c2 = compileNodeFilter(f2);
    expect(tryDecompileFilterRegex(c2.include)).toEqual({
      keywordGroups: [['US'], ['01']],
      excludeKeywords: [],
    });

    // Case-sensitive bounded 2-letter pattern MUST stay in includeRegex (Codex Playbook #3)
    expect(tryDecompileFilterRegex('(?:^|[^A-Za-z])US(?:[^A-Za-z]|$)')).toEqual({
      keywordGroups: [],
      excludeKeywords: [],
      includeRegex: '(?:^|[^A-Za-z])US(?:[^A-Za-z]|$)',
    });

    // Non-2-letter bounded pattern (e.g. 3 letters or 2 digits) stays in includeRegex
    expect(tryDecompileFilterRegex('(?i)(?:(?:^|[^A-Za-z])USA(?:[^A-Za-z]|$))')).toEqual({
      keywordGroups: [],
      excludeKeywords: [],
      includeRegex: '(?i)(?:(?:^|[^A-Za-z])USA(?:[^A-Za-z]|$))',
    });
  });

  it('appendExactExcludesToRegex escapes commas as \\x2c and preserves case-sensitivity & inline flags', () => {
    const withComma = appendExactExcludesToRegex('(?i)(?:剩余|到期)', ['🇺🇸 US, Landing'], {
      preferCaseInsensitive: true,
    })!;
    expect(withComma).not.toContain(',');
    const reComma = compileShadowrocketRegex(withComma);
    expect(reComma.test('🇺🇸 US, Landing')).toBe(true);
    expect(reComma.test('🇺🇸 US; Landing')).toBe(false);
    expect(reComma.test('🇺🇸 US, Landing 2')).toBe(false);

    // Case-sensitive existing exclude remains case-sensitive
    const cs = appendExactExcludesToRegex('Test', ['US-Landing'])!;
    const reCs = compileShadowrocketRegex(cs);
    expect(reCs.test('Test')).toBe(true);
    expect(reCs.test('test')).toBe(false);
    expect(reCs.test('US-Landing')).toBe(true);
    expect(reCs.test('us-landing')).toBe(false);

    // exactCaseOnly keeps appended node names case-sensitive even when existing exclude is (?i)
    const exactOnly = appendExactExcludesToRegex('(?i)(?:剩余)', ['US-01'], {
      preferCaseInsensitive: true,
      exactCaseOnly: true,
    })!;
    const reExact = compileShadowrocketRegex(exactOnly);
    expect(reExact.test('剩余流量')).toBe(true);
    expect(reExact.test('US-01')).toBe(true);
    expect(reExact.test('us-01')).toBe(false);

    // Mid-pattern (?-i) inline flag inside existing exclude stays isolated
    const inlineFlag = appendExactExcludesToRegex('(?i)a(?-i)B', ['US-01'], {
      preferCaseInsensitive: true,
    })!;
    const reInline = compileShadowrocketRegex(inlineFlag);
    expect(reInline.test('AB')).toBe(true);
    expect(reInline.test('Ab')).toBe(false);
    expect(reInline.test('us-01')).toBe(true);
  });

  it('escapes commas in keywordGroups/excludeKeywords as \\x2c, round-trips cleanly, and preserves custom regex commas', () => {
    const f: NodeFilter = {
      subscriptionIds: [],
      keywordGroups: [['🇺🇸 San Jose, CA 01']],
      excludeKeywords: ['🇺🇸 San Jose, CA 02'],
    };
    const compiled = compileNodeFilter(f);
    expect(compiled.include).not.toContain(',');
    expect(compiled.exclude).not.toContain(',');
    expect(compiled.include).toContain('\\x2c');
    expect(compiled.exclude).toContain('\\x2c');
    expect(isRe2Compatible(compiled.include)).toBe(true);
    expect(isRe2Compatible(compiled.exclude!)).toBe(true);

    expect(
      matchNodesByFilter(
        mkNodes(['🇺🇸 San Jose, CA 01', '🇺🇸 San Jose; CA 01', '🇺🇸 San Jose, CA 02']),
        f,
      ).map((n) => n.name),
    ).toEqual(['🇺🇸 San Jose, CA 01']);

    // Full round-trip fidelity (including uppercase \x2C)
    expect(tryDecompileFilterRegex(compiled.include, compiled.exclude)).toEqual({
      keywordGroups: [['🇺🇸 San Jose, CA 01']],
      excludeKeywords: ['🇺🇸 San Jose, CA 02'],
    });
    expect(tryDecompileFilterRegex('(?i)(?:San Jose\\x2C CA)')).toEqual({
      keywordGroups: [['San Jose, CA']],
      excludeKeywords: [],
    });

    // Multi-group AND with 2-letter code + comma keyword
    const fMulti: NodeFilter = {
      subscriptionIds: [],
      keywordGroups: [['US'], [', CA']],
      excludeKeywords: [],
    };
    const cMulti = compileNodeFilter(fMulti);
    expect(cMulti.include).not.toContain(',');
    expect(runBoth(['US, CA', 'US, CA 01', 'Australia, CA', 'US; CA'], fMulti).matched).toEqual([
      'US, CA',
      'US, CA 01',
    ]);
    expect(tryDecompileFilterRegex(cMulti.include).keywordGroups).toEqual([['US'], [', CA']]);

    // Custom raw includeRegex / excludeRegex with literal comma stays untouched (so validator still flags REGEX_HAS_COMMA)
    const rawCustom = compileNodeFilter({
      subscriptionIds: [],
      keywordGroups: [],
      excludeKeywords: [],
      includeRegex: 'San Jose, CA',
      excludeRegex: 'a,b',
    });
    expect(rawCustom.include).toBe('San Jose, CA');
    expect(rawCustom.exclude).toBe('a,b');
  });

  it('respects preferCaseInsensitive: false on (?i) existingExclude so \\x2c is not mangled by lowerScopedFlags', () => {
    const merged = appendExactExcludesToRegex('(?i)(?:剩余)', ['US, Landing'], {
      preferCaseInsensitive: false,
    })!;
    expect(merged).toBe('(?:(?i:(?:剩余))|^US\\x2c Landing$)');
    const srPattern = compileShadowrocketFilterRegex('US', merged);
    expect(srPattern).toBe('^(?!.*(?:(?i:(?:剩余))|^US\\x2c Landing$)).*(?:US)');
    expect(srPattern).not.toContain(',');

    __setRegExpModifierSupportForTest(false);
    try {
      const re = compileShadowrocketRegex(srPattern);
      expect(re.test('US 01')).toBe(true);
      expect(re.test('us 01')).toBe(false);
      expect(re.test('US 剩余')).toBe(false);
      expect(re.test('US, Landing')).toBe(false);
      expect(re.test('US; Landing')).toBe(true);
    } finally {
      __setRegExpModifierSupportForTest(undefined);
    }
  });
});
