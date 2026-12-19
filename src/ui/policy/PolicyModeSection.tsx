import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import type { Policy, PolicyType } from '@shared/model/types';
import { HealthCheckFields } from './HealthCheckFields';
import type { PolicyFieldsProps } from './PolicyInspector';

export const POLICY_TYPE_OPTIONS: { value: PolicyType; label: string; hint: string }[] = [
  { value: 'select', label: POLICY_TYPE_LABEL['select'], hint: '默认首项，可手动切换。' },
  {
    value: 'fallback',
    label: POLICY_TYPE_LABEL['fallback'],
    hint: '首项主用，失败时按顺序切换。',
  },
  { value: 'url-test', label: POLICY_TYPE_LABEL['url-test'], hint: '定期测速，优先低延迟节点。' },
  { value: 'load-balance', label: POLICY_TYPE_LABEL['load-balance'], hint: '按所选方式分配连接。' },
];

const LB_STRATEGIES: {
  value: NonNullable<Policy['loadBalanceStrategy']>;
  label: string;
}[] = [
  { value: 'consistent-hashing', label: '同一域名优先使用同一线路' },
  { value: 'round-robin', label: '轮流使用各线路' },
  { value: 'sticky-sessions', label: '同一会话沿用原线路' },
];

export function PolicyModeSection({ policy, update }: PolicyFieldsProps) {
  const selected = POLICY_TYPE_OPTIONS.find((opt) => opt.value === policy.type);
  return (
    <section className="policy-section">
      <label className="block font-medium">
        选择方式
        <select
          className="policy-input mt-1.5"
          value={policy.type}
          onChange={(e) => update({ type: e.target.value as PolicyType })}
        >
          {!selected && <option value="random">{POLICY_TYPE_LABEL.random}</option>}
          {POLICY_TYPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
      <p className="text-[var(--text-muted)]">{selected?.hint ?? '随机分配到可用成员'}</p>
      {policy.type === 'load-balance' && (
        <label className="block">
          负载均衡策略（Mihomo）
          <select
            className="policy-input mt-1"
            value={policy.loadBalanceStrategy ?? 'consistent-hashing'}
            onChange={(e) => update({ loadBalanceStrategy: e.target.value as Policy['loadBalanceStrategy'] })}
          >
            {LB_STRATEGIES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {policy.type !== 'select' && policy.type !== 'random' &&
        <HealthCheckFields key={policy.id} policy={policy} update={update} />}
    </section>
  );
}
