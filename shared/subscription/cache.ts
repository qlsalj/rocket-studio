import { isInfoNodeName } from '../shadowrocket-spec';
import type { CachedNode, Subscription, SubscriptionUserInfo } from '../model/types';

type Cache = NonNullable<Subscription['cache']>;

export function hasProtocol(node: CachedNode): boolean {
  return Boolean(node.type && !['unknown', 'node'].includes(node.type.toLowerCase()));
}

export function lastSuccessAt(cache?: Cache): string | null {
  if (!cache) return null;
  if (cache.lastSuccessAt !== undefined) return cache.lastSuccessAt;
  // Legacy failures kept the old timestamp. Imports also stamped lists of bare
  // node names with the import time, which is not proof of a successful fetch.
  return cache.nodes.some(hasProtocol) ? cache.fetchedAt : null;
}

export function refreshedCache(
  nodes: CachedNode[],
  userInfo?: SubscriptionUserInfo,
  fetchedAt = new Date().toISOString(),
): Cache {
  return {
    fetchedAt, lastSuccessAt: fetchedAt, nodes,
    ...(userInfo && Object.keys(userInfo).length ? { userInfo } : {}),
  };
}

export function failedCache(previous: Cache | undefined, error: string, fetchedAt = new Date().toISOString()): Cache {
  return {
    ...previous,
    fetchedAt,
    lastSuccessAt: lastSuccessAt(previous),
    nodes: previous?.nodes ?? [],
    error,
  };
}

// Keep provider notices in the cache, but exclude them from choices, previews and totals.
export function usableNodes<T extends { name: string }>(nodes?: readonly T[]): T[] {
  return nodes?.filter(node => !isInfoNodeName(node.name)) ?? [];
}

export function usableNodeCount(nodes?: readonly { name: string }[]): number {
  return usableNodes(nodes).length;
}
