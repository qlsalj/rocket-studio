import {
  BUILTIN_POLICY_SET,
  inferRegionFromNodeName,
} from './shadowrocket-spec';

export const KNOWN_SECTION_KEYS = [
  'general',
  'proxy group',
  'rule',
  'host',
  'url rewrite',
  'header rewrite',
  'mitm',
  'script',
] as const;

/** Parse a `[Proxy]` line: `Name = protocol, server, port, ...` */
function parseProxyDefinitionLine(line: string): { name: string; protocol?: string; server?: string; port?: number } | null {
  const eq = line.indexOf('=');
  if (eq <= 0) return null;
  const name = line.slice(0, eq).trim();
  if (!name) return null;
  const parts = line
    .slice(eq + 1)
    .split(',')
    .map((s) => s.trim());
  const protocol = parts[0] ? parts[0].toLowerCase() : undefined;
  const server = parts[1] && !parts[1].includes('=') ? parts[1].replace(/^\[|\]$/g, '') : undefined;
  const portNum = parts[2] && /^\d{1,5}$/.test(parts[2]) ? Number(parts[2]) : undefined;
  return { name, protocol, server, port: portNum };
}
import type {
  ExtraSection,
  GeneralEntry,
  HostEntry,
  NodePoolItem,
  ProxyGroup,
  RoutingRule,
  ScriptEntry,
  ShadowrocketConfig,
  UrlRewriteEntry,
} from './types';

let idCounter = 1;
export function createId(prefix = 'id'): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

/**
 * Split a rule line by top-level commas (ignoring commas inside parentheses,
 * essential for AND/OR/NOT composite rules in Shadowrocket).
 */
export function splitRuleArgs(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '(') {
      depth += 1;
      current += ch;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

const KNOWN_GROUP_PARAM_KEYS = new Set([
  'url',
  'interval',
  'timeout',
  'tolerance',
  'policy-regex-filter',
  'policy-path',
  'policy-select-name',
  'update-interval',
  'hidden',
  'no-alert',
  'icon',
  'img-url',
  'include-other-group',
  'evaluate-before-use',
]);

function splitProxyGroupTokens(rhs: string): string[] {
  const rawParts = rhs.split(',');
  const result: string[] = [];
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // If previous token was policy-regex-filter and this token is NOT a known key=value,
    // it may have been a comma inside a regex quantifier like {1,3}
    if (
      result.length > 0 &&
      result[result.length - 1].startsWith('policy-regex-filter=') &&
      !isKeyValToken(trimmed) &&
      /^\d*\}/.test(trimmed)
    ) {
      result[result.length - 1] += ',' + trimmed;
    } else {
      result.push(trimmed);
    }
  }
  return result;
}

function isKeyValToken(token: string): boolean {
  const eq = token.indexOf('=');
  if (eq <= 0) return false;
  const key = token.slice(0, eq).trim().toLowerCase();
  return KNOWN_GROUP_PARAM_KEYS.has(key) || /^[a-z][a-z0-9_-]*$/.test(key);
}

function parseProxyGroupLine(line: string, comment?: string): ProxyGroup {
  const eqIdx = line.indexOf('=');
  const name = eqIdx >= 0 ? line.slice(0, eqIdx).trim() : line.trim();
  const rhs = eqIdx >= 0 ? line.slice(eqIdx + 1).trim() : '';
  const tokens = splitProxyGroupTokens(rhs);
  const type = tokens[0] ? tokens[0].toLowerCase() : 'select';

  const members: string[] = [];
  const extraParams: Record<string, string> = {};
  const group: ProxyGroup = {
    id: createId('pg'),
    name,
    type,
    members,
    extraParams,
    comment,
    enabled: true,
  };

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const eq = tok.indexOf('=');
    if (eq > 0 && isKeyValToken(tok)) {
      const k = tok.slice(0, eq).trim().toLowerCase();
      const v = tok.slice(eq + 1).trim();
      switch (k) {
        case 'policy-regex-filter':
          group.policyRegexFilter = v;
          break;
        case 'policy-path':
          group.policyPath = v;
          break;
        case 'policy-select-name':
          group.policySelectName = v;
          break;
        case 'url':
          group.url = v;
          break;
        case 'interval':
          group.interval = Number(v);
          break;
        case 'timeout':
          group.timeout = Number(v);
          break;
        case 'tolerance':
          group.tolerance = Number(v);
          break;
        case 'update-interval':
          group.updateInterval = Number(v);
          break;
        case 'hidden':
          group.hidden = v === 'true' || v === '1';
          break;
        case 'no-alert':
          group.noAlert = v === 'true' || v === '1';
          break;
        case 'icon':
          group.icon = v;
          break;
        default:
          extraParams[k] = v;
      }
    } else {
      members.push(tok);
    }
  }

  return group;
}

