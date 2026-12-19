import { describe, expect, it } from 'vitest';
import { safeNote } from '../model/note';

describe('safeNote', () => {
  it('keeps ordinary notes on one line', () => {
    expect(safeNote('  视频走香港\n\r下载\u2028直连  ')).toBe('视频走香港 下载 直连');
    expect(safeNote('chatgpt.com 仅走美西')).toBe('chatgpt.com 仅走美西');
    expect(safeNote()).toBe('');
  });
  it.each([
    '订阅 https://server.invalid/get', 'https：／／server.invalid/sub', 'demo.invalid/sub',
    'https%3A%2F%2Fserver.invalid', 'vmess://placeholder', 'passWord: sample',
    'Authorization: Bearer fake', 'api_key=sample', 'token：sample', '口令 abc',
    't\u200boken=sample', 'to\nken/example', 'pass\u0000word=sample', '?foo=bar', 'ff6c3bcd-47b6-426d-85c5-f800031f0a53',
    'dXNlcm5hbWU6bG9uZ3Bhc3N3b3Jk', 'user:pass@example.org',
  ])('omits a sensitive note %s', text => {
    expect(safeNote(text)).toBe('');
  });
});
