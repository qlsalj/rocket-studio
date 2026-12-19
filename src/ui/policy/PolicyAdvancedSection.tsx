import { HealthCheckFields } from './HealthCheckFields';
import type { PolicyFieldsProps } from './PolicyInspector';

export function PolicyAdvancedSection({ policy, update }: PolicyFieldsProps) {
  if (policy.type !== 'select') return null;
  return (
    <details className="policy-section">
      <summary className="cursor-pointer font-medium">高级</summary>
      <HealthCheckFields policy={policy} update={update} />
    </details>
  );
}
