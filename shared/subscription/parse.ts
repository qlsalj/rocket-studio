import { hasProtocol } from './cache';
import { parse as parseYaml } from 'yaml';
import type { CachedNode } from '../model/types';
import { parseNodesFromSubscriptionText, sanitizeNodeName } from '../node-parser';
import { inferRegionFromNodeName } from '../shadowrocket-spec';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function decodeBase64Utf8(input: string): string {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(normalized + pad, 'base64').toString('utf8');
  }
  const binary = atob(normalized + pad);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return textDecoder.decode(bytes);
}

function encodeBase64Utf8(input: string, urlSafe = false): string {
  let b64: string;
  if (typeof Buffer !== 'undefined') {
    b64 = Buffer.from(input, 'utf8').toString('base64');
  } else {
    const bytes = textEncoder.encode(input);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    b64 = btoa(binary);
  }
  return urlSafe ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : b64;
}

function safeDecodeURIComponent(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function normalizeProtocol(proto: string): string {
  const p = proto.trim().toLowerCase();
  if (p === 'hy2') return 'hysteria2';
  return p;
}

function formatHostPort(server: string, port: number): string {
  const host = server.includes(':') && !server.startsWith('[') ? `[${server}]` : server;
  return `${host}:${port}`;
}

function parseBoolParam(val: string | null): boolean {
  if (!val) return false;
  const v = val.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function splitAlpn(val: string | null): string[] | undefined {
  if (!val) return undefined;
  const items = val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

// ---------- Subscription Content Parsing ----------

function tryParseClashYamlProxies(text: string): CachedNode[] | null {
  if (!/^\s*proxies\s*:/m.test(text)) return null;
  try {
    const doc = parseYaml(text) as unknown;
    if (!doc || typeof doc !== 'object' || !('proxies' in doc)) return null;
    const rawProxies = (doc as { proxies?: unknown }).proxies;
    if (!Array.isArray(rawProxies)) return null;

    const nodes: CachedNode[] = [];
    const seen = new Set<string>();
    for (const item of rawProxies) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Record<string, unknown>;
      const rawName = typeof p.name === 'string' ? p.name : '';
      const name = sanitizeNodeName(rawName);
      if (!name) continue;
      const key = name.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const type = normalizeProtocol(
        [p.type, p.protocol].find((v): v is string => typeof v === 'string' && Boolean(v.trim())) ?? 'unknown',
      );
      const server = typeof p.server === 'string' && p.server.trim() ? p.server.trim() : undefined;
      const portNum = p.port !== undefined ? Number(p.port) : undefined;
      const port = portNum !== undefined && Number.isFinite(portNum) ? portNum : undefined;

      nodes.push({
        name,
        ...(rawName !== name ? { rawName } : {}),
        type,
        ...(server ? { server } : {}),
        ...(port !== undefined ? { port } : {}),
        region: inferRegionFromNodeName(name),
      });
    }
    return nodes;
  } catch {
    return null;
  }
}

/**
 * Parse subscription response body into sanitized CachedNode[] metadata.
 * Supports:
 * - Clash / Mihomo YAML (`proxies:` list)
 * - Plain URI lists (`ss://`, `vmess://`, `trojan://`, `vless://`, `hysteria2://`, `tuic://`, ...)
 * - Base64-encoded URI lists or Base64-encoded Clash YAML
 */
export function parseSubscriptionContent(text: string): CachedNode[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  // 1. Direct Clash YAML
  const yamlNodes = tryParseClashYamlProxies(trimmed);
  if (yamlNodes !== null) return yamlNodes;

  // 2. Base64-encoded Clash YAML (e.g. providers returning base64 YAML)
  if (!trimmed.includes('://') && /^[A-Za-z0-9+/=\s_-]+$/.test(trimmed)) {
    try {
      const decoded = decodeBase64Utf8(trimmed);
      const decodedYamlNodes = tryParseClashYamlProxies(decoded);
      if (decodedYamlNodes !== null) return decodedYamlNodes;
    } catch {
      // fall through to URI parser
    }
  }

  // 3. URI list or Base64 URI list (reuse node-parser which sanitizes names & deduplicates)
  return parseNodesFromSubscriptionText(trimmed).map((n) => ({
    name: n.name,
    ...(n.rawName !== undefined ? { rawName: n.rawName } : {}),
    type: normalizeProtocol(n.protocol),
    ...(n.server ? { server: n.server } : {}),
    ...(n.port !== undefined ? { port: n.port } : {}),
    region: n.region,
  }));
}

// The generic importer also accepts bare names. A server error page or an
// empty response must never replace a subscription's last usable node list.
export function parseFetchedSubscription(text: string): CachedNode[] {
  const nodes = parseSubscriptionContent(text);
  if (!nodes.some(hasProtocol)) throw new Error('订阅没有返回可识别的节点协议');
  return nodes;
}

/** Credential fields are kept verbatim: leading/trailing whitespace is part of the secret. */
const VERBATIM_FIELDS = new Set([
  'password',
  'obfs-password',
  'uuid',
  'username',
  'auth',
  'auth-str',
  'secret',
  'token',
  'public-key',
  'short-id',
  'private-key',
  'pre-shared-key',
]);

// ---------- URI -> Mihomo Proxy ----------

function parseStandardProxyUrl(withoutHash: string): { url: URL; rawUserInfo: string } {
  // Split authority and raw userinfo before WHATWG URL parsing so special characters in
  // credentials (literal `:`, `@`, spaces) don't break host/port extraction or lose bytes.
  // Also switch to https:// when the explicit port is 80 because WHATWG URL drops a port
  // equal to the scheme's default.
  const rest = withoutHash.replace(/^[a-zA-Z0-9+-]+:\/\//, '');
  const tailIdx = rest.search(/[/?]/);
  const authority = tailIdx >= 0 ? rest.slice(0, tailIdx) : rest;
  const tail = tailIdx >= 0 ? rest.slice(tailIdx) : '';
  const atIdx = authority.lastIndexOf('@');
  const rawUserInfo = atIdx >= 0 ? authority.slice(0, atIdx) : '';
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const explicitPort = /^(?:\[[^\]]*\]|[^:/?#]*):(\d+)$/.exec(hostPort)?.[1];
  const scheme = explicitPort !== undefined && Number(explicitPort) === 80 ? 'https' : 'http';
  return { url: new URL(`${scheme}://${hostPort}${tail}`), rawUserInfo };
}

function parsePortStrict(portStr: string, protocol: string): number {
  const n = Number(portStr);
  if (!portStr || !Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port in ${protocol} URI`);
  }
  return n;
}

export function uriToMihomoProxy(uri: string, overrideName?: string): Record<string, unknown> {
  const trimmed = uri.trim();
  const protoMatch = trimmed.match(/^([a-zA-Z0-9+-]+):\/\//);
  if (!protoMatch) {
    throw new Error('Invalid proxy URI: missing protocol scheme');
  }

  const rawProtocol = protoMatch[1].toLowerCase();
  const protocol = normalizeProtocol(rawProtocol);

  // RFC 3986: fragment starts at the first '#', so node names like "HK #1" stay intact.
  const hashIdx = trimmed.indexOf('#');
  const hashName = hashIdx >= 0 ? safeDecodeURIComponent(trimmed.slice(hashIdx + 1)).trim() : '';
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;

  const resolveName = (fallback: string): string => {
    const candidate = sanitizeNodeName(overrideName || hashName || fallback);
    return candidate || fallback;
  };

  if (protocol === 'ss') {
    const body = withoutHash.slice(`${rawProtocol}://`.length);
    const qIdx = body.indexOf('?');
    const authorityPart = qIdx >= 0 ? body.slice(0, qIdx) : body;
    const queryStr = qIdx >= 0 ? body.slice(qIdx + 1) : '';
    let method = '';
    let password = '';
    let server = '';
    let port = 0;

    if (authorityPart.includes('@')) {
      const atIdx = authorityPart.lastIndexOf('@');
      const userInfoRaw = authorityPart.slice(0, atIdx);
      const hostPart = authorityPart.slice(atIdx + 1).replace(/\/$/, '');

      const pctDecoded = safeDecodeURIComponent(userInfoRaw);
      const decodedUser = pctDecoded.includes(':') ? pctDecoded : decodeBase64Utf8(pctDecoded);
      const colonIdx = decodedUser.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error('Invalid ss URI: missing cipher or password');
      }
      method = decodedUser.slice(0, colonIdx);
      password = decodedUser.slice(colonIdx + 1);

      const { url: u } = parseStandardProxyUrl(`ss://${hostPart}`);
      server = u.hostname.replace(/^\[|\]$/g, '');
      port = parsePortStrict(u.port, 'ss');
    } else {
      const b64Part = authorityPart.replace(/\/$/, '');
      const decoded = decodeBase64Utf8(b64Part);
      const atIdx = decoded.lastIndexOf('@');
      if (atIdx <= 0) {
        throw new Error('Invalid legacy ss URI: missing @ separator');
      }
      const userPart = decoded.slice(0, atIdx);
      const hostPart = decoded.slice(atIdx + 1);
      const colonIdx = userPart.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error('Invalid legacy ss URI: missing cipher or password');
      }
      method = userPart.slice(0, colonIdx);
      password = userPart.slice(colonIdx + 1);

      const { url: u } = parseStandardProxyUrl(`ss://${hostPart}`);
      server = u.hostname.replace(/^\[|\]$/g, '');
      port = parsePortStrict(u.port, 'ss');
    }

    const proxy: Record<string, unknown> = {
      name: resolveName(`${server}:${port}`),
      type: 'ss',
      server,
      port,
      cipher: method,
      password,
      udp: true,
    };

    if (queryStr) {
      const params = new URLSearchParams(queryStr);
      const pluginParam = params.get('plugin');
      if (pluginParam) {
        const pluginParts = pluginParam.split(';');
        const pluginName = pluginParts[0].trim();
        const opts: Record<string, string | boolean> = {};
        for (const kv of pluginParts.slice(1)) {
          const eq = kv.indexOf('=');
          if (eq > 0) {
            const k = kv.slice(0, eq).trim();
            const rawVal = kv.slice(eq + 1);
            opts[k] = VERBATIM_FIELDS.has(k) ? rawVal : rawVal.trim();
          } else if (kv.trim()) {
            opts[kv.trim()] = true;
          }
        }
        proxy.plugin = pluginName === 'obfs-local' || pluginName === 'simple-obfs' ? 'obfs' : pluginName;
        if (Object.keys(opts).length > 0) {
          proxy['plugin-opts'] = opts;
        }
      }
    }

    return proxy;
  }

  if (protocol === 'vmess') {
    const payload = withoutHash.slice('vmess://'.length);
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(decodeBase64Utf8(payload)) as Record<string, unknown>;
    } catch {
      throw new Error('Invalid vmess URI: failed to decode JSON payload');
    }
    const server = String(json.add ?? '').trim();
    const port = parsePortStrict(String(json.port ?? ''), 'vmess');
    const uuid = json.id !== undefined && json.id !== null ? String(json.id) : '';
    if (!server || !uuid) {
      throw new Error('Invalid vmess URI: missing server or uuid');
    }

    const ps = typeof json.ps === 'string' ? json.ps : '';
    const net = String(json.net ?? 'tcp').trim().toLowerCase();
    const tlsVal = String(json.tls ?? '').trim().toLowerCase();
    const tlsEnabled = tlsVal === 'tls' || tlsVal === 'true' || tlsVal === '1';
    const sni = String(json.sni ?? '').trim();
    const host = String(json.host ?? '').trim();
    const path = String(json.path ?? '').trim();
    const fp = String(json.fp ?? '').trim();
    const alpn = splitAlpn(typeof json.alpn === 'string' ? json.alpn : null);
    const aid = Number(json.aid ?? 0);

    const proxy: Record<string, unknown> = {
      name: resolveName(ps || `${server}:${port}`),
      type: 'vmess',
      server,
      port,
      uuid,
      alterId: Number.isFinite(aid) ? aid : 0,
      cipher: String(json.scy || 'auto').trim(),
      udp: true,
    };

    if (tlsEnabled) proxy.tls = true;
    if (sni) proxy.servername = sni;
    if (fp) proxy['client-fingerprint'] = fp;
    if (alpn) proxy.alpn = alpn;
    if (json['skip-cert-verify'] === true || json.allowInsecure === true || json.allowInsecure === 1) {
      proxy['skip-cert-verify'] = true;
    }

    if (net && net !== 'tcp') {
      proxy.network = net;
      if (net === 'ws') {
        const wsOpts: Record<string, unknown> = {};
        if (path) wsOpts.path = path;
        if (host) wsOpts.headers = { Host: host };
        if (Object.keys(wsOpts).length > 0) proxy['ws-opts'] = wsOpts;
      } else if (net === 'grpc') {
        if (path) proxy['grpc-opts'] = { 'grpc-service-name': path };
      } else if (net === 'h2') {
        const h2Opts: Record<string, unknown> = {};
        if (path) h2Opts.path = path;
        if (host) h2Opts.host = host.split(',').map((h) => h.trim()).filter(Boolean);
        if (Object.keys(h2Opts).length > 0) proxy['h2-opts'] = h2Opts;
      }
    }

    return proxy;
  }

  if (protocol === 'trojan') {
    const { url: u, rawUserInfo } = parseStandardProxyUrl(withoutHash);
    const server = u.hostname.replace(/^\[|\]$/g, '');
    const port = parsePortStrict(u.port, 'trojan');
    const password = safeDecodeURIComponent(rawUserInfo);
    if (!server || !password) {
      throw new Error('Invalid trojan URI: missing server or password');
    }

    const params = u.searchParams;
    const sni = params.get('sni') || params.get('peer') || '';
    const skipCert = parseBoolParam(params.get('allowInsecure')) || parseBoolParam(params.get('insecure'));
    const alpn = splitAlpn(params.get('alpn'));
    const fp = params.get('fp') || '';
    const net = (params.get('type') || 'tcp').toLowerCase();
    const host = params.get('host') || '';
    const path = params.get('path') || '';
    const serviceName = params.get('serviceName') || '';

    const proxy: Record<string, unknown> = {
      name: resolveName(`${server}:${port}`),
      type: 'trojan',
      server,
      port,
      password,
      udp: true,
    };

    if (sni) proxy.sni = sni;
    if (skipCert) proxy['skip-cert-verify'] = true;
    if (alpn) proxy.alpn = alpn;
    if (fp) proxy['client-fingerprint'] = fp;

    if (net && net !== 'tcp') {
      proxy.network = net;
      if (net === 'ws') {
        const wsOpts: Record<string, unknown> = {};
        if (path) wsOpts.path = path;
        if (host) wsOpts.headers = { Host: host };
        if (Object.keys(wsOpts).length > 0) proxy['ws-opts'] = wsOpts;
      } else if (net === 'grpc') {
        const svc = serviceName || path;
        if (svc) proxy['grpc-opts'] = { 'grpc-service-name': svc };
      }
    }

    return proxy;
  }

  if (protocol === 'vless') {
    const { url: u, rawUserInfo } = parseStandardProxyUrl(withoutHash);
    const server = u.hostname.replace(/^\[|\]$/g, '');
    const port = parsePortStrict(u.port, 'vless');
    const uuid = safeDecodeURIComponent(rawUserInfo);
    if (!server || !uuid) {
      throw new Error('Invalid vless URI: missing server or uuid');
    }

    const params = u.searchParams;
    const security = (params.get('security') || '').toLowerCase();
    const sni = params.get('sni') || params.get('peer') || '';
    const flow = params.get('flow') || '';
    const fp = params.get('fp') || '';
    const pbk = params.get('pbk') || '';
    const sid = params.get('sid') || '';
    const alpn = splitAlpn(params.get('alpn'));
    const skipCert = parseBoolParam(params.get('allowInsecure')) || parseBoolParam(params.get('insecure'));
    const net = (params.get('type') || 'tcp').toLowerCase();
    const host = params.get('host') || '';
    const path = params.get('path') || '';
    const serviceName = params.get('serviceName') || '';

    const proxy: Record<string, unknown> = {
      name: resolveName(`${server}:${port}`),
      type: 'vless',
      server,
      port,
      uuid,
      udp: true,
    };

    if (security === 'tls' || security === 'reality') {
      proxy.tls = true;
    }
    if (flow) proxy.flow = flow;
    if (sni) proxy.servername = sni;
    if (fp) proxy['client-fingerprint'] = fp;
    if (alpn) proxy.alpn = alpn;
    if (skipCert) proxy['skip-cert-verify'] = true;

    if (security === 'reality') {
      const realityOpts: Record<string, unknown> = {};
      if (pbk) realityOpts['public-key'] = pbk;
      if (sid) realityOpts['short-id'] = sid;
      proxy['reality-opts'] = realityOpts;
    }

    if (net && net !== 'tcp') {
      proxy.network = net;
      if (net === 'ws') {
        const wsOpts: Record<string, unknown> = {};
        if (path) wsOpts.path = path;
        if (host) wsOpts.headers = { Host: host };
        if (Object.keys(wsOpts).length > 0) proxy['ws-opts'] = wsOpts;
      } else if (net === 'grpc') {
        const svc = serviceName || path;
        if (svc) proxy['grpc-opts'] = { 'grpc-service-name': svc };
      }
    }

    return proxy;
  }

  if (protocol === 'hysteria2') {
    const { url: u, rawUserInfo } = parseStandardProxyUrl(withoutHash);
    const server = u.hostname.replace(/^\[|\]$/g, '');
    const port = parsePortStrict(u.port, 'hysteria2');
    const password = safeDecodeURIComponent(rawUserInfo);
    if (!server || !password) {
      throw new Error('Invalid hysteria2 URI: missing server or password');
    }

    const params = u.searchParams;
    const sni = params.get('sni') || '';
    const insecure = parseBoolParam(params.get('insecure')) || parseBoolParam(params.get('allowInsecure'));
    const obfs = params.get('obfs') || '';
    const obfsPassword = params.get('obfs-password') || '';
    const alpn = splitAlpn(params.get('alpn'));
    const up = params.get('upmbps') || params.get('up') || '';
    const down = params.get('downmbps') || params.get('down') || '';
    const ports = params.get('mport') || params.get('ports') || '';

    const proxy: Record<string, unknown> = {
      name: resolveName(`${server}:${port}`),
      type: 'hysteria2',
      server,
      port,
      password,
    };

    if (sni) proxy.sni = sni;
    if (insecure) proxy['skip-cert-verify'] = true;
    if (obfs) proxy.obfs = obfs;
    if (obfsPassword) proxy['obfs-password'] = obfsPassword;
    if (alpn) proxy.alpn = alpn;
    if (up) proxy.up = up;
    if (down) proxy.down = down;
    if (ports) proxy.ports = ports;

    return proxy;
  }

  if (protocol === 'tuic') {
    const { url: u, rawUserInfo } = parseStandardProxyUrl(withoutHash);
    const server = u.hostname.replace(/^\[|\]$/g, '');
    const port = parsePortStrict(u.port, 'tuic');
    const colonIdx = rawUserInfo.indexOf(':');
    const uuid = safeDecodeURIComponent(colonIdx >= 0 ? rawUserInfo.slice(0, colonIdx) : rawUserInfo);
    const password = colonIdx >= 0 ? safeDecodeURIComponent(rawUserInfo.slice(colonIdx + 1)) : '';
    if (!server || !uuid) {
      throw new Error('Invalid tuic URI: missing server or uuid');
    }

    const params = u.searchParams;
    const sni = params.get('sni') || '';
    const cc = params.get('congestion_control') || params.get('congestion-controller') || '';
    const udpMode = params.get('udp_relay_mode') || params.get('udp-relay-mode') || '';
    const alpn = splitAlpn(params.get('alpn'));
    const insecure =
      parseBoolParam(params.get('allow_insecure')) ||
      parseBoolParam(params.get('insecure')) ||
      parseBoolParam(params.get('allowInsecure'));
    const disableSni = parseBoolParam(params.get('disable_sni')) || parseBoolParam(params.get('disable-sni'));

    const proxy: Record<string, unknown> = {
      name: resolveName(`${server}:${port}`),
      type: 'tuic',
      server,
      port,
      uuid,
      password,
    };

    if (sni) proxy.sni = sni;
    if (cc) proxy['congestion-controller'] = cc;
    if (udpMode) proxy['udp-relay-mode'] = udpMode;
    if (alpn) proxy.alpn = alpn;
    if (insecure) proxy['skip-cert-verify'] = true;
    if (disableSni) proxy['disable-sni'] = true;

    return proxy;
  }

  throw new Error(`Unsupported proxy protocol: ${rawProtocol}`);
}

// ---------- Mihomo Proxy -> URI ----------

function strField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  const text = typeof v === 'string' ? v : v !== undefined && v !== null ? String(v) : '';
  return VERBATIM_FIELDS.has(key) ? text : text.trim();
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

export function mihomoProxyToUri(proxy: Record<string, unknown>): string {
  const rawType = strField(proxy, 'type');
  const protocol = normalizeProtocol(rawType);
  const name = strField(proxy, 'name');
  const server = strField(proxy, 'server');
  const port = Number(proxy.port);

  if (!protocol) {
    throw new Error('Mihomo proxy is missing type');
  }
  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid server or port in ${protocol} proxy`);
  }

  const hash = name ? `#${encodeURIComponent(name)}` : '';

  if (protocol === 'ss') {
    const cipher = strField(proxy, 'cipher');
    const password = strField(proxy, 'password');
    if (!cipher || !password) {
      throw new Error('Invalid ss proxy: missing cipher or password');
    }
    const userInfo = encodeBase64Utf8(`${cipher}:${password}`, true);
    const params = new URLSearchParams();
    const plugin = strField(proxy, 'plugin');
    if (plugin) {
      const opts = asRecord(proxy['plugin-opts']);
      const parts = [plugin];
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          parts.push(v === true ? k : `${k}=${v}`);
        }
      }
      params.set('plugin', parts.join(';'));
    }
    const qs = params.toString();
    return `ss://${userInfo}@${formatHostPort(server, port)}${qs ? `/?${qs}` : ''}${hash}`;
  }

  if (protocol === 'vmess') {
    const uuid = strField(proxy, 'uuid');
    if (!uuid) throw new Error('Invalid vmess proxy: missing uuid');
    const network = strField(proxy, 'network') || 'tcp';
    const wsOpts = asRecord(proxy['ws-opts']);
    const wsHeaders = asRecord(wsOpts?.headers);
    const grpcOpts = asRecord(proxy['grpc-opts']);
    const h2Opts = asRecord(proxy['h2-opts']);

    let host = '';
    let path = '';
    if (network === 'ws') {
      path = wsOpts ? strField(wsOpts, 'path') : '';
      host = wsHeaders ? strField(wsHeaders, 'Host') || strField(wsHeaders, 'host') : '';
    } else if (network === 'grpc') {
      path = grpcOpts ? strField(grpcOpts, 'grpc-service-name') : '';
    } else if (network === 'h2') {
      path = h2Opts ? strField(h2Opts, 'path') : '';
      const h2Host = h2Opts?.host;
      host = Array.isArray(h2Host) ? h2Host.join(',') : h2Opts ? strField(h2Opts, 'host') : '';
    }

    const payload: Record<string, unknown> = {
      v: '2',
      ps: name || `${server}:${port}`,
      add: server,
      port: String(port),
      id: uuid,
      aid: String(proxy.alterId ?? 0),
      scy: strField(proxy, 'cipher') || 'auto',
      net: network,
      type: 'none',
      host,
      path,
      tls: proxy.tls ? 'tls' : '',
      sni: strField(proxy, 'servername') || strField(proxy, 'sni'),
    };
    const fp = strField(proxy, 'client-fingerprint');
    if (fp) payload.fp = fp;
    if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) {
      payload.alpn = proxy.alpn.join(',');
    }
    if (proxy['skip-cert-verify'] === true) {
      payload.allowInsecure = 1;
    }

    return `vmess://${encodeBase64Utf8(JSON.stringify(payload), false)}`;
  }

  if (protocol === 'trojan') {
    const password = strField(proxy, 'password');
    if (!password) throw new Error('Invalid trojan proxy: missing password');
    const params = new URLSearchParams();
    const sni = strField(proxy, 'sni') || strField(proxy, 'servername');
    if (sni) params.set('sni', sni);
    if (proxy['skip-cert-verify'] === true) params.set('allowInsecure', '1');
    const fp = strField(proxy, 'client-fingerprint');
    if (fp) params.set('fp', fp);
    if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) params.set('alpn', proxy.alpn.join(','));
    const net = strField(proxy, 'network');
    if (net && net !== 'tcp') {
      params.set('type', net);
      if (net === 'ws') {
        const wsOpts = asRecord(proxy['ws-opts']);
        const wsHeaders = asRecord(wsOpts?.headers);
        if (wsOpts && strField(wsOpts, 'path')) params.set('path', strField(wsOpts, 'path'));
        const host = wsHeaders ? strField(wsHeaders, 'Host') || strField(wsHeaders, 'host') : '';
        if (host) params.set('host', host);
      } else if (net === 'grpc') {
        const grpcOpts = asRecord(proxy['grpc-opts']);
        const svc = grpcOpts ? strField(grpcOpts, 'grpc-service-name') : '';
        if (svc) params.set('serviceName', svc);
      }
    }
    const qs = params.toString();
    return `trojan://${encodeURIComponent(password)}@${formatHostPort(server, port)}${qs ? `?${qs}` : ''}${hash}`;
  }

  if (protocol === 'vless') {
    const uuid = strField(proxy, 'uuid');
    if (!uuid) throw new Error('Invalid vless proxy: missing uuid');
    const params = new URLSearchParams();
    params.set('encryption', 'none');

    const realityOpts = asRecord(proxy['reality-opts']);
    if (realityOpts) {
      params.set('security', 'reality');
      const pbk = strField(realityOpts, 'public-key');
      const sid = strField(realityOpts, 'short-id');
      if (pbk) params.set('pbk', pbk);
      if (sid) params.set('sid', sid);
    } else if (proxy.tls) {
      params.set('security', 'tls');
    } else {
      params.set('security', 'none');
    }

    const sni = strField(proxy, 'servername') || strField(proxy, 'sni');
    if (sni) params.set('sni', sni);
    const flow = strField(proxy, 'flow');
    if (flow) params.set('flow', flow);
    const fp = strField(proxy, 'client-fingerprint');
    if (fp) params.set('fp', fp);
    if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) params.set('alpn', proxy.alpn.join(','));
    if (proxy['skip-cert-verify'] === true) params.set('allowInsecure', '1');

    const net = strField(proxy, 'network') || 'tcp';
    params.set('type', net);
    if (net === 'ws') {
      const wsOpts = asRecord(proxy['ws-opts']);
      const wsHeaders = asRecord(wsOpts?.headers);
      if (wsOpts && strField(wsOpts, 'path')) params.set('path', strField(wsOpts, 'path'));
      const host = wsHeaders ? strField(wsHeaders, 'Host') || strField(wsHeaders, 'host') : '';
      if (host) params.set('host', host);
    } else if (net === 'grpc') {
      const grpcOpts = asRecord(proxy['grpc-opts']);
      const svc = grpcOpts ? strField(grpcOpts, 'grpc-service-name') : '';
      if (svc) params.set('serviceName', svc);
    }

    const qs = params.toString();
    return `vless://${encodeURIComponent(uuid)}@${formatHostPort(server, port)}?${qs}${hash}`;
  }

  if (protocol === 'hysteria2') {
    const password = strField(proxy, 'password');
    if (!password) throw new Error('Invalid hysteria2 proxy: missing password');
    const params = new URLSearchParams();
    const sni = strField(proxy, 'sni');
    if (sni) params.set('sni', sni);
    if (proxy['skip-cert-verify'] === true) params.set('insecure', '1');
    const obfs = strField(proxy, 'obfs');
    if (obfs) params.set('obfs', obfs);
    const obfsPassword = strField(proxy, 'obfs-password');
    if (obfsPassword) params.set('obfs-password', obfsPassword);
    if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) params.set('alpn', proxy.alpn.join(','));
    const up = strField(proxy, 'up');
    if (up) params.set('upmbps', up);
    const down = strField(proxy, 'down');
    if (down) params.set('downmbps', down);
    const ports = strField(proxy, 'ports');
    if (ports) params.set('mport', ports);

    const qs = params.toString();
    return `hysteria2://${encodeURIComponent(password)}@${formatHostPort(server, port)}${qs ? `?${qs}` : ''}${hash}`;
  }

  if (protocol === 'tuic') {
    const uuid = strField(proxy, 'uuid');
    const password = strField(proxy, 'password');
    if (!uuid) throw new Error('Invalid tuic proxy: missing uuid');
    const params = new URLSearchParams();
    const sni = strField(proxy, 'sni');
    if (sni) params.set('sni', sni);
    const cc = strField(proxy, 'congestion-controller');
    if (cc) params.set('congestion_control', cc);
    const udpMode = strField(proxy, 'udp-relay-mode');
    if (udpMode) params.set('udp_relay_mode', udpMode);
    if (Array.isArray(proxy.alpn) && proxy.alpn.length > 0) params.set('alpn', proxy.alpn.join(','));
    if (proxy['skip-cert-verify'] === true) params.set('allow_insecure', '1');
    if (proxy['disable-sni'] === true) params.set('disable_sni', '1');

    const qs = params.toString();
    const auth = password
      ? `${encodeURIComponent(uuid)}:${encodeURIComponent(password)}`
      : encodeURIComponent(uuid);
    return `tuic://${auth}@${formatHostPort(server, port)}${qs ? `?${qs}` : ''}${hash}`;
  }

  throw new Error(`Unsupported proxy protocol: ${rawType}`);
}

