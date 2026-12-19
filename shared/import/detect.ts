import { parse as parseYaml } from 'yaml';

export type DetectedConfigFormat = 'mihomo' | 'shadowrocket' | 'subscription';

const MIHOMO_TOP_LEVEL_KEYS = ['proxies', 'proxy-groups', 'proxy-providers', 'rules'] as const;

const SHADOWROCKET_SECTION_RE =
  /^\s*\[(General|Proxy|Proxy Group|Rule|Host|URL Rewrite|Header Rewrite|MITM|Script|Replica)\]\s*$/im;

/**
 * Detect whether raw input text is a Mihomo/Clash YAML config,
 * a Shadowrocket INI `.conf` config, or a raw subscription/node list (Section 8.1).
 */
export function detectConfigFormat(text: string): DetectedConfigFormat {
  const clean = text.replace(/^\uFEFF/, '').trim();
  if (!clean) return 'subscription';

  // Try parsing as YAML object first; if it has any core Mihomo top-level keys -> 'mihomo'
  try {
    const parsed: unknown = parseYaml(clean);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of MIHOMO_TOP_LEVEL_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
          return 'mihomo';
        }
      }
    }
  } catch {
    // Not valid YAML; fall through to Shadowrocket / subscription checks
  }

  // Check for Shadowrocket bracket section headers such as [Rule] or [Proxy Group]
  if (SHADOWROCKET_SECTION_RE.test(clean)) {
    return 'shadowrocket';
  }

  return 'subscription';
}
