import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  META_HEADER_PREFIX,
  META_MAX_DECOMPRESSED_BYTES,
  decodeMetaHeader,
  encodeMetaHeader,
  sha256Hex,
} from '../meta';
import { createEmptyProject } from '../model/defaults';
import type { Project } from '../model/types';

function makeSampleProject(): Project {
  const project = createEmptyProject('VPS + 机场');
  project.id = 'proj-golden';
  project.createdAt = '2026-01-01T00:00:00.000Z';
  project.updatedAt = '2026-01-01T00:00:00.000Z';
  project.subscriptions = [
    {
      id: 'sub-vps',
      name: '我的 VPS',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
      updateIntervalHours: 24,
      shadowrocketMode: 'app',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [{ name: 'TW VPS', type: 'vless', server: '1.2.3.4', port: 443, region: 'TW' }],
      },
    },
    {
      id: 'sub-a',
      name: '机场A',
      kind: 'airport',
      urlSecretRef: 'sec-a',
      updateIntervalHours: 24,
      shadowrocketMode: 'policy-path',
      cache: {
        fetchedAt: '2026-01-01T00:00:00.000Z',
        nodes: [{ name: '香港 IPLC 专线 01', type: 'trojan', region: 'HK' }],
      },
    },
  ];
  return project;
}

describe('shared/meta', () => {
  it('computes accurate pure-JS SHA-256 hex digests', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('encodes and decodes metadata header with round-trip equality and stripped cache', () => {
    const project = makeSampleProject();
    const bodyText = 'mixed-port: 7890\nmode: rule\nrules:\n  - "MATCH,DIRECT"\n';

    const encoded = encodeMetaHeader(project, bodyText);
    expect(encoded.warning).toBeUndefined();
    expect(encoded.line).toBeDefined();
    expect(encoded.line!.startsWith(META_HEADER_PREFIX)).toBe(true);
    expect(encoded.line!.includes('\n')).toBe(false);

    const fullText = `${encoded.line}\n${bodyText}`;
    const decoded = decodeMetaHeader(fullText);
    expect(decoded).not.toBeNull();
    expect(decoded!.v).toBe(1);
    expect(decoded!.hashMatches).toBe(true);
    expect(decoded!.bodyHash).toBe(sha256Hex(bodyText));
    expect(decoded!.bodyText).toBe(bodyText);

    // Subscriptions have cache stripped
    expect(decoded!.project.subscriptions[0].cache).toBeUndefined();
    expect(decoded!.project.subscriptions[1].cache).toBeUndefined();

    // Everything else equals original project (with cache stripped)
    const expectedProject: Project = {
      ...project,
      subscriptions: project.subscriptions.map(({ cache: _c, ...rest }) => rest),
    };
    expect(decoded!.project).toEqual(expectedProject);
  });

  it('never leaks any secret URLs or URIs in the metadata header', () => {
    const project = makeSampleProject();
    const secrets = {
      'sec-vps': 'https://vps.example.com/sub?token=VVV_SUPER_SECRET',
      'sec-a': 'https://a.example.com/sub?token=AAA_SUPER_SECRET',
    };
    const bodyText = `proxy-providers:\n  机场A:\n    url: "${secrets['sec-a']}"\n`;

    const encoded = encodeMetaHeader(project, bodyText);
    expect(encoded.line).toBeDefined();

    // Check raw encoded line AND decoded JSON payload
    expect(encoded.line!).not.toContain('VVV_SUPER_SECRET');
    expect(encoded.line!).not.toContain('AAA_SUPER_SECRET');

    const decoded = decodeMetaHeader(`${encoded.line}\n${bodyText}`);
    const decodedJson = JSON.stringify(decoded!.project);
    for (const secretVal of Object.values(secrets)) {
      expect(encoded.line!).not.toContain(secretVal);
      expect(decodedJson).not.toContain(secretVal);
    }
  });

  it('detects when config body was modified externally', () => {
    const project = makeSampleProject();
    const bodyText = 'mixed-port: 7890\nmode: rule\n';
    const encoded = encodeMetaHeader(project, bodyText);

    const tamperedFullText = `${encoded.line}\nmixed-port: 7891\nmode: rule\n`;
    const decoded = decodeMetaHeader(tamperedFullText);
    expect(decoded).not.toBeNull();
    expect(decoded!.hashMatches).toBe(false);
    expect(decoded!.bodyText).toBe('mixed-port: 7891\nmode: rule\n');
  });

  it('returns null for missing or corrupted headers', () => {
    expect(decodeMetaHeader('mixed-port: 7890\n')).toBeNull();
    expect(decodeMetaHeader(`${META_HEADER_PREFIX}!!!invalid-base64!!!\nbody`)).toBeNull();
    expect(decodeMetaHeader(`${META_HEADER_PREFIX}\nbody`)).toBeNull();
  });

  it('skips metadata and returns a warning when encoded header exceeds 200 KB', () => {
    const project = makeSampleProject();
    // Generate incompressible random-looking strings so deflated output > 200 KB
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed.toString(36);
    };
    const hugeLines: string[] = [];
    for (let i = 0; i < 35000; i += 1) {
      hugeLines.push(`${nextRand()}${nextRand()}`);
    }
    project.passthrough = {
      shadowrocket: {
        sections: [{ name: 'Big', lines: hugeLines }],
      },
    };

    const encoded = encodeMetaHeader(project, 'body');
    expect(encoded.line).toBeUndefined();
    expect(encoded.warning).toBeDefined();
    expect(encoded.warning).toContain('200 KB');
  });

  it('rejects decompression bombs and malformed meta project shapes, and tolerates CRLF line endings', () => {
    // 1. Decompression bomb exceeding META_MAX_DECOMPRESSED_BYTES -> null
    const bombPayload = new Uint8Array(META_MAX_DECOMPRESSED_BYTES + 65536);
    const bombCompressed = deflateSync(bombPayload, { level: 9 });
    const bombB64 = Buffer.from(bombCompressed).toString('base64url');
    expect(decodeMetaHeader(`${META_HEADER_PREFIX}${bombB64}\nbody`)).toBeNull();

    // 2. Malformed project shape (missing required arrays) -> null
    const badJson = JSON.stringify({
      v: 1,
      bodyHash: sha256Hex('body'),
      project: { schemaVersion: 1, id: 'x', name: 'x' },
    });
    const badB64 = Buffer.from(deflateSync(new TextEncoder().encode(badJson))).toString('base64url');
    expect(decodeMetaHeader(`${META_HEADER_PREFIX}${badB64}\nbody`)).toBeNull();

    // 3. CRLF line endings preserve hashMatches: true
    const project = makeSampleProject();
    const lfBody = 'mixed-port: 7890\nmode: rule\n';
    const encoded = encodeMetaHeader(project, lfBody);
    const crlfFull = `${encoded.line}\r\nmixed-port: 7890\r\nmode: rule\r\n`;
    const decoded = decodeMetaHeader(crlfFull);
    expect(decoded).not.toBeNull();
    expect(decoded!.hashMatches).toBe(true);
  });
});
