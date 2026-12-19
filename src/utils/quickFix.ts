import { createId } from '@shared/parser';
import type { QuickFixAction, ShadowrocketConfig, ValidationIssue } from '@shared/types';

export function applyQuickFix(
  config: ShadowrocketConfig,
  fix: QuickFixAction,
): ShadowrocketConfig {
  const payload = fix.payload || {};

  switch (fix.actionType) {
    case 'FIX_MATCH_TO_FINAL':
      return {
        ...config,
        rules: config.rules.map((r) =>
          r.id === payload.ruleId ? { ...r, type: 'FINAL', value: '' } : r,
        ),
      };

    case 'FIX_GITHUB_BLOB_URL':
      return {
        ...config,
        rules: config.rules.map((r) =>
          r.id === payload.ruleId && payload.url ? { ...r, value: payload.url } : r,
        ),
      };

    case 'FIX_GEOSITE_TO_RULESET':
      return {
        ...config,
        rules: config.rules.map((r) =>
          r.id === payload.ruleId && payload.url
            ? { ...r, type: 'RULE-SET', value: payload.url }
            : r,
        ),
      };

    case 'MOVE_FINAL_TO_END': {
      const target = config.rules.find((r) => r.id === payload.ruleId);
      if (!target) return config;
      const rest = config.rules.filter((r) => r.id !== payload.ruleId);
      return {
        ...config,
        rules: [...rest, target],
      };
    }

    case 'ADD_NO_RESOLVE':
      return {
        ...config,
        rules: config.rules.map((r) => {
          if (r.id !== payload.ruleId) return r;
          if (r.options.some((o) => o.toLowerCase() === 'no-resolve')) return r;
          return { ...r, options: [...r.options, 'no-resolve'] };
        }),
      };

    case 'ADD_FINAL_RULE':
      return {
        ...config,
        rules: [
          ...config.rules,
          {
            id: createId('rule'),
            type: 'FINAL',
            value: '',
            policy: 'PROXY',
            options: [],
            enabled: true,
          },
        ],
      };

    case 'FIX_BOOL_LOWERCASE':
      return {
        ...config,
        general: config.general.map((g) =>
          g.id === payload.entryId && payload.value ? { ...g, value: payload.value } : g,
        ),
      };

    case 'REMOVE_DUPLICATE_RULE':
      return {
        ...config,
        rules: config.rules.filter((r) => r.id !== payload.ruleId),
      };

    case 'SET_POLICY_PROXY':
      return {
        ...config,
        rules: config.rules.map((r) =>
          r.id === payload.ruleId ? { ...r, policy: 'PROXY' } : r,
        ),
      };

    case 'STRIP_DNS_SUFFIX':
      return {
        ...config,
        general: config.general.map((g) => {
          if (g.id !== payload.entryId) return g;
          const cleaned = g.value
            .split(',')
            .map((item) => item.split('#')[0].trim())
            .filter(Boolean)
            .join(', ');
          return { ...g, value: cleaned };
        }),
      };

    case 'FIX_BLOCK_QUIC':
      return {
        ...config,
        general: config.general.map((g) =>
          g.id === payload.entryId ? { ...g, value: payload.value || 'all-proxy' } : g,
        ),
      };

    default:
      return config;
  }
}

/**
 * Fixes that change routing behaviour (e.g. pointing a rule at PROXY) must be applied one by one,
 * never by the bulk "fix all" button.
 */
const BEHAVIOUR_CHANGING_FIXES = new Set<QuickFixAction['actionType']>(['SET_POLICY_PROXY']);

/** Bulk "fix all" only touches error-level issues whose fix does not change routing behaviour. */
export function isBulkFixable(issue: ValidationIssue): boolean {
  return (
    issue.severity === 'error' &&
    Boolean(issue.quickFix) &&
    !BEHAVIOUR_CHANGING_FIXES.has(issue.quickFix!.actionType)
  );
}
