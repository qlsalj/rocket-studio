import { deflateSync, Inflate } from 'fflate';
import { safeNote } from './model/note';
import { withoutInheritedUpdateUrl } from './model/shadowrocketGeneral';
import type { Project } from './model/types';

export const META_HEADER_PREFIX = '# rocket-studio-meta: v1 ';
export const META_MAX_BYTES = 200 * 1024;
/** Hard cap on inflated meta JSON payload to prevent zip-bomb OOM on untrusted imports. */
export const META_MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;

export interface MetaPayload {
  v: 1;
  bodyHash: string;
  project: Project;
  /** Shadowrocket policy name to subscription id. Never includes credentials. */
  policySources?: Record<string, string>;
}

export interface EncodeMetaResult {
  line?: string;
  warning?: string;
}

export interface DecodedMetaHeader extends MetaPayload {
  bodyText: string;
  hashMatches: boolean;
}

// ---------- Synchronous pure-JS SHA-256 (Node & browser, zero node:crypto dependency) ----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? textEncoder.encode(input) : input;
  const bitLen = data.length * 8;

  // Pad to 64-byte (512-bit) blocks: append 0x80, zeros, then 64-bit big-endian bit length
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

// ---------- Isomorphic Base64URL ----------

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
  B64URL_LOOKUP[B64URL_ALPHABET.charCodeAt(i)] = i;
}
// Also accept standard base64 '+' and '/' when decoding
B64URL_LOOKUP['+'.charCodeAt(0)] = 62;
B64URL_LOOKUP['/'.charCodeAt(0)] = 63;

function bytesToBase64Url(bytes: Uint8Array): string {
  const len = bytes.length;
  const parts: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      B64URL_ALPHABET[(triplet >>> 18) & 0x3f],
      B64URL_ALPHABET[(triplet >>> 12) & 0x3f],
    );
    if (i + 1 < len) parts.push(B64URL_ALPHABET[(triplet >>> 6) & 0x3f]);
    if (i + 2 < len) parts.push(B64URL_ALPHABET[triplet & 0x3f]);
  }
  return parts.join('');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  const clean = input.replace(/=+$/, '');
  const len = clean.length;
  if (len % 4 === 1) return null;
  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = i + 2 < len ? clean.charCodeAt(i + 2) : -1;
    const c3 = i + 3 < len ? clean.charCodeAt(i + 3) : -1;

    const v0 = c0 < 128 ? B64URL_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? B64URL_LOOKUP[c1] : -1;
    const v2 = c2 === -1 ? 0 : c2 < 128 ? B64URL_LOOKUP[c2] : -1;
    const v3 = c3 === -1 ? 0 : c3 < 128 ? B64URL_LOOKUP[c3] : -1;

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;

    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triplet & 0xff;
  }
  return out;
}

// ---------- Project Sanitization ----------

// Only strip model notes. A policy, provider or passthrough field can itself
// be named "note". Safe notes retain their original line breaks on reimport.
function sanitizeNotes<T extends Pick<Project, 'routes' | 'policies' | 'chains'>>(scope: T): T {
  function clean<U extends { note?: string }>(item: U): U {
    return item.note === undefined || safeNote(item.note) ? item : { ...item, note: undefined };
  }
  return {
    ...scope,
    routes: scope.routes.map(clean),
    policies: scope.policies.map(clean),
    chains: scope.chains.map(clean),
  };
}

function sanitizeProjectForMeta(project: Project): Project {
  const result = sanitizeNotes(withoutInheritedUpdateUrl(project));
  // Cached node lists do not belong in round-trip metadata.
  result.subscriptions = project.subscriptions.map(({ cache: _cache, ...rest }) => rest);
  const overview = project.layout?.overview;
  if (overview?.boards) {
    const boards = overview.boards.map(board =>
      board.draft ? { ...board, draft: sanitizeNotes(board.draft) } : board,
    );
    result.layout = { ...project.layout, overview: { ...overview, boards } };
  }
  return result;
}

// ---------- Public API ----------

