import { inferRegionFromNodeName } from './shadowrocket-spec';

export interface ParsedNodeUri {
  name: string;
  /** Set by parseNodesFromSubscriptionText when sanitizing changed the name. */
  rawName?: string;
  protocol: string;
  server?: string;
  port?: number;
  region: string;
}

function decodeBase64Safe(input: string): string {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(normalized + pad, 'base64').toString('utf8');
  }
  const binary = atob(normalized + pad);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Node names end up as members of [Proxy Group] lines. Strip control characters / line breaks
 * (which could inject new config sections) and neutralize the separators that would change the
 * meaning of a proxy-group line (`,` splits members, `=` turns a member into a key=value param).
 */
export function sanitizeNodeName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/,/g, '，')
    .replace(/=/g, '＝')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeDecodeUriComponent(str: string): string {
  try {
    return decodeURIComponent(str).trim();
  } catch {
    return str.trim();
  }
}

function parseUriHostPort(withoutHash: string): URL {
  const rest = withoutHash.replace(/^[a-zA-Z0-9+-]+:\/\//, '');
  const tailIdx = rest.search(/[/?]/);
  const authority = tailIdx >= 0 ? rest.slice(0, tailIdx) : rest;
  const tail = tailIdx >= 0 ? rest.slice(tailIdx) : '';
  const atIdx = authority.lastIndexOf('@');
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const explicitPort = /^(?:\[[^\]]*\]|[^:/?#]*):(\d+)$/.exec(hostPort)?.[1];
  const scheme = explicitPort !== undefined && Number(explicitPort) === 80 ? 'https' : 'http';
  return new URL(`${scheme}://${hostPort}${tail}`);
}

function parseSingleNodeLine(line: string): ParsedNodeUri | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) return null;

  const protoMatch = trimmed.match(/^([a-zA-Z0-9+-]+):\/\//);
  if (!protoMatch) {
    if (trimmed.length <= 120) {
      return {
        name: trimmed,
        protocol: 'node',
        region: inferRegionFromNodeName(trimmed),
      };
    }
    return null;
  }

  const protocol = protoMatch[1].toLowerCase();
  // RFC 3986: fragment starts at the first '#', preserving node names like "HK #1".
  const hashIdx = trimmed.indexOf('#');
  const hashName = hashIdx >= 0 ? safeDecodeUriComponent(trimmed.slice(hashIdx + 1)) : '';
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;

  // VMess: vmess://<base64-json>
  if (protocol === 'vmess') {
    try {
      const payload = withoutHash.slice('vmess://'.length);
      const json = JSON.parse(decodeBase64Safe(payload)) as {
        ps?: string;
        name?: string;
        add?: string;
        port?: string | number;
      };
      const name = String(json.ps || json.name || hashName || json.add || '').trim();
      const server = json.add ? String(json.add).trim() : undefined;
      const port = json.port ? Number(json.port) : undefined;
      if (!name) return null;
      return {
        name,
        protocol: 'vmess',
        server,
        port: Number.isFinite(port) ? port : undefined,
        region: inferRegionFromNodeName(name),
      };
    } catch {
      // fall through to generic URL parsing
    }
  }

  // Shadowsocks: SIP002 ss://userinfo@host:port#name OR legacy ss://base64(method:pass@host:port)#name
  if (protocol === 'ss') {
    const body = withoutHash.slice('ss://'.length);
    const qIdx = body.indexOf('?');
    const authority = qIdx >= 0 ? body.slice(0, qIdx) : body;
    let server: string | undefined;
    let port: number | undefined;

    if (authority.includes('@')) {
      try {
        const atIdx = authority.lastIndexOf('@');
        const hostPort = authority.slice(atIdx + 1).replace(/\/$/, '');
        const u = parseUriHostPort(`ss://${hostPort}`);
        server = u.hostname.replace(/^\[|\]$/g, '');
        port = u.port ? Number(u.port) : undefined;
      } catch {
        // ignore
      }
    } else {
      try {
        const decoded = decodeBase64Safe(authority.replace(/\/$/, ''));
        const atIdx = decoded.lastIndexOf('@');
        if (atIdx >= 0) {
          const hostPort = decoded.slice(atIdx + 1);
          const u = parseUriHostPort(`ss://${hostPort}`);
          server = u.hostname.replace(/^\[|\]$/g, '');
          port = u.port ? Number(u.port) : undefined;
        }
      } catch {
        // ignore
      }
    }

    const name = hashName || (server ? `${server}:${port || ''}` : 'SS Node');
    return {
      name,
      protocol: 'ss',
      server,
      port: Number.isFinite(port) ? port : undefined,
      region: inferRegionFromNodeName(name),
    };
  }

  // SSR: ssr://base64(host:port:proto:method:obfs:pass/?remarks=...)
  if (protocol === 'ssr') {
    try {
      const decoded = decodeBase64Safe(withoutHash.slice('ssr://'.length));
      const [mainPart, queryPart] = decoded.split('/?');
      const segments = mainPart.split(':');
      const server = segments[0] || undefined;
      const port = segments[1] ? Number(segments[1]) : undefined;
      let name = hashName;
      if (!name && queryPart) {
        const params = new URLSearchParams(queryPart);
        const rem = params.get('remarks');
        if (rem) name = decodeBase64Safe(rem).trim();
      }
      if (!name) name = server || 'SSR Node';
      return {
        name,
        protocol: 'ssr',
        server,
        port: Number.isFinite(port) ? port : undefined,
        region: inferRegionFromNodeName(name),
      };
    } catch {
      return null;
    }
  }

  // Standard URI-based protocols: vless, trojan, hysteria2, hy2, tuic, socks, socks5, http, https, snell, wireguard
  try {
    const u = parseUriHostPort(withoutHash);
    const server = u.hostname ? u.hostname.replace(/^\[|\]$/g, '') : undefined;
    const port = u.port ? Number(u.port) : undefined;
    const name = hashName || (server ? `${server}${port ? `:${port}` : ''}` : `${protocol} node`);
    return {
      name,
      protocol: protocol === 'hy2' ? 'hysteria2' : protocol,
      server,
      port: Number.isFinite(port) ? port : undefined,
      region: inferRegionFromNodeName(name),
    };
  } catch {
    const name = hashName || trimmed.slice(0, 40);
    return {
      name,
      protocol,
      region: inferRegionFromNodeName(name),
    };
  }
}

export function parseNodesFromSubscriptionText(text: string): ParsedNodeUri[] {
  let content = text.trim();
  if (!content) return [];

  // Decode base64 subscription payload if applicable
  if (!content.includes('://') && /^[A-Za-z0-9+/=\s_-]+$/.test(content)) {
    try {
      const decoded = decodeBase64Safe(content);
      if (decoded.includes('://')) {
        content = decoded;
      }
    } catch {
      // ignore
    }
  }

  const nodes: ParsedNodeUri[] = [];
  const seen = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const parsed = parseSingleNodeLine(rawLine);
    if (!parsed) continue;
    const rawName = parsed.name;
    parsed.name = sanitizeNodeName(rawName);
    if (!parsed.name) continue;
    if (rawName !== parsed.name) parsed.rawName = rawName;
    const key = parsed.name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    nodes.push(parsed);
  }
  return nodes;
}
