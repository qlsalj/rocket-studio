import YAML from 'yaml';
import type { CompileTarget } from '../model/types';
import { splitRuleArgs } from '../parser';
import {
  IOS_RULESET_MEMORY_LINE_LIMIT,
  isValidDomain,
  isValidIpv4Cidr,
  isValidIpv6Cidr,
} from '../shadowrocket-spec';

export type RuleSetBehavior = 'classical' | 'domain' | 'ipcidr';
export type RuleSetInputFormat = 'yaml' | 'text' | 'mrs' | 'domain-set' | 'auto';
export type DetectedRuleSetFormat = 'classical' | 'domain-set' | 'clash-yaml' | 'ipcidr' | 'mrs';

export interface RuleSetParseOptions {
  format?: RuleSetInputFormat;
  behavior?: RuleSetBehavior;
  target?: CompileTarget;
  url?: string;
}

export interface ParsedRuleLine {
  lineNumber: number;
  raw: string;
  type: string;
  value: string;
  options: string[];
  supported: boolean;
  unsupportedReason?: string;
}

export interface UnsupportedRuleLine {
  lineNumber: number;
  raw: string;
  type: string;
  reason: string;
}

export interface RuleSetParseIssue {
  severity: 'warning' | 'info';
  code: 'RULESET_UNSUPPORTED_LINES' | 'RULESET_TOO_LARGE' | 'RULESET_OPAQUE_MRS';
  message: string;
  target?: CompileTarget;
  lineCount?: number;
  unsupportedLines?: UnsupportedRuleLine[];
}

export interface ParsedRuleSet {
  format: DetectedRuleSetFormat;
  behavior?: RuleSetBehavior;
  opaque: boolean;
  opaqueReason?: string;
  entries: ParsedRuleLine[];
  totalLines: number;
  unsupportedLines: UnsupportedRuleLine[];
  tooLarge: boolean;
  issues: RuleSetParseIssue[];
}

export const SHADOWROCKET_RULESET_SUPPORTED_TYPES = new Set<string>([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
  'USER-AGENT',
  'URL-REGEX',
  'DEST-PORT',
  'DST-PORT',
  'IN-PORT',
  'SRC-IP',
  'PROTOCOL',
  'SCRIPT',
  'AND',
  'OR',
  'NOT',
]);

export const MIHOMO_RULESET_SUPPORTED_TYPES = new Set<string>([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-WILDCARD',
  'DOMAIN-REGEX',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
  'GEOSITE',
  'DST-PORT',
  'SRC-PORT',
  'IN-PORT',
  'SRC-IP-CIDR',
  'SRC-GEOIP',
  'SRC-IP-ASN',
  'IP-SUFFIX',
  'PROCESS-NAME',
  'PROCESS-NAME-REGEX',
  'PROCESS-PATH',
  'PROCESS-PATH-REGEX',
  'UID',
  'NETWORK',
  'DSCP',
  'IN-TYPE',
  'IN-USER',
  'IN-NAME',
  'AND',
  'OR',
  'NOT',
  'SUB-RULE',
]);

export function isRuleTypeSupportedByTarget(typeUpper: string, target: CompileTarget): boolean {
  if (target === 'shadowrocket') {
    return SHADOWROCKET_RULESET_SUPPORTED_TYPES.has(typeUpper);
  }
  return MIHOMO_RULESET_SUPPORTED_TYPES.has(typeUpper);
}

function isCommentOrBlank(trimmed: string): boolean {
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith(';')
  );
}