function parseRuleLine(line: string, comment?: string): RoutingRule {
  const parts = splitRuleArgs(line);
  const type = (parts[0] || '').toUpperCase();

  if (type === 'FINAL' || type === 'MATCH') {
    return {
      id: createId('rule'),
      type,
      value: '',
      policy: parts[1] || 'PROXY',
      options: parts.slice(2).filter(Boolean),
      comment,
      enabled: true,
    };
  }

  if (parts.length < 3) {
    return {
      id: createId('rule'),
      type: type || 'UNKNOWN',
      value: parts[1] || '',
      policy: parts[2] || '',
      options: [],
      comment,
      enabled: true,
      rawLine: line,
    };
  }

  return {
    id: createId('rule'),
    type,
    value: parts[1],
    policy: parts[2],
    options: parts.slice(3).filter(Boolean),
    comment,
    enabled: true,
  };
}

function parseUrlRewriteLine(line: string, comment?: string): UrlRewriteEntry {
  const parts = line.trim().split(/\s+/);
  if (parts.length >= 3) {
    return {
      id: createId('rw'),
      pattern: parts[0],
      replacement: parts[1],
      action: parts.slice(2).join(' '),
      comment,
      enabled: true,
    };
  }
  return {
    id: createId('rw'),
    pattern: parts[0] || line,
    replacement: parts[1] || '-',
    action: parts[2] || 'reject',
    comment,
    enabled: true,
    rawLine: line,
  };
}

/** Canvas layout constants shared with the topology canvas (collapsed card size) */
export const LAYOUT_FIRST_COLUMN_X = 330;
export const LAYOUT_COLUMN_WIDTH = 300;
export const LAYOUT_ROW_HEIGHT = 132;

/**
 * Left-to-right layered layout: groups that only reference nodes sit in the first column,
 * groups that reference other groups move one column to the right per nesting level
 * (node pool -> url-test groups -> service groups -> final group).
 */
export function autoLayoutProxyGroups(groups: ProxyGroup[]): ProxyGroup[] {
  const byUpper = new Map(groups.map((g) => [g.name.trim().toUpperCase(), g]));
  const depthCache = new Map<string, number>();

  const depthOf = (g: ProxyGroup, stack: Set<string>): number => {
    const cached = depthCache.get(g.id);
    if (cached !== undefined) return cached;
    if (stack.has(g.id)) return 0; // cycle: validator reports it, just keep layout finite
    stack.add(g.id);
    let depth = 0;
    for (const m of g.members) {
      const sub = byUpper.get(m.trim().toUpperCase());
      if (sub && sub.id !== g.id) depth = Math.max(depth, depthOf(sub, stack) + 1);
    }
    stack.delete(g.id);
    depthCache.set(g.id, depth);
    return depth;
  };

  const columns = new Map<number, ProxyGroup[]>();
  for (const g of groups) {
    const d = depthOf(g, new Set());
    columns.set(d, [...(columns.get(d) || []), g]);
  }

  const posMap = new Map<string, { x: number; y: number }>();
  for (const [depth, list] of columns) {
    list.forEach((g, idx) => {
      posMap.set(g.id, {
        x: LAYOUT_FIRST_COLUMN_X + depth * LAYOUT_COLUMN_WIDTH,
        y: 40 + idx * LAYOUT_ROW_HEIGHT,
      });
    });
  }

  return groups.map((g) => ({
    ...g,
    position: posMap.get(g.id) ?? g.position ?? { x: LAYOUT_FIRST_COLUMN_X, y: 40 },
  }));
}

function preferMixedCase(a: string, b: string): string {
  const aHasLower = /[a-z]/.test(a);
  const bHasLower = /[a-z]/.test(b);
  if (bHasLower && !aHasLower) return b;
  return a;
}

