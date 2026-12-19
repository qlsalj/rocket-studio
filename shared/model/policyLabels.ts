import type { PolicyType } from './types';

export const POLICY_TYPE_LABEL: Record<PolicyType, string> = {
  select: '手动选择',
  'url-test': '自动测速',
  fallback: '故障转移',
  'load-balance': '负载均衡',
  random: '随机选择',
};
