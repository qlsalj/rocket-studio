import { NoteField } from '../Notes';
import { ProxyTakeoverToggle } from '../ExitControls';
import { updatePolicy } from '@shared/model/ops';
import type { Policy } from '@shared/model/types';
import type { InspectorPanelProps } from '../InspectorPanel';
import { PolicyHeader } from './PolicyHeader';
import { PolicyMembersSection } from './PolicyMembersSection';
import { PolicyModeSection } from './PolicyModeSection';
import { PolicyConsumersSection } from './PolicyConsumersSection';
import { PolicyAdvancedSection } from './PolicyAdvancedSection';

export type PolicyInspectorProps = Pick<
  InspectorPanelProps,
  | 'project'
  | 'onSelect'
  | 'onChangeProject'
  | 'onUndo'
  | 'onOpenRuleSetBrowser'
  | 'onAddRoute'
  | 'onSplitRoute'
  | 'proxyTakeoverExit'
  | 'onSetProxyTakeover'
> & { policy: Policy; protectDelete?: boolean };

export interface PolicyFieldsProps {
  policy: Policy;
  update: (patch: Partial<Omit<Policy, 'id'>>) => void;
}

export function PolicyInspector(props: PolicyInspectorProps) {
  const { project, policy, onChangeProject } = props;
  const update: PolicyFieldsProps['update'] = (patch) => {
    onChangeProject((p) => updatePolicy(p, policy.id, patch));
  };
  const parents = project.policies.filter(
    (p) => p.id !== policy.id && p.members.some((m) => m.kind === 'policy' && m.policyId === policy.id),
  );
  const chains = project.chains.filter((c) => c.via.kind === 'policy' && c.via.policyId === policy.id);
  const routes = project.routes.filter((r) => r.target.kind === 'policy' && r.target.policyId === policy.id);
  const final = project.final.kind === 'policy' && project.final.policyId === policy.id;
  const consumers = parents.length + chains.length + routes.length + Number(final);

  return (
    <div className="policy-inspector space-y-4 text-xs text-[var(--text-primary)]">
      <PolicyHeader {...props} update={update} consumers={consumers} />
      <NoteField objectId={policy.id} text={policy.note} onChange={value => update({ note: value || undefined })} />
      <ProxyTakeoverToggle
        exitRef={{ kind: 'policy', policyId: policy.id }}
        exitLabel={policy.name}
        proxyTakeoverExit={props.proxyTakeoverExit}
        onSetProxyTakeover={props.onSetProxyTakeover}
      />
      <PolicyMembersSection {...props} update={update} />
      <PolicyModeSection policy={policy} update={update} />
      <PolicyConsumersSection {...props} parents={parents} chains={chains} />
      <PolicyAdvancedSection {...props} update={update} />
    </div>
  );
}
