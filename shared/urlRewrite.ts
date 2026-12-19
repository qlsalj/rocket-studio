// Match the whole hostname without consuming a following path or query.
export const GOOGLE_CN_REWRITE = String.raw`^https?://(www\.)?(g|google)\.cn(?=[/?#]|$) https://www.google.com 302`;

// One known imported line lost both literal dots and gained shell-style
// quotes. Do not unquote or re-escape arbitrary user-authored regexes.
const brokenGoogleRewrite = "'^https?://(www.)?(g|google).cn' 'https://www.google.com' 302";

export function repairGoogleRewrite(line: string): string {
  return line.trim() === brokenGoogleRewrite ? line.replace(brokenGoogleRewrite, GOOGLE_CN_REWRITE) : line;
}