export function parseShadowrocketConf(text: string, configName = 'Imported Config'): ShadowrocketConfig {
  // Strip UTF-8 BOM if present
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n');

  const headerComments: string[] = [];
  const general: GeneralEntry[] = [];
  const proxyGroups: ProxyGroup[] = [];
  const rules: RoutingRule[] = [];
  const hosts: HostEntry[] = [];
  const urlRewrites: UrlRewriteEntry[] = [];
  const headerRewrites: string[] = [];
  const mitm: GeneralEntry[] = [];
  const scripts: ScriptEntry[] = [];
  const extraSections: ExtraSection[] = [];

  let currentSection: string | null = null;
  let currentExtra: ExtraSection | null = null;
  let pendingComments: string[] = [];
  const trailingComments: Record<string, string[]> = {};

  // Comments left over at the end of a known section belong to that section, not the next one
  const stashTrailingComments = () => {
    if (pendingComments.length > 0 && currentSection !== null && !currentExtra) {
      const key = currentSection.toLowerCase();
      trailingComments[key] = [...(trailingComments[key] || []), ...pendingComments];
    }
    pendingComments = [];
  };

  const flushComment = (): string | undefined => {
    if (pendingComments.length === 0) return undefined;
    const joined = pendingComments.join('\n');
    pendingComments = [];
    return joined;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (!trimmed) {
      // Blank line resets pending comment unless in header or extra section
      if (currentExtra) {
        currentExtra.lines.push('');
      }
      continue;
    }

    // Section header
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      stashTrailingComments();
      currentSection = secMatch[1].trim();
      const normSec = currentSection.toLowerCase();
      if (!(KNOWN_SECTION_KEYS as readonly string[]).includes(normSec)) {
        currentExtra = { name: currentSection, lines: [] };
        extraSections.push(currentExtra);
      } else {
        currentExtra = null;
      }
      continue;
    }

    // Comments
    if (trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('//')) {
      if (currentSection === null) {
        headerComments.push(trimmed);
      } else if (currentExtra) {
        currentExtra.lines.push(rawLine);
      } else {
        pendingComments.push(trimmed);
      }
      continue;
    }

    if (currentSection === null) {
      // Lines before first section
      headerComments.push(trimmed);
      continue;
    }

    if (currentExtra) {
      currentExtra.lines.push(rawLine);
      continue;
    }

    const secLower = currentSection.toLowerCase();
    const comment = flushComment();

    if (secLower === 'general' || secLower === 'mitm') {
      const eq = trimmed.indexOf('=');
      const entry: GeneralEntry =
        eq >= 0
          ? {
              id: createId(secLower === 'general' ? 'gen' : 'mitm'),
              key: trimmed.slice(0, eq).trim(),
              value: trimmed.slice(eq + 1).trim(),
              comment,
              enabled: true,
            }
          : {
              id: createId(secLower === 'general' ? 'gen' : 'mitm'),
              key: trimmed,
              value: '',
              comment,
              enabled: true,
            };
      if (secLower === 'general') {
        general.push(entry);
      } else {
        mitm.push(entry);
      }
    } else if (secLower === 'proxy group') {
      proxyGroups.push(parseProxyGroupLine(trimmed, comment));
    } else if (secLower === 'rule') {
      rules.push(parseRuleLine(trimmed, comment));
    } else if (secLower === 'host') {
      const eq = trimmed.indexOf('=');
      hosts.push({
        id: createId('host'),
        domain: eq >= 0 ? trimmed.slice(0, eq).trim() : trimmed,
        value: eq >= 0 ? trimmed.slice(eq + 1).trim() : '',
        comment,
        enabled: true,
      });
    } else if (secLower === 'url rewrite') {
      urlRewrites.push(parseUrlRewriteLine(trimmed, comment));
    } else if (secLower === 'header rewrite') {
      if (comment) headerRewrites.push(comment);
      headerRewrites.push(trimmed);
    } else if (secLower === 'script') {
      const eq = trimmed.indexOf('=');
      scripts.push({
        id: createId('script'),
        name: eq >= 0 ? trimmed.slice(0, eq).trim() : trimmed,
        rawValue: eq >= 0 ? trimmed.slice(eq + 1).trim() : '',
        comment,
        enabled: true,
      });
    }
  }

  stashTrailingComments();

  // Extract unique node names from Proxy Group members & Rules (excluding built-in policies & defined groups)
  const groupNamesUpper = new Set(proxyGroups.map((g) => g.name.toUpperCase()));
  const nodeMap = new Map<string, string>(); // UPPER -> displayName

  // Nodes defined directly in [Proxy] (they are valid policy targets for rules and groups)
  const proxyDefs = new Map<string, ReturnType<typeof parseProxyDefinitionLine>>();
  for (const sec of extraSections) {
    if (sec.name.trim().toLowerCase() !== 'proxy') continue;
    for (const raw of sec.lines) {
      const t = raw.trim();
      if (!t || t.startsWith('#') || t.startsWith(';') || t.startsWith('//')) continue;
      const def = parseProxyDefinitionLine(t);
      if (!def) continue;
      const u = def.name.toUpperCase();
      if (BUILTIN_POLICY_SET.has(u) || groupNamesUpper.has(u)) continue;
      proxyDefs.set(u, def);
      if (!nodeMap.has(u)) nodeMap.set(u, def.name);
    }
  }

  for (const g of proxyGroups) {
    for (const m of g.members) {
      const u = m.toUpperCase();
      if (BUILTIN_POLICY_SET.has(u) || groupNamesUpper.has(u)) continue;
      const existing = nodeMap.get(u);
      nodeMap.set(u, existing ? preferMixedCase(existing, m) : m);
    }
  }

  const nodePool: NodePoolItem[] = Array.from(nodeMap.values()).map((name) => {
    const def = proxyDefs.get(name.toUpperCase());
    return {
      id: createId('node'),
      name,
      region: inferRegionFromNodeName(name),
      source: 'imported-conf',
      ...(def ? { protocol: def.protocol, server: def.server, port: def.port } : {}),
    };
  });

  return {
    meta: {
      name: configName,
      updatedAt: new Date().toISOString(),
    },
    headerComments,
    general,
    proxyGroups: autoLayoutProxyGroups(proxyGroups),
    rules,
    hosts,
    urlRewrites,
    headerRewrites,
    mitm,
    scripts,
    extraSections,
    nodePool,
    trailingComments,
  };
}
