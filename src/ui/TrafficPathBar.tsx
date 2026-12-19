import { withFlags } from './trafficFlags';
import { ArrowRight } from 'lucide-react';
import type { TrafficHop } from './trafficPath';
import type { SelectedObject } from './types';

export function TrafficPathBar({ hops, onSelect }: { hops: TrafficHop[]; onSelect?: (selection: SelectedObject) => void }) {
  if (!hops.length) return <span>无法确定线路</span>;
  if (hops.length === 1 && hops[0].ref.kind === 'builtin') return <span>{hops[0].label}</span>;
  return <ol aria-label="预计连接路径" className="flex items-start gap-2 overflow-x-auto py-1">
    {hops.map(({ ref, label, role, choice, flag }, i) => {
      const name = withFlags(flag ? flag + ' ' + label : label);
      const selection = ref.kind === 'chain' ? { kind: 'chain', id: ref.chainId } as const :
        ref.kind === 'policy' ? { kind: 'policy', id: ref.policyId } as const : undefined;
      return <li key={i} className="flex min-w-24 flex-1 items-start gap-2">
        {i > 0 && <ArrowRight aria-hidden="true" size={14} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />}
        <div className="min-w-0 flex-1 text-center text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">
          {onSelect && selection
            ? <button type="button" className="text-[13px] font-semibold text-[var(--accent)] hover:underline"
                onClick={() => onSelect(selection)}>{name}</button>
            : <span className="text-[13px] font-semibold text-[var(--text-primary)]">{name}</span>}
          <div className="mt-1">{role}</div>
          {choice && <div className="mt-1 text-[11px] leading-4">{withFlags(choice)}</div>}
        </div>
      </li>;
    })}
  </ol>;
}