/** Check whether a URL's pathname ends with `.mrs` (ignoring query string and fragment). */
export function isMrsUrl(url?: string): boolean {
  const trimmed = url?.trim();
  if (!trimmed) return false;
  try {
    return /\.mrs$/i.test(new URL(trimmed).pathname);
  } catch {
    return /\.mrs$/i.test(trimmed.replace(/[?#].*$/, ''));
  }
}

function looksLikeMrs(text: string, options: RuleSetParseOptions): boolean {
  if (options.format === 'mrs') return true;
  if (options.format === 'auto' || !options.format) {
    if (isMrsUrl(options.url)) return true;
    // Binary/gzip heuristic for raw mrs payload bytes decoded as string
    if (text.length >= 2 && text.charCodeAt(0) === 0x1f && text.charCodeAt(1) === 0x8b) return true;
    if (text.includes('\0')) return true;
  }
  return false;
}

interface RawPayloadItem {
  lineNumber: number;
  value: string;
}

function unquoteYamlScalar(rawVal: string): string {
  const s = rawVal.trim();
  if (s.startsWith("'")) {
    let i = 1;
    while (i < s.length) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          i += 2;
          continue;
        }
        const rest = s.slice(i + 1);
        if (rest === '' || /^\s+#/.test(rest)) {
          return s.slice(1, i).replace(/''/g, "'");
        }
        break;
      }
      i += 1;
    }
  }
  if (s.startsWith('"')) {
    let i = 1;
    while (i < s.length) {
      if (s[i] === '\\') {
        i += 2;
        continue;
      }
      if (s[i] === '"') {
        const rest = s.slice(i + 1);
        if (rest === '' || /^\s+#/.test(rest)) {
          const slice = s.slice(0, i + 1);
          try {
            return JSON.parse(slice) as string;
          } catch {
            return slice.slice(1, -1);
          }
        }
        break;
      }
      i += 1;
    }
  }
  // Strip unquoted trailing comment ` # ...`
  const commentIdx = s.search(/\s+#/);
  return (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim();
}

/**
 * Fast line-based extractor for standard Clash YAML `payload:` lists.
 * Falls back to `YAML.parse` for flow arrays or non-standard YAML structures.
 */
function extractClashYamlPayload(text: string): RawPayloadItem[] | null {
  const lines = text.split(/\r?\n/);
  let payloadLineIdx = -1;
  let inlineAfterColon = '';

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = lines[i].match(/^(\s*)payload\s*:(.*)$/);
    if (m) {
      payloadLineIdx = i;
      inlineAfterColon = m[2].trim();
      break;
    }
  }

  if (payloadLineIdx < 0) return null;

  // Strip inline comment after `payload:`
  if (inlineAfterColon.startsWith('#')) {
    inlineAfterColon = '';
  }

  // Flow sequence or non-empty inline value -> use full YAML parser
  if (inlineAfterColon.length > 0) {
    try {
      const parsed = YAML.parse(text) as { payload?: unknown } | null;
      if (!parsed || !Array.isArray(parsed.payload)) return [];
      return parsed.payload
        .filter((item) => item !== null && item !== undefined && typeof item !== 'object')
        .map((item, idx) => ({
          lineNumber: payloadLineIdx + 1 + idx,
          value: String(item).trim(),
        }))
        .filter((it) => it.value.length > 0);
    } catch {
      return null;
    }
  }

  const items: RawPayloadItem[] = [];
  let sawNonListSyntax = false;

  for (let i = payloadLineIdx + 1; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Another top-level YAML key terminates payload
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t') && !trimmed.startsWith('-')) {
      break;
    }

    const dashMatch = trimmed.match(/^-\s+(.*)$/);
    if (dashMatch) {
      const scalar = unquoteYamlScalar(dashMatch[1]);
      if (scalar) {
        items.push({ lineNumber: i + 1, value: scalar });
      }
      continue;
    }

    if (trimmed === '-') {
      sawNonListSyntax = true;
      break;
    }

    sawNonListSyntax = true;
    break;
  }

  if (sawNonListSyntax) {
    try {
      const parsed = YAML.parse(text) as { payload?: unknown } | null;
      if (!parsed || !Array.isArray(parsed.payload)) return [];
      return parsed.payload
        .filter((item) => item !== null && item !== undefined && typeof item !== 'object')
        .map((item, idx) => ({
          lineNumber: payloadLineIdx + 1 + idx,
          value: String(item).trim(),
        }))
        .filter((it) => it.value.length > 0);
    } catch {
      return null;
    }
  }

  return items;
}

