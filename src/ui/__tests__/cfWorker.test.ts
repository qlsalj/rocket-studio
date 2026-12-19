// The Worker that serves the Cloudflare subscription link (src-tauri/src/commands/cf_worker.js):
// only the right client gets the config, everything else is the same 404.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface WorkerModule {
  fetch(request: Request, env: { SUBS: { get(key: string): Promise<string | null> } }): Promise<Response>;
}

const source = readFileSync(resolve(__dirname, '../../../src-tauri/src/commands/cf_worker.js'), 'utf8');
const worker = new Function(source.replace('export default', 'return')) as () => WorkerModule;
const mod = worker();

const TOKEN = 'A'.repeat(20) + '-b_c' + 'z'.repeat(19);
const keyOf = (token: string, format: string) => `${createHash('sha256').update(token).digest('hex')}:${format}`;
const kv = new Map([
  [keyOf(TOKEN, 'shadowrocket'), '[General]\nbypass-system = true\n'],
  [keyOf(TOKEN, 'mihomo'), 'mode: rule\n'],
]);
const env = { SUBS: { get: async (k: string) => kv.get(k) ?? null } };

const get = (path: string, ua: string, method = 'GET') =>
  mod.fetch(new Request(`https://rocket-studio-subs.alice.workers.dev${path}`, { method, headers: { 'user-agent': ua } }), env);

describe('Cloudflare subscription worker', () => {
  it('serves each format to its own client only', async () => {
    const sr = await get(`/${TOKEN}/shadowrocket.conf`, 'Shadowrocket/2070 CFNetwork/1490 Darwin/23.2.0');
    expect(sr.status).toBe(200);
    expect(await sr.text()).toContain('[General]');
    expect(sr.headers.get('cache-control')).toBe('no-store');

    for (const ua of ['mihomo/1.18.10', 'clash-verge/v2.0.0', 'ClashMetaForAndroid/2.11', 'Stash/2.6']) {
      const res = await get(`/${TOKEN}/mihomo.yaml`, ua);
      expect(res.status, ua).toBe(200);
      expect(await res.text()).toBe('mode: rule\n');
    }
  });

  it('answers 404 to browsers, the wrong client, bad tokens, other paths and methods', async () => {
    const cases: Array<[string, string, string?]> = [
      [`/${TOKEN}/shadowrocket.conf`, 'Mozilla/5.0 (Macintosh) Safari/605.1'],
      [`/${TOKEN}/shadowrocket.conf`, 'curl/8.4.0'],
      [`/${TOKEN}/mihomo.yaml`, 'Shadowrocket/2070'],
      [`/${TOKEN}/shadowrocket.conf`, 'mihomo/1.18'],
      [`/${TOKEN.slice(0, -1)}x/shadowrocket.conf`, 'Shadowrocket/2070'],
      [`/short/shadowrocket.conf`, 'Shadowrocket/2070'],
      [`/${TOKEN}/config.json`, 'Shadowrocket/2070'],
      [`/`, 'Shadowrocket/2070'],
      [`/${TOKEN}/shadowrocket.conf`, 'Shadowrocket/2070', 'POST'],
    ];
    for (const [path, ua, method] of cases) {
      const res = await get(path, ua, method);
      expect(res.status, `${method ?? 'GET'} ${path} ${ua}`).toBe(404);
      expect(await res.text()).toBe('Not Found');
    }
  });

  it('looks up sha256(token), never the token itself', async () => {
    const seen: string[] = [];
    await mod.fetch(
      new Request(`https://x.workers.dev/${TOKEN}/shadowrocket.conf`, { headers: { 'user-agent': 'Shadowrocket' } }),
      { SUBS: { get: async (k: string) => (seen.push(k), null) } },
    );
    expect(seen).toEqual([keyOf(TOKEN, 'shadowrocket')]);
    expect(seen[0]).not.toContain(TOKEN);
  });
});
