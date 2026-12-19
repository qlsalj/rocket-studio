import type { ProxyGroup, RoutingRule, ShadowrocketConfig } from './types';
import { repairGoogleRewrite } from './urlRewrite';

/** Collapse any line break inside a single config line so a field can never start a new line / section. */
export function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/** Emit a (possibly multi-line) comment block, guaranteeing every line is commented out. */
function commentLines(comment: string): string[] {
  return comment
    .split(/[\r\n\u2028\u2029]+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.startsWith('#') || l.startsWith(';') || l.startsWith('//') ? l : `# ${l}`));
}

export function serializeProxyGroup(g: ProxyGroup): string {
  const parts: string[] = [g.type || 'select'];

  for (const m of g.members) {
    if (m.trim()) parts.push(m.trim());
  }

  if (g.policyPath && g.policyPath.trim()) {
    parts.push(`policy-path=${g.policyPath.trim()}`);
  }
  if (g.policyRegexFilter && g.policyRegexFilter.trim()) {
    parts.push(`policy-regex-filter=${g.policyRegexFilter.trim()}`);
  }
  if (g.policySelectName && g.policySelectName.trim()) {
    parts.push(`policy-select-name=${g.policySelectName.trim()}`);
  }
  if (g.url && g.url.trim()) {
    parts.push(`url=${g.url.trim()}`);
  }
  if (g.interval !== undefined && !Number.isNaN(g.interval)) {
    parts.push(`interval=${g.interval}`);
  }
  if (g.tolerance !== undefined && !Number.isNaN(g.tolerance)) {
    parts.push(`tolerance=${g.tolerance}`);
  }
  if (g.timeout !== undefined && !Number.isNaN(g.timeout)) {
    parts.push(`timeout=${g.timeout}`);
  }
  if (g.updateInterval !== undefined && !Number.isNaN(g.updateInterval)) {
    parts.push(`update-interval=${g.updateInterval}`);
  }
  if (g.hidden) {
    parts.push('hidden=true');
  }
  if (g.noAlert) {
    parts.push('no-alert=true');
  }
  if (g.icon && g.icon.trim()) {
    parts.push(`icon=${g.icon.trim()}`);
  }
  for (const [k, v] of Object.entries(g.extraParams || {})) {
    if (k.trim() && v !== undefined) {
      parts.push(`${k.trim()}=${v}`);
    }
  }

  return oneLine(`${g.name.trim()} = ${parts.join(',')}`);
}

export function serializeRule(r: RoutingRule, mirrorPrefix?: string): string {
  if (r.rawLine && (!r.type || r.type === 'UNKNOWN')) {
    return oneLine(r.rawLine);
  }

  const type = r.type.trim().toUpperCase();
  const policy = r.policy.trim();
  const options = (r.options || []).map((o) => o.trim()).filter(Boolean);

  if (type === 'FINAL' || type === 'MATCH') {
    return oneLine([type, policy, ...options].join(','));
  }

  let value = r.value.trim();
  if (
    mirrorPrefix &&
    (type === 'RULE-SET' || type === 'DOMAIN-SET') &&
    value.startsWith('https://raw.githubusercontent.com/')
  ) {
    if (mirrorPrefix === 'jsdelivr') {
      // https://raw.githubusercontent.com/owner/repo/branch/path -> https://fastly.jsdelivr.net/gh/owner/repo@branch/path
      const m = value.match(
        /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+)$/,
      );
      if (m) {
        value = `https://fastly.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/${m[4]}`;
      }
    } else if (mirrorPrefix.startsWith('http://') || mirrorPrefix.startsWith('https://')) {
      const cleanPrefix = mirrorPrefix.endsWith('/') ? mirrorPrefix : `${mirrorPrefix}/`;
      value = `${cleanPrefix}${value}`;
    }
  }

  return oneLine([type, value, policy, ...options].join(','));
}

export interface SerializeOptions {
  /** Optional GitHub mirror ('jsdelivr' or custom prefix like 'https://ghproxy.net/') */
  githubMirror?: string;
  /** Include disabled rules/items as commented-out lines */
  includeDisabledAsComments?: boolean;
  /** Optional managed config URL header */
  managedUrl?: string;
}

