// A note is user text, not configuration. Drop the entire note on a match so
// fragments of credentials cannot survive masking or line wrapping.
const link = /:\s*[\\/]|[\\/]{2}|[\w-]\.[\w-]+(?::\d+)?\/|[?&][^\s=?&]+\s*=|%[a-f\d]{2}|(?:policy-path|update-url|订阅链接|订阅地址)/i;
const credential = /password|passphrase|secret|token|private[ _-]?key|api[ _-]?key|access[ _-]?key|client[ _-]?id|authorization|bearer|credential|cookie|uuid|(?:^|[^a-z])(?:pass|passwd|pwd|auth|user(?:name)?|psk|key|cert|pin|signature|sid)\s*["']?\s*[:=]|密码|密钥|私钥|令牌|口令|凭据|验证码/i;
const opaque = /[\w+/-]{24,}|:[^\s:@]+@|\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][\w-]+/i;

export function safeNote(text?: string): string {
  if (typeof text !== 'string') return '';
  const line = text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim();
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const joined = normalized.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, '');
  const sensitive = (s: string) => link.test(s) || credential.test(s) || opaque.test(s);
  if (sensitive(normalized) || (joined !== normalized && sensitive(joined))) return '';
  return line;
}
