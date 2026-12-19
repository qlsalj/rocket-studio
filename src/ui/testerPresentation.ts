import { exceptionLabel } from '@shared/model/routeException';
import type { Route } from '@shared/model/types';

export function hitReason(route: Route, parent?: Route) {
  const exception = exceptionLabel(route, parent);
  if (!exception || !parent) return '命中分流「' + route.name + '」';
  const detail = exception.fullName.slice(exception.displayName.length + 1);
  return '命中「' + parent.name + '」的例外' + (detail ? '「' + detail + '」' : '');
}

export function ruleSetSource(value?: string) {
  if (!value) return;
  try {
    const { hostname, pathname, protocol } = new URL(value);
    if (protocol !== 'https:' && protocol !== 'http:') return;
    const [, first, second] = pathname.split('/');
    if (['raw.githubusercontent.com', 'github.com'].includes(hostname)) return first || hostname;
    if (hostname.endsWith('.jsdelivr.net') && first === 'gh') return second || hostname;
    return hostname;
  } catch {
    return;
  }
}