export function encodeMetaHeader(
  project: Project, bodyText: string, policySources?: ReadonlyMap<string, string>,
): EncodeMetaResult {
  const payload: MetaPayload = {
    v: 1,
    bodyHash: sha256Hex(bodyText),
    project: sanitizeProjectForMeta(project),
    ...(policySources?.size ? { policySources: Object.fromEntries(policySources) } : {}),
  };

  const jsonBytes = textEncoder.encode(JSON.stringify(payload));
  const compressed = deflateSync(jsonBytes, { level: 6 });
  const encoded = bytesToBase64Url(compressed);
  const line = `${META_HEADER_PREFIX}${encoded}`;

  if (line.length > META_MAX_BYTES) {
    return {
      warning: `元数据头大小为 ${Math.ceil(line.length / 1024)} KB，超过 200 KB 上限，已跳过写入`,
    };
  }

  return { line };
}

/** The text without its leading rocket-studio-meta line, if it has one. */
export function stripMetaHeader(fullText: string): string {
  const clean = fullText.startsWith('\uFEFF') ? fullText.slice(1) : fullText;
  if (!clean.startsWith(META_HEADER_PREFIX)) return fullText;
  const nlIdx = clean.indexOf('\n');
  return nlIdx >= 0 ? clean.slice(nlIdx + 1) : '';
}

function inflateWithLimit(compressed: Uint8Array, maxBytes: number): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  const inflater = new Inflate();
  inflater.ondata = (chunk) => {
    total += chunk.length;
    if (total > maxBytes) {
      exceeded = true;
      throw new Error('META_DECOMPRESS_LIMIT');
    }
    chunks.push(chunk);
  };
  const CHUNK_SIZE = 4096;
  for (let offset = 0; offset < compressed.length; offset += CHUNK_SIZE) {
    const end = Math.min(offset + CHUNK_SIZE, compressed.length);
    inflater.push(compressed.subarray(offset, end), end === compressed.length);
  }
  if (exceeded) return null;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function isValidMetaProjectShape(project: unknown): project is Project {
  if (!project || typeof project !== 'object' || Array.isArray(project)) return false;
  const p = project as Record<string, unknown>;
  if (p.schemaVersion !== 1) return false;
  if (typeof p.id !== 'string' || typeof p.name !== 'string') return false;
  if (
    !Array.isArray(p.subscriptions) ||
    !Array.isArray(p.manualNodes) ||
    !Array.isArray(p.policies) ||
    !Array.isArray(p.chains) ||
    !Array.isArray(p.routes)
  ) {
    return false;
  }
  if (!p.final || typeof p.final !== 'object' || Array.isArray(p.final)) return false;
  if (!p.settings || typeof p.settings !== 'object' || Array.isArray(p.settings)) return false;
  const settings = p.settings as Record<string, unknown>;
  if (!Array.isArray(settings.ruleSets)) return false;
  if (!p.passthrough || typeof p.passthrough !== 'object' || Array.isArray(p.passthrough)) {
    return false;
  }
  return true;
}

export function decodeMetaHeader(fullText: string): DecodedMetaHeader | null {
  const clean = fullText.startsWith('\uFEFF') ? fullText.slice(1) : fullText;
  const nlIdx = clean.indexOf('\n');
  const firstLine = (nlIdx >= 0 ? clean.slice(0, nlIdx) : clean).replace(/\r$/, '');
  const bodyText = nlIdx >= 0 ? clean.slice(nlIdx + 1) : '';

  if (!firstLine.startsWith(META_HEADER_PREFIX)) return null;

  const encoded = firstLine.slice(META_HEADER_PREFIX.length).trim();
  if (!encoded || encoded.length > META_MAX_BYTES * 2) return null;

  try {
    const compressed = base64UrlToBytes(encoded);
    if (!compressed) return null;
    const decompressed = inflateWithLimit(compressed, META_MAX_DECOMPRESSED_BYTES);
    if (!decompressed) return null;
    const parsed = JSON.parse(textDecoder.decode(decompressed)) as Partial<MetaPayload>;

    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.bodyHash !== 'string' ||
      !isValidMetaProjectShape(parsed.project)
    ) {
      return null;
    }

    const hashMatches =
      sha256Hex(bodyText) === parsed.bodyHash ||
      (bodyText.includes('\r\n') && sha256Hex(bodyText.replace(/\r\n/g, '\n')) === parsed.bodyHash);
    return {
      v: 1,
      bodyHash: parsed.bodyHash,
      project: parsed.project,
      ...(parsed.policySources && typeof parsed.policySources === 'object' &&
        Object.values(parsed.policySources).every(id => typeof id === 'string')
        ? { policySources: parsed.policySources } : {}),
      bodyText,
      hashMatches,
    };
  } catch {
    return null;
  }
}
