import { Layers, Link2 } from 'lucide-react';
import type { Chain, Policy } from '@shared/model/types';
import { ExitRoutesBinder } from '../ExitControls';
import type { PolicyInspectorProps } from './PolicyInspector';

type Props = PolicyInspectorProps & { parents: Policy[]; chains: Chain[] };

export function PolicyConsumersSection({
  policy,
  parents,
  chains,
  project,
  onSelect,
  onChangeProject,
  onOpenRuleSetBrowser,
  onAddRoute,
  onSplitRoute,
}: Props) {
  return (
    <section className="policy-section">
      <h3 className="font-medium">谁在用它</h3>
      {parents.map((p) => (
        <button
          key={p.id}
          className="policy-btn w-full"
          onClick={() => onSelect({ kind: 'policy', id: p.id })}
        >
          <Layers size={14} />
          组合线路<span className="min-w-0 truncate text-[var(--text-primary)]">{p.name}</span>
        </button>
      ))}
      {chains.map((c) => (
        <button
          key={c.id}
          className="policy-btn w-full"
          onClick={() => onSelect({ kind: 'chain', id: c.id })}
        >
          <Link2 size={14} />
          线路前置<span className="min-w-0 truncate text-[var(--text-primary)]">{c.name}</span>
        </button>
      ))}
      <ExitRoutesBinder
        project={project}
        exitRef={{ kind: 'policy', policyId: policy.id }}
        exitLabel={policy.name}
        hideEmptyNotice={Boolean(parents.length || chains.length)}
        onSelect={onSelect}
        onChangeProject={onChangeProject}
        onOpenRuleSetBrowser={onOpenRuleSetBrowser}
        onAddRoute={onAddRoute}
        onSplitRoute={onSplitRoute}
      />
    </section>
  );
}
