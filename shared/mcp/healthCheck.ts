import { MIN_INTERVAL, MIN_TIMEOUT, validProbeAddress } from '../model/healthCheck';
import type { HealthCheck, PolicyType } from '../model/types';
import { ToolInputError } from './resolve';

export const probeProperties = {
  url: { type: 'string', description: 'HTTP(S) connectivity check address for fallback or url-test. Use a public URL without credentials.' },
  interval: { type: 'integer', minimum: MIN_INTERVAL, description: 'Check interval in seconds for fallback or url-test.' },
  timeout: { type: 'integer', minimum: MIN_TIMEOUT, description: 'Check timeout in milliseconds for fallback or url-test. Shadowrocket rounds up to whole seconds.' },
  tolerance: { type: 'integer', minimum: 0, description: 'Switching tolerance in milliseconds, url-test only.' },
};

export function probePatch(args: Record<string, unknown>, type: PolicyType): Partial<HealthCheck> | undefined {
  if (!Object.keys(probeProperties).some(key => args[key] !== undefined)) return;
  if (type !== 'url-test' && type !== 'fallback') {
    throw new ToolInputError('请将选择方式设为自动测速或故障转移，再设置连接检测。');
  }
  const patch: Partial<HealthCheck> = {};
  if (args.url !== undefined) {
    if (!validProbeAddress(args.url)) throw new ToolInputError('请输入有效的 HTTP 或 HTTPS 检测地址，不要包含账号、密码或逗号。');
    patch.url = args.url;
  }
  for (const [option, field, label] of [
    ['interval', 'intervalSec', '检测间隔（秒）'],
    ['timeout', 'timeoutMs', '超时（毫秒）'],
    ['tolerance', 'toleranceMs', '容差（毫秒）'],
  ] as const) {
    const value = args[option];
    if (value === undefined) continue;
    if (option === 'tolerance' && type !== 'url-test') throw new ToolInputError('只有自动测速线路可以设置容差。');
    const min = probeProperties[option].minimum;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
      throw new ToolInputError(label + '须为不小于 ' + min + ' 的整数。');
    }
    patch[field] = value;
  }
  return patch;
}
