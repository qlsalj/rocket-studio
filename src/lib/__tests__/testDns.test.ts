import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearTestDnsCache, getDnsProvider, resolveTestHost, setDnsProvider } from '../testDns';

type MockHost = { __TAURI_MOCK__?: unknown };

function mock(resolveTestDomain: unknown) {
  (globalThis as MockHost).__TAURI_MOCK__ = { resolveTestDomain };
}

afterEach(() => {
  delete (globalThis as MockHost).__TAURI_MOCK__;
  vi.unstubAllGlobals();
  setDnsProvider('cloudflare');
  clearTestDnsCache();
});

describe('test DNS', () => {
  it('shares in-flight requests and caches this session only, including IPv6', async () => {
    const lookup = vi.fn(async () => ({ ips: ['192.0.2.4', '192.0.2.4', '2001:db8::1'] }));
    mock(lookup);
    const task = resolveTestHost('  EXAMPLE.org. ');
    expect(resolveTestHost('example.org', true)).toBe(task);
    expect(await task).toEqual({ ips: ['192.0.2.4', '2001:db8::1'] });
    await resolveTestHost('example.org');
    expect(lookup).toHaveBeenCalledExactlyOnceWith({ provider: 'cloudflare', host: 'example.org' });
    await resolveTestHost('example.org', true);
    clearTestDnsCache();
    await resolveTestHost('example.org');
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('never falls back to another provider or caches failures', async () => {
    const lookup = vi.fn().mockRejectedValueOnce({ code: 'DNS_TIMEOUT', message: '超时' })
      .mockResolvedValueOnce({ ips: [] }).mockResolvedValueOnce({ ips: ['192.0.2.5'] });
    mock(lookup);
    setDnsProvider('alidns');
    await expect(resolveTestHost('example.org')).rejects.toMatchObject({ code: 'DNS_TIMEOUT' });
    await expect(resolveTestHost('example.org')).rejects.toMatchObject({ code: 'DNS_EMPTY' });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(await resolveTestHost('example.org', true)).toEqual({ ips: ['192.0.2.5'] });
    for (const [args] of lookup.mock.calls) expect(args.provider).toBe('alidns');
  });

  it('persists the setting only and ignores stale responses after a switch', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    let complete!: (value: { ips: string[] }) => void;
    const stale = new Promise(resolve => { complete = resolve; });
    const lookup = vi.fn().mockReturnValueOnce(stale).mockResolvedValue({ ips: ['192.0.2.1'] });
    mock(lookup);
    const first = resolveTestHost('example.org');
    setDnsProvider('system');
    expect(getDnsProvider()).toBe('system');
    await resolveTestHost('example.org');
    expect(lookup).toHaveBeenLastCalledWith({ provider: 'system', host: 'example.org' });
    setDnsProvider('cloudflare');
    await resolveTestHost('example.org');
    complete({ ips: ['192.0.2.2'] });
    await first;
    expect(await resolveTestHost('example.org')).toEqual({ ips: ['192.0.2.1'] });
    expect(setItem.mock.calls.map(([, value]) => value)).toEqual(['system', 'cloudflare']);
    expect(lookup).toHaveBeenCalledTimes(3);
  });
});
