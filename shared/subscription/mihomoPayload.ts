import { isScalar, parseDocument, visit } from 'yaml';
import { parseNodesFromSubscriptionText, sanitizeNodeName } from '../node-parser';
import { isInfoNodeName } from '../shadowrocket-spec';
import { uriToMihomoProxy } from './parse';

type Proxy = Record<string, unknown>;
class PayloadError extends Error {}
const INVALID = '订阅中有无法识别或缺少必要设置的节点，请使用完整的 Clash YAML 订阅。';
const LOSSY = '部分节点链接的设置无法完整转换，请改用 Clash YAML 订阅。';
const UNSAFE = '订阅中的节点包含额外路由、链路或本地文件设置，请先移除这些设置。';
const controls = /[\u0000-\u001f\u007f\u2028\u2029]/;
const normalizeKey = (key: string) => key.trim().toLowerCase().replace(/[-_]/g, '');
const unsafeKeys = new Set([
  'dialer-proxy', 'dialer', 'proxy', 'proxy-via', 'underlying-proxy', 'connect-via',
  'interface-name', 'routing-mark', 'bind-address', 'ip-routing', 'override',
  'private-key-path', 'client-key', 'client-certificate', 'ca', 'certificate', 'key-file',
  'proxy-providers', 'proxy-groups', 'rule-providers', 'rules', 'listeners', 'script',
  '__proto__', 'constructor', 'prototype',
].map(normalizeKey));

