import { useState } from 'react';
import { MIN_INTERVAL, MIN_TIMEOUT, validProbeAddress } from '@shared/model/healthCheck';
import type { HealthCheck } from '@shared/model/types';
import type { PolicyFieldsProps } from './PolicyInspector';

const numericFields = [
  ['intervalSec', '间隔（秒）', MIN_INTERVAL],
  ['timeoutMs', '超时（毫秒）', MIN_TIMEOUT],
  ['toleranceMs', '容差（毫秒）', 0],
] as const;

export function HealthCheckFields({ policy, update }: PolicyFieldsProps) {
  const check = policy.healthCheck;
  const change = (patch: Partial<HealthCheck>) => update({ healthCheck: { ...check, ...patch } });
  // Allow clearing the input and entering the first digit without saving a
  // malformed address, resetting the default, or clamping while typing.
  const [invalid, setInvalid] = useState<{ key: keyof HealthCheck; value: string; reason: string }>();
  const revert = () => setInvalid(undefined);
  return (
    <fieldset className="mt-2 space-y-2">
      <legend className="font-medium">连接检测</legend>
      <label className="block">
        检测地址
        <input
          className="policy-input mt-1"
          type="url"
          aria-invalid={invalid?.key === 'url'}
          value={invalid?.key === 'url' ? invalid.value : check.url}
          onBlur={revert}
          onChange={e => {
            const value = e.target.value;
            if (!validProbeAddress(value.trim())) {
              setInvalid({ key: 'url', value, reason: '请输入有效的 HTTP 或 HTTPS 地址，不要包含账号、密码或逗号。' });
              return;
            }
            revert();
            change({ url: value.trim() });
          }}
        />
      </label>
      <div className="flex gap-2">
        {numericFields.map(([key, label, min]) => key === 'toleranceMs' && policy.type !== 'url-test' ? null : (
          <label key={key} className="min-w-0 flex-1">
            {label}
            <input
              className="policy-input mt-1"
              type="number"
              min={min}
              step={1}
              aria-invalid={invalid?.key === key}
              value={invalid?.key === key ? invalid.value : check[key]}
              onBlur={revert}
              onChange={e => {
                const value = e.target.valueAsNumber;
                if (!Number.isSafeInteger(value) || value < min) {
                  setInvalid({ key, value: e.target.value, reason: label + '须为不小于 ' + min + ' 的整数。' });
                  return;
                }
                revert();
                change({ [key]: value });
              }}
            />
          </label>
        ))}
      </div>
      {invalid && <p role="alert" className="text-[var(--danger)]">{invalid.reason}此值尚未保存。</p>}
      <p className="leading-5 text-[var(--text-muted)]">
        {check.intervalSec > 0 ? '每 ' + check.intervalSec + ' 秒检测一次。' : '未启用定时检测。'}
        {policy.type === 'fallback' && '前面的线路恢复后，客户端在检测到可用时优先切回。'}
        {policy.type === 'url-test' && '容差越大，越不容易因延迟小幅变化而切换线路。'}
        {check.timeoutMs % 1000 !== 0 && 'Shadowrocket 导出时超时向上取整为 ' + Math.ceil(check.timeoutMs / 1000) + ' 秒。'}
        {policy.members.some(m => m.kind === 'filter') && 'Mihomo 中，订阅引入的节点按订阅的检测设置运行。'}
      </p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={check.lazy} onChange={(e) => change({ lazy: e.target.checked })} />
        仅在使用时检测（Mihomo）
      </label>
    </fieldset>
  );
}
