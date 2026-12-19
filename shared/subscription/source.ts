/** Only absolute local paths and hostless (or localhost) file URLs are subscriptions.
 * Never interpret a UNC path or file://server/... as a local file. */
export function isLocalSubscriptionSource(source: string): boolean {
  const value = source.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (/^\/(?![\\/])/.test(value) || /^[a-z]:[\\/]/i.test(value)) return true;
  if (!/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(value) || /[?#\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    return !url.host && !/^\/[\\/]/.test(path) && !/[\u0000-\u001f\u007f]/.test(path);
  } catch {
    return false;
  }
}

/** Local fixtures are usable in Studio, never as provider URLs on another client. */
export function providerUrl(value?: string): string | undefined {
  const source = value?.trim();
  return source && !isLocalSubscriptionSource(source) && !/^file:/i.test(source) ? source : undefined;
}
