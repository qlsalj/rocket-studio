import type { Route } from './types';

/** Labels are derived at the point of display. Never rename a stored route. */
export function exceptionLabel(route: Route, parent?: Route) {
  if (!route.exceptionOf || !parent || parent.id !== route.exceptionOf || route.id === parent.id) return undefined;
  const name = parent.name.trim();
  const displayName = name + ' 的例外';
  let detail = route.name.trim();
  const prefix = detail.slice(0, name.length);
  // Strip "Steam 下载直连", "Steam：下载直连" or the generated "Steam 例外",
  // while leaving unrelated names such as SteamDB and 广告白名单 intact.
  if (prefix.toLowerCase() === name.toLowerCase()) {
    const rest = detail.slice(name.length);
    if (!/[a-z0-9]$/i.test(name) || !/^[a-z0-9]/i.test(rest)) {
      detail = rest.replace(/^[\s:：·/—_-]+/u, '').replace(/^(?:的)?例外(?:[\s:：·/—_-]+|$)/u, '');
    }
  }
  return { displayName, fullName: detail ? displayName + '：' + detail : displayName };
}
