import { describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { parseMihomoPayload } from '../subscription/mihomoPayload';

const example = {
  name: '香港, 01 = 主线', type: 'trojan', server: 'one.example.invalid', port: 443,
  password: '  synthetic  ', udp: true, sni: 'cdn.example.invalid', 'skip-cert-verify': false,
  network: 'ws', 'ws-opts': { path: '/edge?a=b', headers: { Host: 'cdn.example.invalid' } },
};
const uuid = '11111111-2222-3333-4444-555555555555';
const encode = (text: string) => Buffer.from(text).toString('base64');

describe('offline Mihomo proxy payload', () => {
  it('preserves whole node records in order, drops banners and never copies top-level settings', () => {
    const nodes = [
      example,
      { type: 'ss', name: '专线 B', server: 'two.invalid', port: 8388, cipher: 'aes-128-gcm',
        password: 'sample', plugin: 'obfs', 'plugin-opts': { mode: 'http', host: 'cdn.invalid' } },
      { type: 'hysteria2', name: '住宅 C', server: 'three.invalid', port: 8443, password: 'sample',
        obfs: 'salamander', 'obfs-password': 'synthetic', alpn: ['h3'], ports: '443-450' },
      { type: 'vless', name: '住宅 D', server: 'four.invalid', port: 443, uuid, tls: true,
        flow: 'xtls-rprx-vision', 'client-fingerprint': 'chrome',
        'reality-opts': { 'public-key': 'sample', 'short-id': '0012' } },
    ];
    const text = stringify({
      'external-controller': '127.0.0.1:9999', 'proxy-providers': { other: { url: 'https://ignored.invalid' } },
      dns: { enable: false }, rules: ['MATCH,DIRECT'],
      proxies: [{ name: '剩余流量：2 GB' }, ...nodes, { name: '套餐到期：2027-01-01' }],
    });
    expect(parseMihomoPayload(text)).toEqual(nodes);
    expect(parseMihomoPayload(encode(text))).toEqual(nodes);
  });

  it('preserves leading zeroes and precision in unquoted credentials and short IDs', () => {
    const payload = parseMihomoPayload([
      'proxies:',
      '  - {name: A, type: trojan, server: a.invalid, port: 443, password: 0001234567890123456789}',
      '  - {name: B, type: vless, server: b.invalid, port: 443, uuid: ' + uuid +
        ', tls: true, reality-opts: {public-key: sample, short-id: 0012}}',
    ].join('\n'));
    expect(payload[0].password).toBe('0001234567890123456789');
    expect(payload[1]['reality-opts']).toMatchObject({ 'short-id': '0012' });
  });

  it('converts raw and base64 URI lists without losing the actual name or transport options', () => {
    const lines = [
      '# example', 'trojan://example@one.invalid:443?sni=edge.invalid&type=ws&host=cdn.invalid&path=%2Fws#HK%2C01%3DA',
      'ss://' + encode('aes-256-gcm:sample') + '@two.invalid:8388#SS',
      'hy2://example@three.invalid:443?sni=cdn.invalid&obfs=salamander&obfs-password=sample#HY2',
      'vless://' + uuid + '@four.invalid:443?security=reality&flow=xtls-rprx-vision&pbk=sample&sid=00&fp=chrome#VL',
      'trojan://notice@banner.invalid:443#' + encodeURIComponent('剩余流量: 100GB'),
    ].join('\r\n');
    const nodes = parseMihomoPayload(lines);
    expect(nodes).toHaveLength(4);
    expect(nodes[0]).toMatchObject({ name: 'HK,01=A', type: 'trojan', sni: 'edge.invalid',
      'ws-opts': { path: '/ws', headers: { Host: 'cdn.invalid' } } });
    expect(nodes[1]).toMatchObject({ name: 'SS', type: 'ss', cipher: 'aes-256-gcm', password: 'sample' });
    expect(nodes[2]).toMatchObject({ name: 'HY2', type: 'hysteria2', 'obfs-password': 'sample' });
    expect(nodes[3]).toMatchObject({ name: 'VL', type: 'vless', uuid, flow: 'xtls-rprx-vision',
      'reality-opts': { 'public-key': 'sample', 'short-id': '00' } });
    expect(parseMihomoPayload(encode(lines).match(/.{1,60}/g)!.join('\n'))).toEqual(nodes);
    expect(parseMihomoPayload(Buffer.from(lines).toString('base64url'))).toEqual(nodes);
  });

  it('translates SIP002 obfs options and rejects lossy links', () => {
    const ss = 'ss://' + encode('aes-128-gcm:sample') + '@two.invalid:8388/?plugin=';
    expect(parseMihomoPayload(ss + encodeURIComponent('obfs-local;obfs=http;obfs-host=edge.invalid'))[0])
      .toMatchObject({ plugin: 'obfs', 'plugin-opts': { mode: 'http', host: 'edge.invalid' } });
    for (const link of [
      ss + encodeURIComponent('obfs-local;obfs=tls;obfs=http'),
      ss + encodeURIComponent('obfs-local;obfs=http;unhandled=true'),
      'hy2://example@one.invalid:443?up=100&upmbps=50',
      'hy2://example@one.invalid:443?insecure=yes&allowInsecure=0',
      'trojan://example@one.invalid:443?insecure=maybe',
      'trojan://example@one.invalid:443/transport-path',
      'vmess://' + encode(JSON.stringify({ add: 'example.invalid', port: 443, id: uuid, tls: 'reality' })),
    ]) expect(() => parseMihomoPayload(link)).toThrow('Clash YAML');
  });

  it('supports shared YAML transport options and rejects hidden chain settings', () => {
    const doc = (field: string) => [
      'transport: &transport', '  network: ws', '  ws-opts: {path: /ws}', '  ' + field,
      'proxies:', '  - <<: *transport', '    name: HK', '    type: trojan', '    server: hk.invalid',
      '    port: "443"', '    password: sample',
    ].join('\n');
    expect(parseMihomoPayload(doc('udp: true'))[0]).toMatchObject({ port: 443, 'ws-opts': { path: '/ws' } });
    expect(() => parseMihomoPayload(doc('dialerProxy: Other'))).toThrow('额外路由');
    expect(() => parseMihomoPayload(doc('extra: {dialer-proxy: Other}'))).toThrow('额外路由');
  });

  it('fails the entire selection when even one non-banner is invalid or collides after name normalization', () => {
    const yaml = (item: unknown) => stringify({ proxies: [example, item] });
    for (const input of ['', 'proxies: []', 'proxies: [{name: 剩余流量}]', '<html>Denied</html>',
      yaml(null), yaml({ name: 'B' }), yaml({ ...example, type: 'unknown', name: 'B' }),
      yaml({ ...example, name: 'B', port: 70000 }), yaml({ ...example, name: 'B', password: '' }),
      yaml({ ...example, name: '香港， 01 ＝ 主线' }), 'trojan://x@q.invalid:443#A\ntrojan://x@w.invalid:443#a',
      'trojan://x@q.invalid:443#A\nmalformed', 'ss://broken']) {
      expect(() => parseMihomoPayload(input)).toThrow();
    }
  });

  it.each(['dialer-proxy', 'DIALER_PROXY', 'interface-name', 'routing-mark', 'client-key', 'ca'])(
    'rejects provider-controlled options such as %s', key => {
      const input = stringify({ proxies: [{ ...example, [key]: 'private-value' }] });
      expect(() => parseMihomoPayload(input)).toThrow('额外路由');
    });
  it('does not silently discard unsupported URI options or accept URI-supplied chain settings', () => {
    for (const extra of ['dialer-proxy=B', 'security=tls&type=xhttp', 'unknown=abc', 'sni=x&sni=y']) {
      expect(() => parseMihomoPayload('trojan://sample@host.invalid:443?' + extra + '#A')).toThrow('Clash YAML');
    }
  });

  it('never includes the rejected input in errors, parser warnings or console output', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const input of ['proxies: [{ name: CANARY_INVALID, type: trojan', 'trojan://CANARY_INVALID@bad host:443#T',
        'proxies: [!bad CANARY_INVALID]', 'proxies: [&x { name: CANARY_INVALID, ws-opts: *x }]']) {
        expect(() => parseMihomoPayload(input)).toThrow(/^(?!.*CANARY_INVALID).*$/);
      }
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
