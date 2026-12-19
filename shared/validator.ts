import {
  ALLOWED_GENERAL_KEYS,
  ALLOWED_PROXY_GROUP_PARAMS,
  ALLOWED_SECTIONS,
  BUILTIN_POLICY_SET,
  compileShadowrocketRegex,
  DNS_SERVER_KEYS,
  GENERAL_BOOLEAN_KEYS,
  GENERAL_CIDR_LIST_KEYS,
  GEOSITE_TO_SHADOWROCKET_RULESET,
  hasBalancedRuleParens,
  isOverseasPublicDns,
  isValidDnsEndpoint,
  isValidDnsUrl,
  isValidDomain,
  isValidDomainWildcard,
  isValidHostValue,
  isValidHttpUrl,
  isValidIpv4,
  isValidIpv4Cidr,
  isValidIpv6,
  isValidIpv6Cidr,
  isValidPortOrRange,
  normalizeGitHubUrl,
  VALID_BLOCK_QUIC_SET,
  VALID_PROXY_GROUP_TYPE_SET,
  VALID_RULE_OPTIONS,
  VALID_RULE_TYPE_SET,
  VALID_URL_REWRITE_ACTIONS,
} from './shadowrocket-spec';
import type { ProxyGroup, ShadowrocketConfig, ValidationIssue } from './types';

