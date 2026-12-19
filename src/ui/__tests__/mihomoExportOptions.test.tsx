import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { compileMihomo } from '@shared/compile/mihomo';
import { decodeMetaHeader } from '@shared/meta';
import { importConfig } from '@shared/import';
import type { Project } from '@shared/model/types';
import sample from '@shared/__golden__/vps-airport.project.json';
import secrets from '@shared/__golden__/vps-airport.secrets.json';
import { MihomoRuleOptions, backupFetchFailure, prepareBackup } from '../MihomoExportOptions';

const project = sample as Project;
const airport = project.subscriptions.find(s => s.kind === 'airport')!;
const landing = project.subscriptions.find(s => s.kind === 'landing')!;
const demo = (name: string, server = 'example.invalid', port = 443) =>
  ({ name, server, port, type: 'trojan', password: 'demo-secret-value' });

describe('Mihomo local export with one-time backup nodes', () => {
  it('adds only the selected source, preserves HTTP and order, and keeps credentials out of project and preview', () => {
    const expected = airport.cache!.nodes.map(n => demo(n.rawName ?? n.name, n.server, n.port));
    const payload = prepareBackup(airport, stringify({ proxies: [...expected].reverse() }), true);
    expect(payload).toEqual(expected);
    const normal = compileMihomo(project, secrets);
    const saved = compileMihomo(project, secrets, { providerBackups: new Map([[airport.id, payload]]) });
    const doc = parse(saved.yaml);
    const providers = doc['proxy-providers'];
    expect(providers[airport.name].payload).toEqual(expected);
    expect(providers[airport.name].type).toBe('http');
    delete providers[airport.name].payload;
    expect(doc).toEqual(parse(normal.yaml));
    expect(decodeMetaHeader(saved.yaml)?.hashMatches).toBe(true);
    expect(JSON.stringify(decodeMetaHeader(saved.yaml)?.project)).not.toContain('demo-secret-value');
    const roundTrip = importConfig(saved.yaml);
    expect(roundTrip.secrets).toEqual(secrets);
    expect(JSON.stringify(roundTrip)).not.toContain('demo-secret-value');
    expect(compileMihomo(project, secrets).yaml).toEqual(normal.yaml);
    expect(normal.yaml).not.toContain('demo-secret-value');
  });

  it('keeps a chain bound to exactly one original landing, including its dialer', () => {
    const nodes = landing.cache!.nodes.map(n => demo(n.name));
    const backup = new Map([[landing.id, nodes]]);
    const doc = parse(compileMihomo(project, secrets, { providerBackups: backup }).yaml);
    const chain = project.chains[0];
    const providers = Object.values(doc['proxy-providers']) as Record<string, any>[];
    const provider = providers.find(p => p.path === './providers/' + chain.id + '.yaml')!;
    expect(provider.override['dialer-proxy']).toBeTruthy();
    expect(provider.payload).toHaveLength(1);
    expect(provider.payload[0].name).toBe(chain.landing.kind === 'sub' && chain.landing.nodeName);
    backup.set(landing.id, [demo('wrong')]);
    expect(() => compileMihomo(project, secrets, { providerBackups: backup })).toThrow(/落地/);
    expect(() => compileMihomo(project, secrets, { providerBackups: new Map([['missing', nodes]]) })).toThrow();
  });

  it('rejects incomplete or unrelated sources and preserves raw names', () => {
    const sub = { ...airport, cache: { fetchedAt: '', nodes: [
      { name: 'HK，1', rawName: 'HK,1', type: 'trojan', server: 'a.invalid', port: 443 },
    ] } };
    expect(() => prepareBackup(sub, stringify({ proxies: [demo('B')] }), true)).toThrow(/不一致/);
    expect(() => prepareBackup(sub, stringify({ proxies: [demo('HK,1')] }), true)).toThrow(/地址/);
    const correct = demo('HK,1', 'a.invalid');
    expect(prepareBackup(sub, stringify({ proxies: [correct] }), true)).toEqual([correct]);
  });

  it('explains 403 without leaking the underlying URL', () => {
    const msg = backupFetchFailure(new Error('服务器返回 HTTP 403（https://example.invalid/?token=private）'));
    expect(msg).toContain('开放');
    expect(msg).not.toMatch(/example|token|private/);
  });

  it('explains precisely which lists no longer auto-update', () => {
    const snapshots = [{ name: 'A', retained: 3, omitted: 5 }, { name: 'B', retained: 7, omitted: 28 }];
    const html = (keep: boolean) => renderToStaticMarkup(
      <MihomoRuleOptions snapshots={snapshots} keepRemote={keep} onChange={() => {}} />,
    );
    expect(html(false)).toContain('已跳过 33 条');
    expect(html(false)).toContain('重新导出');
    expect(html(true)).toContain('保留远程更新');
  });
});
