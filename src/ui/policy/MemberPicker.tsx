import { builtinLineLabels, displayNotice } from '../displayLabels';
import { useState } from 'react';
import { Search } from 'lucide-react';
import type { ExitRef, Policy, PolicyMember, Project } from '@shared/model/types';
import { getLandingNodesUsedByChains, hasMember, landingNotice, toggleMember } from './memberOps';
import { SubscriptionNodePicker } from './SubscriptionNodePicker';

interface Props {
  project: Project;
  policy: Policy;
  onChange: (members: PolicyMember[]) => void;
  onAddedFilter: (members: PolicyMember[]) => void;
}

export function MemberPicker({ project, policy, onChange, onAddedFilter }: Props) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const { members } = policy;
  const used = getLandingNodesUsedByChains(project);

  function option(name: string, ref: ExitRef, notice?: string) {
    if (!name.toLowerCase().includes(query)) return null;
    const checked = hasMember(members, ref);
    return (
      <label key={JSON.stringify(ref)} className="policy-option">
        <input
          type="checkbox"
          checked={checked}
          disabled={Boolean(notice) && !checked}
          onChange={() => onChange(toggleMember(members, ref))}
        />
        <span>
          {name}
          {notice && (
            <span className="block text-[var(--text-muted)]">
              {displayNotice(notice)}
              {checked && ' · 仅可取消'}
            </span>
          )}
        </span>
      </label>
    );
  }

  return (
    <div className="policy-box space-y-2 bg-[var(--bg-app)]">
      <label className="relative block">
        <Search className="absolute left-2 top-2 text-[var(--text-muted)]" size={14} />
        <input
          className="policy-input pl-7"
          type="search"
          autoFocus
          placeholder="搜索线路、订阅或节点…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      <div className="policy-options max-h-[55vh] space-y-3 overflow-y-auto">
        <section>
          <h4>中转线路</h4>
          {project.chains.map((c) => option(c.name, { kind: 'chain', chainId: c.id }))}
        </section>
        <section className="space-y-1">
          <h4>节点与订阅</h4>
          {project.subscriptions.map((sub) => (
            <SubscriptionNodePicker
              key={sub.id}
              sub={sub}
              project={project}
              members={members}
              query={query}
              onChange={onChange}
              onAddedFilter={onAddedFilter}
            />
          ))}
          {project.manualNodes.map((m) => {
            const node = { kind: 'manual', manualNodeId: m.id } as const;
            return option(m.name, { kind: 'node', node }, landingNotice(used, node));
          })}
        </section>
        <section>
          <h4>组合线路</h4>
          {project.policies
            .filter((p) => p.id !== policy.id && !p.autoForRouteId)
            .map((p) => option(p.name, { kind: 'policy', policyId: p.id }))}
        </section>
        <section>
          <h4>内置</h4>
          {option(builtinLineLabels.PROXY, { kind: 'builtin', name: 'PROXY' })}
          {option(builtinLineLabels.DIRECT, { kind: 'builtin', name: 'DIRECT' })}
          {option(builtinLineLabels.REJECT, { kind: 'builtin', name: 'REJECT' })}
        </section>
        <p className="text-[var(--text-muted)]">没有匹配的成员</p>
      </div>
    </div>
  );
}