function record(value: unknown): value is Proxy {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

// Keep transport objects intact. Do not let a node introduce its own chain,
// bind a different interface or reference a file on the destination device.
function checkOptions(value: unknown, depth = 0): void {
  if (depth > 24) throw new PayloadError(INVALID);
  if (Array.isArray(value)) {
    for (const item of value) checkOptions(item, depth + 1);
  } else if (record(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (unsafeKeys.has(normalizeKey(key)) || controls.test(key)) {
        throw new PayloadError(UNSAFE);
      }
      checkOptions(item, depth + 1);
    }
  } else if (typeof value === 'string') {
    if (controls.test(value)) throw new PayloadError(INVALID);
  } else if (typeof value !== 'boolean' && !Number.isFinite(value) && value !== null) {
    throw new PayloadError(INVALID);
  }
}

const required: Record<string, string[]> = {
  ss: ['cipher', 'password'], ssr: ['cipher', 'password', 'protocol', 'obfs'],
  trojan: ['password'], vmess: ['uuid'], vless: ['uuid'], hysteria2: ['password'],
  snell: ['psk'], anytls: ['password'], http: [], socks5: [], tuic: [], hysteria: [],
  wireguard: ['private-key', 'public-key'],
};

function validateProxy(proxy: Proxy): Proxy {
  checkOptions(proxy);
  const protocol = typeof proxy.type === 'string' ? proxy.type.trim().toLowerCase() : '';
  const type = protocol === 'hy2' ? 'hysteria2' : protocol;
  const port = typeof proxy.port === 'string' && /^\d+$/.test(proxy.port) ? Number(proxy.port) : proxy.port;
  const has = (key: string) => typeof proxy[key] === 'string' && !!proxy[key].trim();
  if (!Object.hasOwn(required, type) || !has('server') || /[\s/?#@\\]/.test(String(proxy.server)) ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      required[type].some(key => !has(key)) ||
      (type === 'tuic' && !has('token') && !(has('uuid') && has('password'))) ||
      (type === 'vless' && proxy['reality-opts'] !== undefined &&
        (!record(proxy['reality-opts']) || !proxy['reality-opts']['public-key']))) {
    throw new PayloadError(INVALID);
  }
  return { ...proxy, type, port };
}

function decodeBase64(source: string): string {
  const data = source.replace(/\s/g, '').replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// uriToMihomoProxy also powers the single-node editor. For a complete export,
// reject extensions it cannot represent instead of dropping them silently.
const uriOptions: Record<string, string[]> = {
  ss: ['plugin'],
  trojan: ['sni', 'peer', 'allowInsecure', 'insecure', 'alpn', 'fp', 'type', 'host', 'path', 'serviceName', 'security'],
  vless: ['sni', 'peer', 'allowInsecure', 'insecure', 'alpn', 'fp', 'type', 'host', 'path', 'serviceName',
    'security', 'flow', 'pbk', 'sid', 'encryption'],
  hysteria2: ['sni', 'insecure', 'allowInsecure', 'obfs', 'obfs-password', 'alpn', 'upmbps', 'up',
    'downmbps', 'down', 'mport', 'ports'],
  tuic: ['sni', 'congestion_control', 'congestion-controller', 'udp_relay_mode', 'udp-relay-mode',
    'alpn', 'allow_insecure', 'insecure', 'allowInsecure', 'disable_sni', 'disable-sni'],
};

const aliases = [
  ['peer', 'sni'], ['allowInsecure', 'insecure', 'allow_insecure'], ['upmbps', 'up'],
  ['downmbps', 'down'], ['mport', 'ports'], ['congestion_control', 'congestion-controller'],
  ['udp_relay_mode', 'udp-relay-mode'], ['disable_sni', 'disable-sni'],
];
const boolKeys = new Set(['allowInsecure', 'insecure', 'allow_insecure', 'disable_sni', 'disable-sni']);

function convertUri(line: string): Proxy | undefined {
  const [node] = parseNodesFromSubscriptionText(line);
  if (node && isInfoNodeName(node.name)) return;
  if (!node?.server || !/^[\w+-]+:\/\//.test(line)) throw new PayloadError(INVALID);
  const type = node.protocol;
  const core = line.split('#', 1)[0];
  if (type === 'vmess') {
    const fields = JSON.parse(decodeBase64(core.slice('vmess://'.length)));
    const allowed = ['v', 'ps', 'name', 'add', 'port', 'id', 'aid', 'scy', 'net', 'tls', 'sni', 'host',
      'type', 'path', 'fp', 'alpn', 'skip-cert-verify', 'allowInsecure'];
    if (!record(fields) || Object.keys(fields).some(k => !allowed.includes(k)) ||
        !['', 'none', 'tls', '0', '1', 'true', 'false'].includes(String(fields.tls ?? '')) ||
        (fields.alpn != null && typeof fields.alpn !== 'string') ||
        (fields['skip-cert-verify'] != null && typeof fields['skip-cert-verify'] !== 'boolean') ||
        (fields.allowInsecure != null && ![0, 1, true, false].some(v => v === fields.allowInsecure)) ||
        (fields.aid != null && !Number.isInteger(Number(fields.aid))) ||
        (fields.type && fields.type !== 'none') || !['tcp', 'ws', 'grpc', 'h2'].includes(String(fields.net || 'tcp')) ||
        (fields.host && fields.net !== 'ws' && fields.net !== 'h2') ||
        (fields.path && (!fields.net || fields.net === 'tcp'))) throw new PayloadError(LOSSY);
  } else {
    if (!Object.hasOwn(uriOptions, type)) throw new PayloadError(LOSSY);
    const address = core.split('?', 1)[0];
    if (address.includes('@') && /[/\\]/.test(address.slice(address.lastIndexOf('@') + 1).replace(/\/$/, ''))) {
      throw new PayloadError(LOSSY);
    }
    const query = new URLSearchParams(core.includes('?') ? core.slice(core.indexOf('?') + 1) : '');
    const plugin = query.get('plugin');
    if (plugin !== null) {
      const keys = plugin.split(';').slice(1).map(option => option.split('=', 1)[0].trim());
      if (!plugin || keys.length !== new Set(keys).size || keys.some(k => !['obfs', 'obfs-host'].includes(k))) {
        throw new PayloadError(LOSSY);
      }
    }
    const network = query.get('type') || 'tcp';
    const security = query.get('security');
    if ([...query.keys()].some(k => !uriOptions[type].includes(k) || query.getAll(k).length !== 1) ||
        [...query].some(([k, v]) => boolKeys.has(k) && !/^(1|0|true|false|yes|no)$/i.test(v)) ||
        aliases.some(keys => keys.filter(k => query.has(k)).length > 1) ||
        !['tcp', 'ws', 'grpc'].includes(network) ||
        (query.has('host') && network !== 'ws') || (query.has('path') && network === 'tcp') ||
        (query.has('serviceName') && (network !== 'grpc' || query.has('path'))) ||
        (type === 'trojan' && security && security !== 'tls') ||
        (type === 'vless' && security && !['none', 'tls', 'reality'].includes(security)) ||
        ((query.has('pbk') || query.has('sid')) && security !== 'reality') ||
        (query.has('encryption') && query.get('encryption') !== 'none')) throw new PayloadError(LOSSY);
  }
  const proxy = uriToMihomoProxy(line);
  if (type === 'ss' && proxy.plugin) {
    // SIP002 obfs-local and Mihomo use different names for both options.
    const opts = proxy['plugin-opts'];
    if (proxy.plugin !== 'obfs' || !record(opts) || !['tls', 'http'].includes(String(opts.obfs)) ||
        ('obfs-host' in opts && typeof opts['obfs-host'] !== 'string')) throw new PayloadError(LOSSY);
    proxy['plugin-opts'] = { mode: opts.obfs, ...(opts['obfs-host'] ? { host: opts['obfs-host'] } : {}) };
  }
  return { ...proxy, name: node.rawName ?? node.name };
}

const textKeys = new Set([
  'name', 'password', 'obfs-password', 'uuid', 'username', 'auth', 'auth-str', 'psk', 'token',
  'public-key', 'short-id', 'private-key', 'pre-shared-key',
]);

function readNodes(text: string): unknown[] {
  const source = /^[a-zA-Z0-9+/_=\s-]+$/.test(text) ? decodeBase64(text).trim() : text;
  const lines = source.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (lines.some(line => /^[\w+-]+:\/\//.test(line)) && !/^\s*proxies\s*:/m.test(source)) {
    return lines.map(convertUri).filter(item => item !== undefined);
  }
  // Avoid YAML warnings (which include excerpts of the input) on stderr.
  const doc = parseDocument(source, { logLevel: 'silent', merge: true });
  if (doc.errors.length || doc.warnings.length) throw new PayloadError(INVALID);
  // YAML coerces plain scalars like 0012 to a number. Keep their spelling
  // before materializing the object so credentials and Reality short IDs survive.
  visit(doc, {
    Pair(_, { key, value }) {
      if (isScalar(key) && textKeys.has(String(key.value)) && isScalar(value) && value.source &&
          (typeof value.value === 'number' || typeof value.value === 'boolean')) value.value = value.source;
    },
  });
  const parsed: unknown = doc.toJS({ maxAliasCount: 1024 });
  if (!record(parsed) || !Array.isArray(parsed.proxies)) throw new PayloadError(INVALID);
  return parsed.proxies;
}

/** In-memory export data only. Payloads carry credentials. Never log or cache them. */
export function parseMihomoPayload(text: string): Record<string, unknown>[] {
  try {
    const seen = new Set<string>();
    const payload: Proxy[] = [];
    for (const proxy of readNodes(text.trim())) {
      if (!record(proxy) || typeof proxy.name !== 'string' || !proxy.name.trim()) throw new PayloadError(INVALID);
      if (isInfoNodeName(proxy.name)) continue;
      const key = sanitizeNodeName(proxy.name).toUpperCase();
      if (seen.has(key)) throw new PayloadError('订阅中存在重名节点，请先为节点设置不同的名称。');
      seen.add(key);
      payload.push(validateProxy(proxy));
    }
    if (!payload.length) throw new PayloadError('订阅里没有可用节点，请检查订阅内容。');
    return payload;
  } catch (error) {
    // Parser errors may contain the full URI, YAML source, passwords or tokens.
    throw error instanceof PayloadError ? error : new PayloadError(INVALID);
  }
}