function parseClassicalLine(
  line: string,
  lineNumber: number,
  target?: CompileTarget,
): ParsedRuleLine {
  const hasComma = line.includes(',');
  if (hasComma) {
    const parts = line.includes('(') ? splitRuleArgs(line) : line.split(',').map((s) => s.trim());
    const type = (parts[0] || '').toUpperCase();
    const value = parts[1] ?? '';
    const options = parts.slice(2).filter(Boolean);

    if (!type || !value) {
      return {
        lineNumber,
        raw: line,
        type: type || 'UNKNOWN',
        value,
        options,
        supported: false,
        unsupportedReason: '规则格式不完整',
      };
    }

    const supported = target ? isRuleTypeSupportedByTarget(type, target) : true;
    return {
      lineNumber,
      raw: line,
      type,
      value,
      options,
      supported,
      unsupportedReason: supported
        ? undefined
        : `${target === 'shadowrocket' ? 'Shadowrocket' : 'Mihomo'} 不支持规则类型 ${type}`,
    };
  }

  // Fallback for bare lines inside a text file (DOMAIN-SET or CIDR lines)
  if (isValidIpv4Cidr(line)) {
    const supported = target ? isRuleTypeSupportedByTarget('IP-CIDR', target) : true;
    return { lineNumber, raw: line, type: 'IP-CIDR', value: line, options: [], supported };
  }
  if (isValidIpv6Cidr(line)) {
    const supported = target ? isRuleTypeSupportedByTarget('IP-CIDR6', target) : true;
    return { lineNumber, raw: line, type: 'IP-CIDR6', value: line, options: [], supported };
  }
  if (line.startsWith('+.')) {
    const val = line.slice(2).trim();
    return { lineNumber, raw: line, type: 'DOMAIN-SUFFIX', value: val, options: [], supported: Boolean(val) };
  }
  if (line.startsWith('.')) {
    const val = line.slice(1).trim();
    return { lineNumber, raw: line, type: 'DOMAIN-SUFFIX', value: val, options: [], supported: Boolean(val) };
  }
  if (line.includes('*') || line.includes('?')) {
    const supported = target ? isRuleTypeSupportedByTarget('DOMAIN-WILDCARD', target) : true;
    return { lineNumber, raw: line, type: 'DOMAIN-WILDCARD', value: line, options: [], supported };
  }
  if (isValidDomain(line)) {
    return { lineNumber, raw: line, type: 'DOMAIN', value: line, options: [], supported: true };
  }

  return {
    lineNumber,
    raw: line,
    type: 'UNKNOWN',
    value: line,
    options: [],
    supported: false,
    unsupportedReason: '无法识别的规则行格式',
  };
}

const VALID_WILDCARD_DOMAIN_RE = /^[a-zA-Z0-9*?+_.-]+$/;

function parseDomainSetItem(
  item: string,
  lineNumber: number,
  target?: CompileTarget,
): ParsedRuleLine {
  const s = item.trim();
  if (s.startsWith('+.')) {
    const val = s.slice(2).trim();
    const valid = Boolean(val) && isValidDomain(val.replace(/\.+$/, ''));
    return {
      lineNumber,
      raw: s,
      type: 'DOMAIN-SUFFIX',
      value: val,
      options: [],
      supported: valid,
      unsupportedReason: valid ? undefined : val ? '无效的域名后缀格式' : '空的域名后缀',
    };
  }
  if (s.startsWith('.')) {
    const val = s.slice(1).trim();
    const valid = Boolean(val) && isValidDomain(val.replace(/\.+$/, ''));
    return {
      lineNumber,
      raw: s,
      type: 'DOMAIN-SUFFIX',
      value: val,
      options: [],
      supported: valid,
      unsupportedReason: valid ? undefined : val ? '无效的域名后缀格式' : '空的域名后缀',
    };
  }
  if (s.startsWith('*.') || s.includes('*') || s.includes('?')) {
    const valid = VALID_WILDCARD_DOMAIN_RE.test(s);
    const supported = valid && (target ? isRuleTypeSupportedByTarget('DOMAIN-WILDCARD', target) : true);
    return {
      lineNumber,
      raw: s,
      type: 'DOMAIN-WILDCARD',
      value: s,
      options: [],
      supported,
      unsupportedReason: !valid
        ? '无效的通配域名格式'
        : supported
          ? undefined
          : `${target} 不支持 DOMAIN-WILDCARD`,
    };
  }
  const valid = Boolean(s) && isValidDomain(s.replace(/\.+$/, ''));
  return {
    lineNumber,
    raw: s,
    type: 'DOMAIN',
    value: s,
    options: [],
    supported: valid,
    unsupportedReason: valid ? undefined : s ? '无效的域名格式' : '空的域名',
  };
}

