import { BUILTIN_POLICY_SET } from '../shadowrocket-spec';
import type { BuiltinExitName } from './types';

// These are input aliases, not additional keywords in the exported config.
const aliases = new Map<string, BuiltinExitName>([
  ['DIRECT', 'DIRECT'], ['直连', 'DIRECT'],
  ['REJECT', 'REJECT'], ['拒绝', 'REJECT'], ['拦截', 'REJECT'],
  ['PROXY', 'PROXY'], ['代理', 'PROXY'],
]);

export function builtinExitName(name: string): BuiltinExitName | undefined {
  return aliases.get(name.trim().toUpperCase());
}

export function exitNameWarning(name: string): string | undefined {
  const upper = name.trim().toUpperCase();
  const builtin = builtinExitName(upper) ?? (BUILTIN_POLICY_SET.has(upper) ? upper : undefined);
  if (!builtin) return;
  const suggestion = builtin === 'PROXY' ? '海外代理' : builtin === 'DIRECT' ? '国内直连' : '广告拦截';
  return `「${name.trim()}」与内置出口 ${builtin} 同名，请改用「${suggestion}」等其他名称。`;
}