// ---------- URI -> Shadowrocket [Proxy] Line (Section 6.3) ----------

/**
 * Convert a proxy URI into a Shadowrocket `[Proxy]` section definition line:
 * `Name = protocol, server, port, key=value, ...`
 */
export function uriToShadowrocketProxyLine(uri: string, overrideName?: string): string {
  const proxy = uriToMihomoProxy(uri, overrideName);
  const name = sanitizeNodeName(strField(proxy, 'name'));
  const type = strField(proxy, 'type');
  const server = strField(proxy, 'server');
  const port = Number(proxy.port);

  const parts: string[] = [type, server, String(port)];

  // Only plain TCP and WebSocket are written below; exporting a gRPC / HTTP/2 / xhttp node, or
  // an ss plugin other than obfs, as plain TCP would connect to nothing, so refuse it instead.
  const network = strField(proxy, 'network').toLowerCase();
  if ((type === 'vmess' || type === 'vless' || type === 'trojan') && network && network !== 'tcp' && network !== 'ws') {
    throw new Error(`传输方式 ${network} 暂不支持导出到 Shadowrocket [Proxy] 行`);
  }
  const ssPlugin = strField(proxy, 'plugin');
  if (type === 'ss' && ssPlugin && ssPlugin !== 'obfs') {
    throw new Error(`ss 插件 ${ssPlugin} 暂不支持导出到 Shadowrocket [Proxy] 行`);
  }

  if (type === 'ss') {
    parts.push(`encrypt-method=${strField(proxy, 'cipher')}`);
    parts.push(`password=${strField(proxy, 'password')}`);
    const plugin = strField(proxy, 'plugin');
    const opts = asRecord(proxy['plugin-opts']);
    if (plugin === 'obfs' && opts) {
      if (strField(opts, 'mode')) parts.push(`obfs=${strField(opts, 'mode')}`);
      if (strField(opts, 'host')) parts.push(`obfs-host=${strField(opts, 'host')}`);
    }
  } else if (type === 'vmess') {
    parts.push(`username=${strField(proxy, 'uuid')}`);
    const cipher = strField(proxy, 'cipher');
    if (cipher) parts.push(`method=${cipher}`);
    if (proxy.tls) parts.push('tls=true');
    const sni = strField(proxy, 'servername');
    if (sni) parts.push(`sni=${sni}`);
    if (proxy['skip-cert-verify'] === true) parts.push('skip-cert-verify=true');
    const net = strField(proxy, 'network');
    if (net === 'ws') {
      parts.push('ws=true');
      const wsOpts = asRecord(proxy['ws-opts']);
      const wsHeaders = asRecord(wsOpts?.headers);
      if (wsOpts && strField(wsOpts, 'path')) parts.push(`ws-path=${strField(wsOpts, 'path')}`);
      const host = wsHeaders ? strField(wsHeaders, 'Host') || strField(wsHeaders, 'host') : '';
      if (host) parts.push(`ws-headers=Host:${host}`);
    }
  } else if (type === 'trojan') {
    parts.push(`password=${strField(proxy, 'password')}`);
    const sni = strField(proxy, 'sni');
    if (sni) parts.push(`sni=${sni}`);
    if (proxy['skip-cert-verify'] === true) parts.push('skip-cert-verify=true');
    const net = strField(proxy, 'network');
    if (net === 'ws') {
      parts.push('ws=true');
      const wsOpts = asRecord(proxy['ws-opts']);
      const wsHeaders = asRecord(wsOpts?.headers);
      if (wsOpts && strField(wsOpts, 'path')) parts.push(`ws-path=${strField(wsOpts, 'path')}`);
      const host = wsHeaders ? strField(wsHeaders, 'Host') || strField(wsHeaders, 'host') : '';
      if (host) parts.push(`ws-headers=Host:${host}`);
    }
  } else if (type === 'vless') {
    parts.push(`username=${strField(proxy, 'uuid')}`);
    if (proxy.tls) parts.push('tls=true');
    const sni = strField(proxy, 'servername');
    if (sni) parts.push(`sni=${sni}`);
    const flow = strField(proxy, 'flow');
    if (flow) parts.push(`flow=${flow}`);
    const fp = strField(proxy, 'client-fingerprint');
    if (fp) parts.push(`fp=${fp}`);
    const realityOpts = asRecord(proxy['reality-opts']);
    if (realityOpts) {
      const pbk = strField(realityOpts, 'public-key');
      const sid = strField(realityOpts, 'short-id');
      if (pbk) parts.push(`pbk=${pbk}`);
      if (sid) parts.push(`sid=${sid}`);
    }
    if (proxy['skip-cert-verify'] === true) parts.push('skip-cert-verify=true');
    const net = strField(proxy, 'network');
    if (net === 'ws') {
      parts.push('ws=true');
      const wsOpts = asRecord(proxy['ws-opts']);
      const wsHeaders = asRecord(wsOpts?.headers);
      if (wsOpts && strField(wsOpts, 'path')) parts.push(`ws-path=${strField(wsOpts, 'path')}`);
      const host = wsHeaders ? strField(wsHeaders, 'Host') || strField(wsHeaders, 'host') : '';
      if (host) parts.push(`ws-headers=Host:${host}`);
    }
  } else if (type === 'hysteria2') {
    parts.push(`password=${strField(proxy, 'password')}`);
    const sni = strField(proxy, 'sni');
    if (sni) parts.push(`sni=${sni}`);
    const obfs = strField(proxy, 'obfs');
    if (obfs) parts.push(`obfs=${obfs}`);
    const obfsPassword = strField(proxy, 'obfs-password');
    if (obfsPassword) parts.push(`obfs-password=${obfsPassword}`);
    if (proxy['skip-cert-verify'] === true) parts.push('skip-cert-verify=true');
  } else if (type === 'tuic') {
    parts.push(`uuid=${strField(proxy, 'uuid')}`);
    const password = strField(proxy, 'password');
    if (password) parts.push(`password=${password}`);
    const sni = strField(proxy, 'sni');
    if (sni) parts.push(`sni=${sni}`);
    const cc = strField(proxy, 'congestion-controller');
    if (cc) parts.push(`congestion-controller=${cc}`);
    if (proxy['skip-cert-verify'] === true) parts.push('skip-cert-verify=true');
  }

  // A [Proxy] line is split on commas and has no escape for them, so a value holding one
  // (a password like `abc,def`) would be cut short. Refuse rather than emit a broken node;
  // the message names the field, never its value.
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    const value = eq >= 0 ? part.slice(eq + 1) : part;
    if (/[,\r\n]/.test(value)) {
      const field = eq >= 0 ? part.slice(0, eq) : 'server';
      throw new Error(`${field} 含有逗号或换行，Shadowrocket [Proxy] 行无法表示，请改用不含逗号的值`);
    }
  }

  return `${name} = ${parts.join(', ')}`;
}