function parseIpCidrItem(item: string, lineNumber: number, target?: CompileTarget): ParsedRuleLine {
  const s = item.trim();
  const isV6 = s.includes(':');
  const type = isV6 ? 'IP-CIDR6' : 'IP-CIDR';
  const valid = isV6 ? isValidIpv6Cidr(s) : isValidIpv4Cidr(s);
  const supported = valid && (target ? isRuleTypeSupportedByTarget(type, target) : true);
  return {
    lineNumber,
    raw: s,
    type,
    value: s,
    options: [],
    supported,
    unsupportedReason: valid ? undefined : `无效的 ${type} 格式: ${s}`,
  };
}

function inferYamlBehavior(items: RawPayloadItem[]): RuleSetBehavior {
  const sampleCount = Math.min(items.length, 20);
  let commaCount = 0;
  let cidrCount = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const v = items[i].value;
    if (v.includes(',')) {
      commaCount += 1;
    } else if (isValidIpv4Cidr(v) || isValidIpv6Cidr(v)) {
      cidrCount += 1;
    }
  }
  if (commaCount > 0) return 'classical';
  if (sampleCount > 0 && cidrCount === sampleCount) return 'ipcidr';
  return 'domain';
}

function finalizeResult(
  format: DetectedRuleSetFormat,
  behavior: RuleSetBehavior | undefined,
  entries: ParsedRuleLine[],
  target?: CompileTarget,
): ParsedRuleSet {
  const unsupportedLines: UnsupportedRuleLine[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!e.supported) {
      unsupportedLines.push({
        lineNumber: e.lineNumber,
        raw: e.raw,
        type: e.type,
        reason: e.unsupportedReason || '当前目标不支持此规则类型',
      });
    }
  }

  const totalLines = entries.length;
  const tooLarge = target === 'shadowrocket' && totalLines > IOS_RULESET_MEMORY_LINE_LIMIT;
  const issues: RuleSetParseIssue[] = [];

  if (unsupportedLines.length > 0) {
    const sampleTypes = [...new Set(unsupportedLines.map((u) => u.type))].slice(0, 5).join('、');
    issues.push({
      severity: 'warning',
      code: 'RULESET_UNSUPPORTED_LINES',
      message: `规则集包含 ${unsupportedLines.length} 条当前目标不支持的规则（${sampleTypes}）`,
      target,
      unsupportedLines,
    });
  }

  if (tooLarge) {
    issues.push({
      severity: 'warning',
      code: 'RULESET_TOO_LARGE',
      message: `规则集包含 ${totalLines} 行，超过 Shadowrocket iOS 内存建议上限（${IOS_RULESET_MEMORY_LINE_LIMIT} 行）`,
      target: 'shadowrocket',
      lineCount: totalLines,
    });
  }

  return {
    format,
    behavior,
    opaque: false,
    entries,
    totalLines,
    unsupportedLines,
    tooLarge,
    issues,
  };
}

/**
 * Parse rule-set content in classical text, DOMAIN-SET, Clash YAML (`payload:`),
 * IP-CIDR text, or opaque `.mrs` binary format (docs/DESIGN.md Section 10.1.2).
 */