// A fallback can expose a lookup even if the primary resolver uses HTTPS.
// Treat missing, invalid and nonstandard endpoints as unknown, not as proof of encryption.
function dnsTransport(config: ShadowrocketConfig): 'risk' | 'encrypted' | 'unknown' {
  let primary = false;
  let unknown = false;
  const endpoints: string[] = [];
  for (const { key, value, enabled } of config.general) {
    if (!enabled) continue;
    const name = key.trim().toLowerCase();
    if (name === 'dns-direct-system' || name === 'dns-fallback-system') {
      if (/^true$/i.test(value.trim())) return 'risk';
      if (!/^false$/i.test(value.trim())) unknown = true;
    }
    if (!DNS_SERVER_KEYS.has(name)) continue;
    if (name === 'dns-server') primary = true;
    endpoints.push(...value.split(',').map(item => item.trim()));
  }
  for (const host of config.hosts) {
    if (!host.enabled) continue;
    const value = host.value.trim();
    if (/^system$/i.test(value)) return 'risk';
    if (/^server:/i.test(value)) endpoints.push(value.slice(7).trim());
  }
  for (const endpoint of endpoints) {
    if (isValidDnsUrl(endpoint) && !/\s/.test(endpoint)) continue;
    const address = endpoint.replace(/^udp:\/\//i, '');
    if (/^system$/i.test(endpoint) || isValidIpv4(address) || isValidIpv6(address) ||
        (/:0*53$/.test(address) && isValidDnsEndpoint(address, false))) return 'risk';
    unknown = true;
  }
  return primary && !unknown ? 'encrypted' : 'unknown';
}

function detectGroupCycles(groups: ProxyGroup[]): string[][] {
  const enabledGroups = groups.filter((g) => g.enabled);
  const byUpper = new Map<string, ProxyGroup>();
  for (const g of enabledGroups) {
    byUpper.set(g.name.trim().toUpperCase(), g);
  }

  const visited = new Set<string>();
  const stack = new Set<string>();
  const path: string[] = [];
  const cycles: string[][] = [];

  const dfs = (key: string) => {
    visited.add(key);
    stack.add(key);
    const g = byUpper.get(key);
    if (g) {
      path.push(g.name.trim());
      for (const m of g.members) {
        const mUpper = m.trim().toUpperCase();
        if (!byUpper.has(mUpper)) continue;
        if (!visited.has(mUpper)) {
          dfs(mUpper);
        } else if (stack.has(mUpper)) {
          const cycleStart = path.findIndex((n) => n.toUpperCase() === mUpper);
          if (cycleStart >= 0) {
            cycles.push([...path.slice(cycleStart), byUpper.get(mUpper)!.name.trim()]);
          }
        }
      }
      path.pop();
    }
    stack.delete(key);
  };

  for (const key of byUpper.keys()) {
    if (!visited.has(key)) dfs(key);
  }
  return cycles;
}

export function validateShadowrocketConfig(config: ShadowrocketConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  let seq = 1;
  const push = (issue: Omit<ValidationIssue, 'id'>) => {
    issues.push({ ...issue, id: `v_${seq++}` });
  };

  // --- 0. [Section] Strict Whitelist Check ---
  for (const sec of config.extraSections || []) {
    const norm = sec.name.trim().toLowerCase();
    if (!ALLOWED_SECTIONS.has(norm)) {
      let hint = '请移除或更正为 Shadowrocket 官方段名（[General] / [Proxy Group] / [Rule] / [Host] / [URL Rewrite] / [Header Rewrite] / [MITM] / [Script]）';
      if (norm === 'rules') hint = '疑似拼写错误：Shadowrocket 使用单数 [Rule]，而非 [Rules]';
      else if (norm === 'proxygroup' || norm === 'proxy groups' || norm === 'proxy-groups') {
        hint = '疑似拼写错误：Shadowrocket 使用 [Proxy Group]（单数且中间有空格）';
      } else if (norm === 'proxies' || norm === 'rule-providers' || norm === 'proxy-providers') {
        hint = '这是 Clash/Mihomo 配置段，Shadowrocket 无法识别';
      }
      push({
        severity: 'error',
        section: 'Structure',
        code: 'UNKNOWN_SECTION',
        message: `小火箭无法识别 [${sec.name}]，会忽略这一整段设置。请检查段名。`,
        suggestion: hint,
      });
    }
  }

  // --- 1. [General] Strict Whitelist & Format Checks ---
  const seenGeneralKeys = new Set<string>();
  for (const entry of config.general) {
    if (!entry.enabled) continue;
    const keyLower = entry.key.trim().toLowerCase();
    if (!keyLower) {
      push({
        severity: 'error',
        section: 'General',
        targetId: entry.id,
        code: 'EMPTY_GENERAL_KEY',
        message: '[General] 存在空键名配置行',
      });
      continue;
    }

    if (!ALLOWED_GENERAL_KEYS.has(keyLower)) {
      push({
        severity: 'error',
        section: 'General',
        targetId: entry.id,
        code: 'UNKNOWN_GENERAL_KEY',
        message: `小火箭可能忽略 [General] 中的「${entry.key}」，请检查参数名称。`,
        suggestion: '请检查是否混入了 Clash/Surge 专有参数（如 enhanced-mode / fake-ip-range）或键名拼写错误',
      });
    }

    if (seenGeneralKeys.has(keyLower)) {
      push({
        severity: 'warning',
        section: 'General',
        targetId: entry.id,
        code: 'DUPLICATE_GENERAL_KEY',
        message: `[General] 中重复设置了「${entry.key}」，最后一个值会生效。`,
      });
    }
    seenGeneralKeys.add(keyLower);

    if (GENERAL_BOOLEAN_KEYS.has(keyLower)) {
      const val = entry.value.trim();
      if (val !== 'true' && val !== 'false') {
        const canFix = val.toLowerCase() === 'true' || val.toLowerCase() === 'false';
        push({
          severity: 'error',
          section: 'General',
          targetId: entry.id,
          code: 'INVALID_GENERAL_BOOL',
          message: `[General] "${entry.key}" 必须为小写 true 或 false，当前值: "${val}"`,
          suggestion: 'Shadowrocket 严格区分布尔值大小写',
          quickFix: canFix
            ? {
                label: `改为 ${val.toLowerCase()}`,
                actionType: 'FIX_BOOL_LOWERCASE',
                payload: { entryId: entry.id, value: val.toLowerCase() },
              }
            : undefined,
        });
      }
    }

    if (keyLower === 'block-quic') {
      const val = entry.value.trim();
      if (!VALID_BLOCK_QUIC_SET.has(val)) {
        push({
          severity: 'error',
          section: 'General',
          targetId: entry.id,
          code: 'INVALID_BLOCK_QUIC',
          message: `[General] block-quic 值 "${val}" 非法 —— 仅允许 all-proxy / all / always-allow`,
          suggestion: 'Shadowrocket 不存在 none 选项；需要放行 QUIC 请用 always-allow，仅阻断代理流量请用 all-proxy',
          quickFix: {
            label: '改为 all-proxy',
            actionType: 'FIX_BLOCK_QUIC',
            payload: { entryId: entry.id, value: 'all-proxy' },
          },
        });
      }
    }

    if (DNS_SERVER_KEYS.has(keyLower)) {
      const rawItems = entry.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      if (rawItems.length === 0) {
        push({
          severity: 'error',
          section: 'General',
          targetId: entry.id,
          code: 'INVALID_DNS_SERVER',
          message: `[General] ${entry.key} 不能为空`,
        });
      } else {
        for (const item of rawItems) {
          if (item.includes('#')) {
            push({
              severity: 'error',
              section: 'General',
              targetId: entry.id,
              code: 'DNS_SUFFIX_NOT_SUPPORTED',
              message: `[General] ${entry.key} 包含非法后缀 "${item}" —— Shadowrocket 不支持 #proxy / #direct 等后缀`,
              suggestion: '去掉 # 后缀；如需区分直连与代理 DNS，请分别使用 direct-dns-server 和 dns-server',
              quickFix: {
                label: '一键去掉 # 后缀',
                actionType: 'STRIP_DNS_SUFFIX',
                payload: { entryId: entry.id },
              },
            });
            continue;
          }

          if (!isValidDnsEndpoint(item, true)) {
            push({
              severity: 'error',
              section: 'General',
              targetId: entry.id,
              code: 'INVALID_DNS_SERVER',
              message: `[General] ${entry.key} 包含非法 DNS 地址 "${item}"`,
              suggestion: '仅允许 system、合法 IPv4/IPv6、https:// (DoH)、tls:// (DoT)、quic:// (DoQ)',
            });
            continue;
          }

          if (isOverseasPublicDns(item)) {
            push({
              severity: 'warning',
              section: 'General',
              targetId: entry.id,
              code: 'OVERSEAS_DNS_TIMEOUT_RISK',
              message: `[General] ${entry.key} 使用了海外公共 DNS "${item}"，国内直连请求可能出现解析超时、高延迟或 CDN 调度绕路`,
              suggestion: '建议改用国内公共 DNS（如 223.5.5.5、114.114.114.114 或国内 DoH https://doh.pub/dns-query）',
            });
          }
        }
      }
    }

    if (keyLower === 'dns-direct-system' && entry.value.trim() === 'true') {
      push({
        severity: 'info',
        section: 'General',
        targetId: entry.id,
        code: 'DNS_DIRECT_SYSTEM_LEAK_NOTE',
        message: '直连时可能使用当前网络的系统 DNS，查询的域名可能泄露。',
        suggestion: '如需加密查询，可关闭直连使用系统 DNS，并配置加密的直连 DNS。',
      });
    }

    if (keyLower === 'udp-policy-not-supported-behaviour') {
      const v = entry.value.trim().toUpperCase();
      if (v !== 'REJECT' && v !== 'DIRECT') {
        push({
          severity: 'error',
          section: 'General',
          targetId: entry.id,
          code: 'INVALID_UDP_BEHAVIOUR',
          message: `udp-policy-not-supported-behaviour 仅支持 REJECT 或 DIRECT，当前值: "${entry.value}"`,
        });
      }
    }

    if (GENERAL_CIDR_LIST_KEYS.has(keyLower) && entry.value.trim()) {
      const items = entry.value.split(',').map((s) => s.trim()).filter(Boolean);
      for (const item of items) {
        if (!isValidIpv4Cidr(item) && !isValidIpv6Cidr(item)) {
          push({
            severity: 'error',
            section: 'General',
            targetId: entry.id,
            code: 'INVALID_GENERAL_CIDR',
            message: `[General] ${entry.key} 包含非法 CIDR 网段: "${item}"`,
            suggestion: '必须是合法的 IPv4/IPv6 CIDR 格式（如 192.168.0.0/16 或 fc00::/7）',
          });
        }
      }
    }
  }

  // --- 2. [Proxy Group] Strict Whitelist & Checks ---
  const enabledGroups = config.proxyGroups.filter((g) => g.enabled);
  const groupNameUpperSet = new Set<string>();

  for (const g of enabledGroups) {
    const nameTrim = g.name.trim();
    if (!nameTrim) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'EMPTY_GROUP_NAME',
        message: '请为未命名的策略组填写名称。',
      });
      continue;
    }

    const u = nameTrim.toUpperCase();
    if (BUILTIN_POLICY_SET.has(u)) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'RESERVED_GROUP_NAME',
        message: `策略组「${nameTrim}」与小火箭内置策略重名，请更换组名。`,
      });
    }
    if (groupNameUpperSet.has(u)) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'DUPLICATE_GROUP_NAME',
        message: `存在重名策略组 "${nameTrim}"（Shadowrocket 策略名不区分大小写）`,
      });
    }
    groupNameUpperSet.add(u);

    if (/[=,\r\n]/.test(nameTrim)) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'INVALID_GROUP_NAME_CHARS',
        message: `策略组名称 "${nameTrim}" 包含 "="、"," 或换行，会破坏 [Proxy Group] 行结构`,
      });
    }

    for (const m of g.members) {
      if (/[,\r\n]/.test(m)) {
        push({
          severity: 'error',
          section: 'Proxy Group',
          targetId: g.id,
          code: 'INVALID_MEMBER_NAME',
          message: `策略组 "${nameTrim}" 的成员 "${m.replace(/[\r\n]+/g, '⏎')}" 包含 "," 或换行，导出后会被拆成多个成员或注入额外配置行`,
          suggestion: '请重命名该节点 / 成员，去掉逗号和换行',
        });
      }
    }

    if (!VALID_PROXY_GROUP_TYPE_SET.has(g.type)) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'INVALID_GROUP_TYPE',
        message: `策略组 "${nameTrim}" 使用了 Shadowrocket 不支持的类型 "${g.type}"`,
        suggestion: 'Shadowrocket 仅支持: select, url-test, fallback, load-balance, random',
      });
    }

    // Strict parameter whitelist check on extraParams
    for (const paramKey of Object.keys(g.extraParams || {})) {
      const kLower = paramKey.trim().toLowerCase();
      if (!ALLOWED_PROXY_GROUP_PARAMS.has(kLower)) {
        push({
          severity: 'error',
          section: 'Proxy Group',
          targetId: g.id,
          code: 'UNKNOWN_PROXY_GROUP_PARAM',
          message: `策略组 "${nameTrim}" 包含不支持的参数 "${paramKey}" —— 不在 Shadowrocket 公开参数白名单中`,
          suggestion:
            '仅允许: url, interval, timeout, tolerance, policy-regex-filter, policy-path, use, policy-select-name, update-interval, hidden, no-alert, icon, img-url, include-other-group, evaluate-before-use',
        });
      }
    }

    const hasContent =
      g.members.length > 0 ||
      Boolean(g.policyRegexFilter && g.policyRegexFilter.trim()) ||
      Boolean(g.policyPath && g.policyPath.trim()) ||
      Boolean(g.extraParams?.['include-other-group']);
    if (!hasContent) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'EMPTY_GROUP',
        message: `策略组「${nameTrim}」没有成员。请添加节点、其他策略组，或设置订阅筛选条件。`,
      });
    }

    if (g.policyRegexFilter && g.policyRegexFilter.trim()) {
      try {
        compileShadowrocketRegex(g.policyRegexFilter);
      } catch (err) {
        push({
          severity: 'error',
          section: 'Proxy Group',
          targetId: g.id,
          code: 'INVALID_REGEX',
          message: `策略组「${nameTrim}」的节点筛选表达式有误。${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    }

    if (g.policyPath && g.policyPath.trim() && !isValidHttpUrl(g.policyPath)) {
      push({
        severity: 'error',
        section: 'Proxy Group',
        targetId: g.id,
        code: 'INVALID_POLICY_PATH_URL',
        message: `请为策略组「${nameTrim}」填写以 http:// 或 https:// 开头的订阅链接。`,
      });
    }

    if (['url-test', 'fallback', 'load-balance'].includes(g.type)) {
      if (g.url && !isValidHttpUrl(g.url)) {
        push({
          severity: 'error',
          section: 'Proxy Group',
          targetId: g.id,
          code: 'INVALID_TEST_URL',
          message: `策略组「${nameTrim}」的测试网址格式有误，请检查链接。`,
        });
      }
      if (g.interval !== undefined && (Number.isNaN(g.interval) || g.interval < 10)) {
        push({
          severity: 'warning',
          section: 'Proxy Group',
          targetId: g.id,
          code: 'INVALID_INTERVAL',
          message: `请将策略组「${nameTrim}」的检测间隔设为 10 秒或更长，并填写整数。`,
        });
      }
    }
  }

  // Cycle detection
  const cycles = detectGroupCycles(config.proxyGroups);
  for (const cycle of cycles) {
    push({
      severity: 'error',
      section: 'Proxy Group',
      code: 'GROUP_CYCLE',
      message: `以下策略组形成了循环，请断开其中一处连接。${cycle.join(' → ')}`,
      suggestion: '循环引用会导致 Shadowrocket 路由死循环或配置加载失败，请移除环路成员',
    });
  }

  // Build complete valid target policy set (case-insensitive per Shadowrocket behavior)
  const validTargetsUpper = new Set<string>([
    ...BUILTIN_POLICY_SET,
    ...groupNameUpperSet,
    ...config.nodePool.map((n) => n.name.trim().toUpperCase()),
  ]);
  for (const g of enabledGroups) {
    for (const m of g.members) {
      validTargetsUpper.add(m.trim().toUpperCase());
    }
  }

  // --- 3. [Rule] Strict Checks ---
  const dns = dnsTransport(config);
  const enabledRules = config.rules.filter((r) => r.enabled);
  const seenRuleFingerprints = new Map<string, string>();
  const finalRuleIndices: number[] = [];

  enabledRules.forEach((rule, idx) => {
    const typeUpper = rule.type.trim().toUpperCase();
    const policyTrim = rule.policy.trim();
    const valTrim = rule.value.trim();

    if (typeUpper === 'MATCH') {
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'CLASH_MATCH_SYNTAX',
        message: `规则 #${idx + 1} 使用了 Clash/Mihomo 的 MATCH 语法，Shadowrocket 必须使用 FINAL`,
        suggestion: `应改为: FINAL,${policyTrim || 'PROXY'}`,
        quickFix: {
          label: '转换为 FINAL',
          actionType: 'FIX_MATCH_TO_FINAL',
          payload: { ruleId: rule.id },
        },
      });
      return;
    }

    if (typeUpper === 'GEOSITE') {
      const mapping = GEOSITE_TO_SHADOWROCKET_RULESET[valTrim.toLowerCase()];
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'CLASH_GEOSITE_SYNTAX',
        message: `规则 #${idx + 1} 使用了 GEOSITE,${valTrim} —— Shadowrocket 原生不支持 GEOSITE 语法`,
        suggestion: mapping
          ? `可一键替换为等效的 GitHub RULE-SET (${mapping.label})`
          : '请替换为 GitHub RULE-SET (.list) 或具体的 DOMAIN-SUFFIX 规则',
        quickFix: mapping
          ? {
              label: `转为 RULE-SET (${mapping.label})`,
              actionType: 'FIX_GEOSITE_TO_RULESET',
              payload: { ruleId: rule.id, url: mapping.url },
            }
          : undefined,
      });
      return;
    }

    if (typeUpper === 'PROCESS-NAME' || typeUpper === 'PROCESS-PATH') {
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'IOS_UNSUPPORTED_PROCESS_RULE',
        message: `规则 #${idx + 1} 使用了 ${typeUpper} —— iOS Shadowrocket 沙盒不支持按进程名分流`,
        suggestion: '请改用 DOMAIN-SUFFIX / USER-AGENT / RULE-SET 替代',
      });
      return;
    }

    if (!VALID_RULE_TYPE_SET.has(typeUpper)) {
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'UNSUPPORTED_RULE_TYPE',
        message: `规则 #${idx + 1} 的类型 "${rule.type}" 不是 Shadowrocket 支持的合法规则类型`,
      });
      return;
    }

    // Target policy validation
    if (!policyTrim) {
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'MISSING_POLICY',
        message: `规则 #${idx + 1} 缺少目标策略（如 PROXY / DIRECT / REJECT 或策略组名）`,
        quickFix: {
          label: '设为 PROXY',
          actionType: 'SET_POLICY_PROXY',
          payload: { ruleId: rule.id },
        },
      });
    } else if (!validTargetsUpper.has(policyTrim.toUpperCase())) {
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'DANGLING_POLICY',
        message: `规则 #${idx + 1} 找不到出口「${policyTrim}」，请重新选择节点或策略组。`,
        suggestion: '请新建同名策略组，或将该规则重新指向现有策略/内置策略',
        quickFix: {
          label: '改为 PROXY',
          actionType: 'SET_POLICY_PROXY',
          payload: { ruleId: rule.id },
        },
      });
    }

    // FINAL checks
    if (typeUpper === 'FINAL') {
      finalRuleIndices.push(idx);
      if (idx !== enabledRules.length - 1) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'FINAL_NOT_LAST',
          message: `默认出口（FINAL）排在第 ${idx + 1} 条，后面 ${enabledRules.length - 1 - idx} 条规则不会生效。请将 FINAL 移到最后。`,
          suggestion: 'FINAL 必须位于 [Rule] 的最后一行',
          quickFix: {
            label: '移至末尾',
            actionType: 'MOVE_FINAL_TO_END',
            payload: { ruleId: rule.id },
          },
        });
      }
      return;
    }

    // Non-FINAL rules require value
    if (!valTrim) {
      push({
        severity: 'error',
        section: 'Rule',
        targetId: rule.id,
        code: 'EMPTY_RULE_VALUE',
        message: `规则 #${idx + 1} (${typeUpper}) 缺少匹配值`,
      });
      return;
    }

    // Duplicate rule check
    const fingerprint = `${typeUpper}::${valTrim.toLowerCase()}`;
    if (seenRuleFingerprints.has(fingerprint)) {
      push({
        severity: 'warning',
        section: 'Rule',
        targetId: rule.id,
        code: 'DUPLICATE_RULE',
        message: `规则 #${idx + 1} (${typeUpper},${valTrim}) 与上方规则重复，流量会先匹配上方规则。`,
        quickFix: {
          label: '删除重复规则',
          actionType: 'REMOVE_DUPLICATE_RULE',
          payload: { ruleId: rule.id },
        },
      });
    } else {
      seenRuleFingerprints.set(fingerprint, rule.id);
    }

    const hasNoResolve = rule.options.some((o) => o.toLowerCase() === 'no-resolve');

    // Value syntax validation per type
    if (typeUpper === 'DOMAIN' || typeUpper === 'DOMAIN-SUFFIX') {
      if (!isValidDomain(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_DOMAIN',
          message: `规则 #${idx + 1} 的域名 "${valTrim}" 格式非法（不能包含协议头、路径或空格）`,
        });
      }
    } else if (typeUpper === 'DOMAIN-WILDCARD') {
      if (!isValidDomainWildcard(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_DOMAIN',
          message: `规则 #${idx + 1} 的通配域名 "${valTrim}" 格式非法（不能包含协议头、路径或空格）`,
        });
      }
    } else if (typeUpper === 'RULE-SET' || typeUpper === 'DOMAIN-SET') {
      const { normalized, converted } = normalizeGitHubUrl(valTrim);
      if (converted) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'GITHUB_BLOB_URL',
          message: `规则 #${idx + 1} 使用了 GitHub 网页地址。请复制规则集的原始文件链接（Raw）。`,
          suggestion: `应使用 raw 直链: ${normalized}`,
          quickFix: {
            label: '一键转为 Raw 直链',
            actionType: 'FIX_GITHUB_BLOB_URL',
            payload: { ruleId: rule.id, url: normalized },
          },
        });
      } else if (!isValidHttpUrl(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_RULESET_URL',
          message: `规则 #${idx + 1} (${typeUpper}) 的地址 "${valTrim}" 不是合法的 HTTP(S) URL`,
        });
      } else if (/\.ya?ml$/i.test(new URL(valTrim).pathname)) {
        push({
          severity: 'warning',
          section: 'Rule',
          targetId: rule.id,
          code: 'RULESET_YAML_WARNING',
          message: `规则 #${idx + 1} 使用了 YAML 规则集。请为小火箭选择 .list 纯文本规则集。`,
          suggestion: '请在「GitHub 规则集检测」中检查格式，或改用 blackmatrix7/Shadowrocket .list 链接',
        });
      }
    } else if (typeUpper === 'IP-CIDR') {
      if (!isValidIpv4Cidr(valTrim) && !isValidIpv6Cidr(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_CIDR',
          message: `规则 #${idx + 1} 的 IP-CIDR "${valTrim}" 格式非法（必须带掩码，如 192.168.0.0/16）`,
        });
      }
      if (!hasNoResolve) {
        push({
          severity: 'warning',
          section: 'Rule',
          targetId: rule.id,
          code: 'IP_RULE_MISSING_NO_RESOLVE',
          message: `规则 #${idx + 1} (IP-CIDR,${valTrim}) 未附加 no-resolve，域名流量经过时会触发本地 DNS 解析（可能造成 DNS 泄露与延迟）`,
          quickFix: {
            label: '添加 no-resolve',
            actionType: 'ADD_NO_RESOLVE',
            payload: { ruleId: rule.id },
          },
        });
      }
    } else if (typeUpper === 'IP-CIDR6') {
      if (!isValidIpv6Cidr(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_CIDR6',
          message: `规则 #${idx + 1} 的 IP-CIDR6 "${valTrim}" 不是合法的 IPv6 CIDR`,
        });
      }
      if (!hasNoResolve) {
        push({
          severity: 'warning',
          section: 'Rule',
          targetId: rule.id,
          code: 'IP_RULE_MISSING_NO_RESOLVE',
          message: `规则 #${idx + 1} (IP-CIDR6) 建议附加 no-resolve 防止本地 DNS 解析`,
          quickFix: {
            label: '添加 no-resolve',
            actionType: 'ADD_NO_RESOLVE',
            payload: { ruleId: rule.id },
          },
        });
      }
    } else if (typeUpper === 'IP-ASN') {
      if (!/^\d+$/.test(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_ASN',
          message: `规则 #${idx + 1} 的 IP-ASN "${valTrim}" 必须为纯数字 ASN 编号`,
        });
      }
      if (!hasNoResolve) {
        push({
          severity: 'warning',
          section: 'Rule',
          targetId: rule.id,
          code: 'IP_ASN_MISSING_NO_RESOLVE',
          message: `规则 #${idx + 1} (IP-ASN,${valTrim}) 未附加 no-resolve，未命中上方规则的域名会触发本地 DNS 解析导致泄露`,
          quickFix: {
            label: '添加 no-resolve',
            actionType: 'ADD_NO_RESOLVE',
            payload: { ruleId: rule.id },
          },
        });
      }
    } else if (typeUpper === 'GEOIP') {
      if (!/^([A-Za-z]{2}|PRIVATE|LAN)$/i.test(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_GEOIP',
          message: `规则 #${idx + 1} 的 GEOIP 代码 "${valTrim}" 应为 2 位 ISO 国家/地区代码（如 CN、US、HK）`,
        });
      }
      if (!hasNoResolve) {
        const cn = valTrim.toUpperCase() === 'CN';
        const purpose = cn ? '判断是否为国内 IP' : '判断 IP 是否属于指定地区';
        const lookup = dns === 'encrypted'
          ? `未收录的域名会先解析一次 DNS（已加密），用于${purpose}。`
          : `未收录的域名会先解析一次 DNS，用于${purpose}。` + (dns === 'risk'
            ? '配置中包含系统或明文 DNS，查询的域名可能泄露。'
            : '无法确认 DNS 查询是否加密。');
        const tradeoff = cn && policyTrim.toUpperCase() === 'DIRECT'
          ? '不加 no-resolve 可让名单外的国内网站直连。加上可跳过这次查询，但这些网站可能改走代理。'
          : '不加 no-resolve 可根据解析结果分流。加上可跳过这次查询，但没有 IP 的域名将继续匹配后续规则。';
        push({
          severity: dns === 'risk' ? 'warning' : 'info',
          section: 'Rule',
          targetId: rule.id,
          code: 'GEOIP_MISSING_NO_RESOLVE',
          message: lookup + tradeoff,
          suggestion: tradeoff,
          quickFix: {
            label: '添加 no-resolve',
            actionType: 'ADD_NO_RESOLVE',
            payload: { ruleId: rule.id },
          },
        });
      }
    } else if (typeUpper === 'DEST-PORT' || typeUpper === 'DST-PORT' || typeUpper === 'IN-PORT') {
      if (!isValidPortOrRange(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_PORT',
          message: `规则 #${idx + 1} (${typeUpper}) 的端口 "${valTrim}" 格式非法（应为 1-65535 或起止区间）`,
        });
      }
    } else if (typeUpper === 'SRC-IP') {
      if (!isValidIpv4(valTrim) && !isValidIpv4Cidr(valTrim) && !isValidIpv6(valTrim) && !isValidIpv6Cidr(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_SRC_IP',
          message: `规则 #${idx + 1} 的 SRC-IP "${valTrim}" 不是有效的 IP 或 CIDR`,
        });
      }
    } else if (typeUpper === 'URL-REGEX') {
      try {
        compileShadowrocketRegex(valTrim);
      } catch {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_URL_REGEX',
          message: `规则 #${idx + 1} 的 URL-REGEX 正则表达式无效`,
        });
      }
    } else if (typeUpper === 'PROTOCOL') {
      if (!/^(TCP|UDP|HTTP|HTTPS|DOH|DOH3|DOT|DOQ)$/i.test(valTrim)) {
        push({
          severity: 'warning',
          section: 'Rule',
          targetId: rule.id,
          code: 'UNKNOWN_PROTOCOL',
          message: `规则 #${idx + 1} 的 PROTOCOL "${valTrim}" 不在常见协议列表 (TCP/UDP/HTTP/HTTPS/DOH/DOT) 中`,
        });
      }
    } else if (typeUpper === 'AND' || typeUpper === 'OR' || typeUpper === 'NOT') {
      if (!hasBalancedRuleParens(valTrim)) {
        push({
          severity: 'error',
          section: 'Rule',
          targetId: rule.id,
          code: 'INVALID_COMPOSITE_RULE_PARENS',
          message: `规则 #${idx + 1} (${typeUpper}) 括号配对不完整或缺少嵌套子条件`,
          suggestion: `标准格式示例: ${typeUpper},((DOMAIN-SUFFIX,google.com),(DEST-PORT,443)),PROXY`,
        });
      }
    }

    // Check rule options
    for (const opt of rule.options) {
      const optLower = opt.toLowerCase();
      if (!VALID_RULE_OPTIONS.has(optLower) && !optLower.startsWith('update-interval=')) {
        push({
          severity: 'warning',
          section: 'Rule',
          targetId: rule.id,
          code: 'UNKNOWN_RULE_OPTION',
          message: `规则 #${idx + 1} 包含未知修饰参数 "${opt}"`,
        });
      }
    }
  });

  if (finalRuleIndices.length === 0) {
    push({
      severity: 'warning',
      section: 'Rule',
      code: 'MISSING_FINAL',
      message: '未设置默认出口（FINAL）。未匹配任何规则的流量将按小火箭的全局路由设置处理。',
      suggestion: '强烈建议在末尾添加 FINAL,PROXY 或指向默认兜底策略组',
      quickFix: {
        label: '在末尾添加 FINAL,PROXY',
        actionType: 'ADD_FINAL_RULE',
      },
    });
  } else if (finalRuleIndices.length > 1) {
    push({
      severity: 'error',
      section: 'Rule',
      code: 'DUPLICATE_FINAL',
      message: `配置了 ${finalRuleIndices.length} 个默认出口（FINAL），请只保留最后一条。`,
    });
  }

  // --- 4. [URL Rewrite] & [MITM] Cross-Check ---
  const mitmHostnameEntry = config.mitm.find(
    (m) => m.enabled && m.key.trim().toLowerCase() === 'hostname',
  );
  const mitmHostPatterns = (mitmHostnameEntry?.value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const rw of config.urlRewrites) {
    if (!rw.enabled) continue;
    try {
      compileShadowrocketRegex(rw.pattern);
    } catch {
      push({
        severity: 'error',
        section: 'URL Rewrite',
        targetId: rw.id,
        code: 'INVALID_REWRITE_REGEX',
        message: `[URL Rewrite] 正则无效: "${rw.pattern}"`,
      });
    }
    const actionBase = rw.action.trim().split(/\s+/)[0].toLowerCase();
    if (!VALID_URL_REWRITE_ACTIONS.has(actionBase)) {
      push({
        severity: 'warning',
        section: 'URL Rewrite',
        targetId: rw.id,
        code: 'UNKNOWN_REWRITE_ACTION',
        message: `[URL Rewrite] 动作 "${rw.action}" 不在标准 Shadowrocket Rewrite 类型中`,
      });
    }
    if (rw.pattern.includes('https') && mitmHostPatterns.length === 0) {
      push({
        severity: 'info',
        section: 'MITM',
        targetId: rw.id,
        code: 'HTTPS_REWRITE_WITHOUT_MITM',
        message: `[URL Rewrite] 包含 HTTPS 重写规则 (${rw.pattern})，但 [MITM] 未配置 hostname，HTTPS 重写仅在启用 MITM 并信任证书后生效`,
      });
    }
  }

  // --- 5. [Host] Strict Value Validation ---
  for (const h of config.hosts) {
    if (!h.enabled) continue;
    if (!h.domain.trim() || !h.value.trim()) {
      push({
        severity: 'error',
        section: 'Host',
        targetId: h.id,
        code: 'INCOMPLETE_HOST',
        message: `[Host] 存在不完整映射: "${h.domain} = ${h.value}"`,
      });
      continue;
    }
    if (!isValidHostValue(h.value)) {
      push({
        severity: 'error',
        section: 'Host',
        targetId: h.id,
        code: 'INVALID_HOST_VALUE',
        message: `[Host] "${h.domain}" 的目标值 "${h.value}" 非法`,
        suggestion: '右侧仅允许合法 IPv4/IPv6、逗号分隔多 IP、system 或 server:<合法IP/DoH/DoT/DoQ>',
      });
    }
  }

  return issues;
}
