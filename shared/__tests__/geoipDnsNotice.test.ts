import { describe, expect, it } from 'vitest';
import { parseShadowrocketConf } from '../parser';
import { validateShadowrocketConfig } from '../validator';
import { compileShadowrocket } from '../compile/shadowrocket';
import { createEmptyProject } from '../model/defaults';

function notice(general: string, options = '') {
  const parsed = parseShadowrocketConf(`[General]\n${general}\n[Rule]\nGEOIP,CN,DIRECT${options}\nFINAL,PROXY\n`);
  return validateShadowrocketConfig(parsed).find(i => i.code === 'GEOIP_MISSING_NO_RESOLVE');
}

describe('DNS transport and the optional GEOIP lookup', () => {
  it.each([
    'dns-server = https://dns.example.org/dns-query',
    'dns-server = tls://dns.example.org:853',
    'dns-server = https://dns.example.org/dns-query, tls://example.org\ndns-fallback-system = false',
    'dns-server = https://dns.example.org/dns-query\n# fallback-dns-server = system',
  ])('explains the encrypted lookup without prescribing a change: %s', general => {
    const info = notice(general);
    expect(info?.severity).toBe('info');
    expect(info?.message).toContain('未收录的域名会先解析一次 DNS（已加密），用于判断是否为国内 IP');
    expect(info?.message).toContain('不加 no-resolve');
    expect(info?.message).toContain('可能改走代理');
    expect(info?.message).not.toMatch(/强烈建议|泄露/);
  });

  it.each([
    'dns-server = system',
    'dns-server = 192.0.2.1',
    'dns-server = [2001:db8::1]:53',
    'dns-server = 2001:db8::1',
    'dns-server = https://dns.example.org/dns-query, 192.0.2.1:53',
    'dns-server = tls://resolver.example.org\ndirect-dns-server = 192.0.2.1',
    'dns-server = tls://resolver.example.org\nfallback-dns-server = system',
    'dns-server = tls://resolver.example.org\ndns-direct-system = true',
    'dns-server = tls://resolver.example.org\ndns-fallback-system = true',
  ])('warns if a lookup could reach system DNS or UDP port 53: %s', general => {
    const warning = notice(general);
    expect(warning?.severity).toBe('warning');
    expect(warning?.message).toContain('可能泄露');
    expect(warning?.message).not.toContain('已加密');
  });

  it.each(['', 'dns-server = 192.0.2.1:5353', 'dns-server = tls://example.org, invalid',
    'fallback-dns-server = https://dns.example.org/dns-query'])('makes no transport claim for %s', general => {
    const info = notice(general);
    expect(info?.severity).toBe('info');
    expect(info?.message).not.toMatch(/泄露|已加密/);
  });

  it('keeps no-resolve silent and checks the actual template fallback at export', () => {
    expect(notice('dns-server = system', ',no-resolve')).toBeUndefined();
    const p = createEmptyProject();
    p.final = { kind: 'builtin', name: 'PROXY' };
    p.routes.push({ id: 'domestic', name: '国内', enabled: true, target: { kind: 'builtin', name: 'DIRECT' },
      matches: [{ kind: 'rule', type: 'GEOIP', value: 'CN' }] });
    const result = compileShadowrocket(p, {});
    expect(result.warnings.find(w => w.code === 'GEOIP_MISSING_NO_RESOLVE')).toMatchObject({
      severity: 'warning', ref: { kind: 'route', id: 'domestic' },
    });
    expect(result.conf).toContain('GEOIP,CN,DIRECT\n');
  });
});