export function parseRuleSet(text: string, options: RuleSetParseOptions = {}): ParsedRuleSet {
  const { target } = options;

  if (looksLikeMrs(text, options)) {
    const reason = '.mrs 是二进制规则集，无法逐条查看或检查重叠。';
    return {
      format: 'mrs',
      behavior: options.behavior,
      opaque: true,
      opaqueReason: reason,
      entries: [],
      totalLines: 0,
      unsupportedLines: [],
      tooLarge: false,
      issues: [
        {
          severity: 'info',
          code: 'RULESET_OPAQUE_MRS',
          message: reason,
          target,
        },
      ],
    };
  }

  const cleanText = text.startsWith('\uFEFF') ? text.slice(1) : text;

  // Clash YAML `payload:`
  const shouldTryYaml =
    options.format === 'yaml' ||
    ((options.format === 'auto' || !options.format) && /^\s*payload\s*:/m.test(cleanText));

  if (shouldTryYaml) {
    const payloadItems = extractClashYamlPayload(cleanText);
    if (payloadItems !== null) {
      const behavior = options.behavior ?? inferYamlBehavior(payloadItems);
      const entries: ParsedRuleLine[] = new Array(payloadItems.length);
      for (let i = 0; i < payloadItems.length; i += 1) {
        const item = payloadItems[i];
        if (behavior === 'domain') {
          entries[i] = parseDomainSetItem(item.value, item.lineNumber, target);
        } else if (behavior === 'ipcidr') {
          entries[i] = parseIpCidrItem(item.value, item.lineNumber, target);
        } else {
          entries[i] = parseClassicalLine(item.value, item.lineNumber, target);
        }
      }
      return finalizeResult('clash-yaml', behavior, entries, target);
    }
  }

  const lines = cleanText.split(/\r?\n/);

  // Explicit DOMAIN-SET or text with behavior: 'domain'
  if (options.format === 'domain-set' || (options.format === 'text' && options.behavior === 'domain')) {
    const entries: ParsedRuleLine[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentOrBlank(trimmed)) continue;
      entries.push(parseDomainSetItem(trimmed, i + 1, target));
    }
    return finalizeResult('domain-set', 'domain', entries, target);
  }

  // Explicit text with behavior: 'ipcidr'
  if (options.format === 'text' && options.behavior === 'ipcidr') {
    const entries: ParsedRuleLine[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentOrBlank(trimmed)) continue;
      entries.push(parseIpCidrItem(trimmed, i + 1, target));
    }
    return finalizeResult('ipcidr', 'ipcidr', entries, target);
  }

  // Auto-detect DOMAIN-SET vs IP-CIDR vs Classical text
  let nonCommentSeen = 0;
  let hasCommaLine = false;
  let allCidr = true;
  let allBareDomain = true;

  for (let i = 0; i < lines.length && nonCommentSeen < 30; i += 1) {
    const trimmed = lines[i].trim();
    if (isCommentOrBlank(trimmed)) continue;
    nonCommentSeen += 1;
    if (trimmed.includes(',')) {
      hasCommaLine = true;
      allCidr = false;
      allBareDomain = false;
      break;
    }
    const isCidr = isValidIpv4Cidr(trimmed) || isValidIpv6Cidr(trimmed);
    if (!isCidr) allCidr = false;
    if (isCidr) allBareDomain = false;
  }

  if (!hasCommaLine && nonCommentSeen > 0 && allCidr) {
    const entries: ParsedRuleLine[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentOrBlank(trimmed)) continue;
      entries.push(parseIpCidrItem(trimmed, i + 1, target));
    }
    return finalizeResult('ipcidr', 'ipcidr', entries, target);
  }

  if (!hasCommaLine && nonCommentSeen > 0 && allBareDomain) {
    const entries: ParsedRuleLine[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentOrBlank(trimmed)) continue;
      entries.push(parseDomainSetItem(trimmed, i + 1, target));
    }
    return finalizeResult('domain-set', 'domain', entries, target);
  }

  // Classical text (default)
  const entries: ParsedRuleLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isCommentOrBlank(trimmed)) continue;
    entries.push(parseClassicalLine(trimmed, i + 1, target));
  }
  return finalizeResult('classical', 'classical', entries, target);
}