export function serializeShadowrocketConf(
  config: ShadowrocketConfig,
  opts: SerializeOptions = {},
): string {
  const out: string[] = [];
  const trailing = (key: string): string[] =>
    (config.trailingComments?.[key] || []).flatMap((c) => commentLines(c));
  const hasTrailing = (key: string) => trailing(key).length > 0;

  if (opts.managedUrl) {
    out.push(oneLine(`#!MANAGED-CONFIG ${opts.managedUrl} interval=86400 strict=false`));
  }

  if (config.headerComments.length > 0) {
    for (const line of config.headerComments) {
      if (opts.managedUrl && line.startsWith('#!MANAGED-CONFIG')) continue;
      out.push(oneLine(line));
    }
    out.push('');
  }

  // [General]
  if (config.general.length > 0 || hasTrailing('general')) {
    out.push('[General]');
    for (const item of config.general) {
      if (!item.enabled && !opts.includeDisabledAsComments) continue;
      if (item.comment) out.push(...commentLines(item.comment));
      const line = oneLine(item.value !== '' ? `${item.key} = ${item.value}` : item.key);
      out.push(item.enabled ? line : `# ${line}`);
    }
    out.push(...trailing('general'));
    out.push('');
  }

  // [Proxy Group]
  if (config.proxyGroups.length > 0 || hasTrailing('proxy group')) {
    out.push('[Proxy Group]');
    for (const g of config.proxyGroups) {
      if (!g.enabled && !opts.includeDisabledAsComments) continue;
      if (g.comment) out.push(...commentLines(g.comment));
      const line = serializeProxyGroup(g);
      out.push(g.enabled ? line : `# ${line}`);
    }
    out.push(...trailing('proxy group'));
    out.push('');
  }

  // [Rule]
  out.push('[Rule]');
  for (const r of config.rules) {
    if (!r.enabled && !opts.includeDisabledAsComments) continue;
    if (r.comment) out.push(...commentLines(r.comment));
    const line = serializeRule(r, opts.githubMirror);
    out.push(r.enabled ? line : `# ${line}`);
  }
  out.push(...trailing('rule'));
  out.push('');

  // [Host]
  if (config.hosts.length > 0 || hasTrailing('host')) {
    out.push('[Host]');
    for (const h of config.hosts) {
      if (!h.enabled && !opts.includeDisabledAsComments) continue;
      if (h.comment) out.push(...commentLines(h.comment));
      const line = oneLine(`${h.domain} = ${h.value}`);
      out.push(h.enabled ? line : `# ${line}`);
    }
    out.push(...trailing('host'));
    out.push('');
  }

  // [URL Rewrite]
  if (config.urlRewrites.length > 0 || hasTrailing('url rewrite')) {
    out.push('[URL Rewrite]');
    for (const rw of config.urlRewrites) {
      if (!rw.enabled && !opts.includeDisabledAsComments) continue;
      if (rw.comment) out.push(...commentLines(rw.comment));
      const line = oneLine(rw.rawLine || `${rw.pattern} ${rw.replacement} ${rw.action}`);
      out.push(rw.enabled ? repairGoogleRewrite(line) : `# ${line}`);
    }
    out.push(...trailing('url rewrite'));
    out.push('');
  }

  // [Header Rewrite]
  if (config.headerRewrites.length > 0 || hasTrailing('header rewrite')) {
    out.push('[Header Rewrite]');
    for (const line of config.headerRewrites) {
      out.push(oneLine(line));
    }
    out.push(...trailing('header rewrite'));
    out.push('');
  }

  // [MITM]
  if (config.mitm.length > 0 || hasTrailing('mitm')) {
    out.push('[MITM]');
    for (const m of config.mitm) {
      if (!m.enabled && !opts.includeDisabledAsComments) continue;
      if (m.comment) out.push(...commentLines(m.comment));
      const line = oneLine(m.value !== '' ? `${m.key} = ${m.value}` : m.key);
      out.push(m.enabled ? line : `# ${line}`);
    }
    out.push(...trailing('mitm'));
    out.push('');
  }

  // [Script]
  if (config.scripts.length > 0 || hasTrailing('script')) {
    out.push('[Script]');
    for (const s of config.scripts) {
      if (!s.enabled && !opts.includeDisabledAsComments) continue;
      if (s.comment) out.push(...commentLines(s.comment));
      const line = oneLine(`${s.name} = ${s.rawValue}`);
      out.push(s.enabled ? line : `# ${line}`);
    }
    out.push(...trailing('script'));
    out.push('');
  }

  // Extra sections (lossless preservation)
  for (const sec of config.extraSections) {
    out.push(`[${oneLine(sec.name).replace(/[[\]]/g, '')}]`);
    const rewrites = sec.name.trim().toLowerCase() === 'url rewrite';
    for (const line of sec.lines) {
      out.push(oneLine(rewrites ? repairGoogleRewrite(line) : line));
    }
    out.push('');
  }

  // Strictly UTF-8 LF without trailing blank bloat (preserve trailing spaces on content lines)
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '') + '\n';
}
