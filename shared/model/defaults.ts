import type { HealthCheck, PolicyType, Project, RouteMatch } from './types';

export const DEFAULT_HEALTH_CHECK: HealthCheck = {
  url: 'http://www.gstatic.com/generate_204',
  intervalSec: 300,
  timeoutMs: 5000,
  toleranceMs: 50,
  lazy: true,
};

export function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback RFC4122-like v4 UUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function createEmptyProject(name = '新项目'): Project {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: generateUuid(),
    name,
    createdAt: now,
    updatedAt: now,
    subscriptions: [],
    manualNodes: [],
    policies: [],
    chains: [],
    routes: [],
    final: { kind: 'builtin', name: 'DIRECT' },
    settings: {
      ruleSets: [],
      defaultHealthCheck: { ...DEFAULT_HEALTH_CHECK },
      ipv6: false,
      shadowrocket: { generalOverrides: {} },
      mihomo: { base: 'strict-default', overrides: {} },
    },
    passthrough: {},
  };
}

/**
 * Default policy type for multi-exit routes by rule-set category (Section 4.6).
 */
export function defaultPolicyTypeForCategory(category?: string): PolicyType {
  if (!category) return 'url-test';
  const norm = category.trim().toLowerCase();
  if (
    norm === 'ai' ||
    norm.includes('金融') ||
    norm.includes('银行') ||
    norm.includes('支付') ||
    norm.includes('账号') ||
    norm.includes('apple') ||
    norm.includes('苹果')
  ) {
    return 'fallback';
  }
  if (norm.includes('流媒体') || norm.includes('media') || norm.includes('stream')) {
    return 'select';
  }
  return 'url-test';
}

/**
 * Derive short rule-provider name from catalog title (Section 7.4):
 * takes text before " / " and trims whitespace.
 */
export function deriveRuleSetShortName(catalogName: string): string {
  const idx = catalogName.indexOf(' / ');
  const raw = idx >= 0 ? catalogName.slice(0, idx) : catalogName;
  return raw.trim();
}

/**
 * Ensure name is unique within existing names by appending " 2", " 3", ... (Section 4.2 & 7.4).
 */
export function dedupeName(base: string, existingNames: Iterable<string>): string {
  const used = new Set<string>();
  for (const n of existingNames) used.add(n.trim().toUpperCase());
  const cleanBase = base.trim();
  if (!used.has(cleanBase.toUpperCase())) return cleanBase;
  let suffix = 2;
  while (used.has(`${cleanBase} ${suffix}`.toUpperCase())) {
    suffix += 1;
  }
  return `${cleanBase} ${suffix}`;
}

/**
 * Readable name for a group of plain rules, e.g. "GitHub.io" or
 * "example.com 等 2 条", instead of a generic "自定义规则" on every card.
 */
export function nameForRuleGroup(matches: RouteMatch[]): string | null {
  const rules = matches.filter(
    (m): m is Extract<RouteMatch, { kind: 'rule' }> => m.kind === 'rule',
  );
  if (rules.length === 0 || rules.length !== matches.length) return null;
  const first = rules[0].value.trim();
  if (!first) return null;
  return rules.length === 1 ? first : `${first} 等 ${rules.length} 条`;
}
