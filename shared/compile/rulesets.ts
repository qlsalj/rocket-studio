import { GITHUB_RULESET_CATALOG } from '../github-catalog';
import { dedupeName, deriveRuleSetShortName } from '../model/defaults';
import type { MihomoRuleSetSpec, RuleSetEntry } from '../model/types';
import { normalizeGitHubUrl } from '../shadowrocket-spec';
import type { CatalogRuleSet } from '../types';

type CatalogRuleSetMaybeMihomo = CatalogRuleSet & {
  mihomo?: MihomoRuleSetSpec;
};

/**
 * Convert a catalog item into a project RuleSetEntry (Section 5.5 & 7.4).
 * Short name takes text before " / " and dedupes against existingNames with " 2", " 3", ...
 */
export function catalogToRuleSetEntry(
  item: CatalogRuleSet,
  existingNames?: Iterable<string>,
): RuleSetEntry {
  const shortName = deriveRuleSetShortName(item.name);
  const name = existingNames ? dedupeName(shortName, existingNames) : shortName;
  const withMihomo = item as CatalogRuleSetMaybeMihomo;

  return {
    id: item.id,
    name,
    category: item.category,
    shadowrocketUrl: item.url,
    ...(withMihomo.mihomo ? { mihomo: { ...withMihomo.mihomo } } : {}),
  };
}

/**
 * Find a catalog entry matching either its Shadowrocket URL or its Mihomo URL.
 */
export function findCatalogByUrl(url: string): CatalogRuleSet | undefined {
  const target = normalizeGitHubUrl(url).normalized.trim();
  if (!target) return undefined;

  for (const item of GITHUB_RULESET_CATALOG) {
    const srUrl = normalizeGitHubUrl(item.url).normalized.trim();
    if (srUrl === target) return item;

    const mihomoUrl = (item as CatalogRuleSetMaybeMihomo).mihomo?.url;
    if (mihomoUrl && normalizeGitHubUrl(mihomoUrl).normalized.trim() === target) {
      return item;
    }
  }
  return undefined;
}

export function findCatalogById(id: string): CatalogRuleSet | undefined {
  return GITHUB_RULESET_CATALOG.find((item) => item.id === id);
}

export function ruleSetFileExtension(format: MihomoRuleSetSpec['format']): string {
  switch (format) {
    case 'yaml':
      return 'yaml';
    case 'mrs':
      return 'mrs';
    case 'text':
      return 'list';
  }
}

export { inspectMihomoRuleText, type MihomoRuleTextInspection } from './mihomoRuleText';
