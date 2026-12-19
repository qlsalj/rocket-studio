import { afterEach, describe, expect, it } from 'vitest';
import { fetchText, redactUrl, stripUrlsFromError } from '../tauri';

type MockHost = { __TAURI_MOCK__?: unknown };

describe('fetchText', () => {
  afterEach(() => {
    delete (globalThis as MockHost).__TAURI_MOCK__;
  });

  it('throws on an HTTP error status instead of returning the error page', async () => {
    (globalThis as MockHost).__TAURI_MOCK__ = {
      fetchText: async () => ({ status: 503, text: '<html>Service Unavailable</html>' }),
    };
    await expect(fetchText({ url: 'https://sub.example.com/s?token=secret' })).rejects.toMatchObject({
      code: 'HTTP_STATUS',
    });
    await expect(fetchText({ url: 'https://sub.example.com/s?token=secret' })).rejects.not.toThrow(/secret/);
  });

  it('returns the body for a 2xx response', async () => {
    (globalThis as MockHost).__TAURI_MOCK__ = { fetchText: async () => ({ status: 200, text: 'ss://x' }) };
    await expect(fetchText({ url: 'https://sub.example.com/s' })).resolves.toMatchObject({ text: 'ss://x' });
  });
});

describe('URL redaction & error sanitization', () => {
  it('redacts username, password, query, and fragment in redactUrl', () => {
    const out1 = redactUrl('https://alice:s3cr3t@sub.example.com/sub?token=abc#frag');
    expect(out1).not.toContain('alice');
    expect(out1).not.toContain('s3cr3t');
    expect(out1).not.toContain('token=abc');
    expect(out1).not.toContain('frag');
    expect(out1).toContain('sub.example.com/sub?…');

    const out2 = redactUrl('https://secretTokenOnly@sub.example.com/path');
    expect(out2).not.toContain('secretTokenOnly');
    expect(out2).toContain('***@sub.example.com/path');
  });

  it('strips full URLs including path tokens from persisted error messages', () => {
    const raw =
      '服务器返回 HTTP 503（https://airport.example.net/link/superSecretPathToken?flag=clash）';
    const clean = stripUrlsFromError(raw);
    expect(clean).not.toContain('airport.example.net');
    expect(clean).not.toContain('superSecretPathToken');
    expect(clean).toContain('HTTP 503');

    const inline = stripUrlsFromError('failed fetching https://host.example/api/v1/secret123 timeout');
    expect(inline).not.toContain('host.example');
    expect(inline).not.toContain('secret123');
    expect(inline).toContain('timeout');
  });
});
