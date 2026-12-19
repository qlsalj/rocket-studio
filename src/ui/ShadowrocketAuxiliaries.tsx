import { ChevronRight } from 'lucide-react';
import type { HomePool, ShadowrocketAuxiliaryGroup } from '@shared/compile/shadowrocket';

const label = (value: string) => value.replace(/[a-z][a-z\d+.-]*:\/\/[^\s「」]+/gi, '（链接已隐藏）');

export function ShadowrocketAuxiliaries({
  groups, before = groups.length, pools = [], useHomeSubscriptions, onUseHomeSubscriptions,
}: {
  groups: ShadowrocketAuxiliaryGroup[];
  before?: number;
  pools?: HomePool[];
  useHomeSubscriptions?: boolean;
  onUseHomeSubscriptions?: (use: boolean) => void;
}) {
  if (!before && !groups.length && !pools.length) return null;
  if (!groups.length && !pools.length) {
    return <div className="rounded-lg border border-[var(--border-subtle)] px-3 py-2.5 text-xs">
      <p className="font-medium">辅助分组 · 已从 {before} 个合并为 0 个</p>
      <p className="mt-1 text-[var(--text-muted)]">线路直接使用首页的整个订阅，节点随订阅更新。</p>
    </div>;
  }
  const merged = pools.filter(pool => pool.merged);
  const names = [...new Set(pools.flatMap(pool => pool.subscriptionNames))].map(label);
  const hasNodes = groups.some(g => g.kind === 'node');
  const hasPools = groups.some(g => g.kind === 'pool');
  return (
    <details className="group rounded-lg border border-[var(--border-subtle)] text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2.5 font-medium">
        <ChevronRight size={14} className="group-open:rotate-90" />
        辅助分组 · {before > groups.length
          ? `已从 ${before} 个合并为 ${groups.length} 个`
          : `${groups.length} 个`}
        <span className="ml-auto font-normal text-[var(--text-muted)]">来源和用途</span>
      </summary>
      <div className="space-y-1 px-3 pb-2 leading-5 text-[var(--text-muted)]">
        {pools.length > 0 && onUseHomeSubscriptions &&
          <label className="block cursor-pointer">
            <span className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <input type="checkbox" checked={!!useHomeSubscriptions}
                onChange={e => onUseHomeSubscriptions(e.currentTarget.checked)} />
              合并同一条件的首页订阅
            </span>
            请按顺序在 Shadowrocket 首页添加「{names.join('」「')}」，名称须完全一致。
          </label>}
        {hasPools && <p>{merged.length < pools.length
          ? '当前按首页订阅分别筛选。合并后将沿用相同条件和订阅顺序。'
          : '保留独立节点池，避免改变候选范围或选择顺序。'}</p>}
        {merged.length > 0 && <p>以下线路共用筛选条件，候选数来自本地缓存。</p>}
        {hasNodes && <p>单节点分组锁定订阅和节点名，删除后可能选错同名节点。</p>}
      </div>
      <ol className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
        {merged.map(pool => (
          <li key={'home:' + pool.policyName} className="px-3 py-2 leading-5 [overflow-wrap:anywhere]">
            <div>{label(pool.policyName)}{pool.candidateCount !== undefined && ` · ${pool.candidateCount} 个候选节点`}</div>
            <div className="text-[var(--text-muted)]">{pool.subscriptionNames.map(label).join(' → ')}</div>
          </li>
        ))}
        {groups.map(g => (
          <li key={g.name} className="px-3 py-2 leading-5 [overflow-wrap:anywhere]">
            <div>{label(g.name)}</div>
            <div className="text-[var(--text-muted)]">
              {label(g.subscriptionName)} · {label(g.purpose)}，供「{g.usedBy.map(label).join('」「')}」使用
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}
