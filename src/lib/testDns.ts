import { resolveTestDomain, TauriCommandError, type ResolveDomainResult, type ResolveTestDomainArgs } from './tauri';

export type DnsProvider = ResolveTestDomainArgs['provider'];
const PROVIDER_KEY = 'rocket-studio.testDnsProvider';
const CACHE_LIMIT = 512;

function storedProvider(): DnsProvider {
  try {
    const value = localStorage.getItem(PROVIDER_KEY);
    if (value === 'alidns' || value === 'system') return value;
  } catch { /* Storage may be unavailable in preview. */ }
  return 'cloudflare';
}

let provider = storedProvider();
// Share lookups between UI and MCP in this session. Never persist tested names.
const pending = new Map<string, Promise<ResolveDomainResult>>();
const results = new Map<string, ResolveDomainResult>();

export function getDnsProvider(): DnsProvider { return provider; }

export function clearTestDnsCache(): void {
  pending.clear();
  results.clear();
}

export function setDnsProvider(next: DnsProvider): void {
  if (next !== provider) clearTestDnsCache();
  provider = next;
  try { localStorage.setItem(PROVIDER_KEY, next); } catch { /* In-memory setting still works. */ }
}

export function resolveTestHost(host: string, retry = false): Promise<ResolveDomainResult> {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  const key = provider + ':' + name;
  const existing = pending.get(key);
  if (existing) return existing;
  if (retry) results.delete(key);
  const cached = results.get(key);
  if (cached) return Promise.resolve(cached);

  const task: Promise<ResolveDomainResult> = resolveTestDomain({ host: name, provider }).then(({ ips }) => {
    if (!ips.length) throw new TauriCommandError('DNS_EMPTY', '未查到 IP 地址。');
    const result = { ips: [...new Set(ips)] };
    // A provider change or project switch may have invalidated this request.
    if (pending.get(key) === task) {
      if (results.size >= CACHE_LIMIT) results.delete(results.keys().next().value!);
      results.set(key, result);
    }
    return result;
  }).finally(() => {
    if (pending.get(key) === task) pending.delete(key);
  });
  pending.set(key, task);
  return task;
}
