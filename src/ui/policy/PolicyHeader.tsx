import { ExitNameInput } from '../ExitControls';
import { undoChangedMessage } from '@/lib/display';
import { POLICY_TYPE_LABEL } from '@shared/model/policyLabels';
import type { Project } from '@shared/model/types';
import { useState } from 'react';
import { Layers, Trash2 } from 'lucide-react';
import { deletePolicy } from '@shared/model/ops';
import { showToast, showUndoToast } from '@/lib/projectStore';
import type { PolicyFieldsProps, PolicyInspectorProps } from './PolicyInspector';

type Props = PolicyFieldsProps &
  Pick<PolicyInspectorProps, 'onChangeProject' | 'onSelect' | 'onUndo'> & {
    protectDelete?: boolean;
    consumers: number;
  };

export function PolicyHeader({ policy, update, onChangeProject, onSelect, onUndo, consumers, protectDelete }: Props) {
  const [confirm, setConfirm] = useState(false);
  const handleDelete = () => {
    let beforeSnapshot: Project | null = null;
    let warnings: string[] = [];
    const committed = onChangeProject((p) => {
      beforeSnapshot = p;
      const res = deletePolicy(p, policy.id);
      warnings = res.warnings;
      return res.project;
    });
    const afterSnapshot = committed ?? null;
    onSelect(null);
    const warnSuffix = warnings.length > 0 ? `（${warnings[0]}）` : '';
    showUndoToast(`已删除线路「${policy.name}」${warnSuffix}`, () => {
      if (onUndo) {
        onUndo();
        onSelect({ kind: 'policy', id: policy.id });
        return;
      }
      let restored = false;
      let blocked = false;
      onChangeProject((cur) => {
        if (!beforeSnapshot || cur.id !== beforeSnapshot.id) return cur;
        if (afterSnapshot && cur !== afterSnapshot) {
          blocked = true;
          return cur;
        }
        restored = true;
        return beforeSnapshot;
      });
      if (restored) {
        onSelect({ kind: 'policy', id: policy.id });
      } else if (blocked) {
        showToast({ message: undoChangedMessage(), variant: 'info' });
      }
    });
  };

  const role = policy.role === 'front' ? '前置' : policy.role === 'exit' ? '服务线路' : '通用';
  return (
    <header className="space-y-2">
      <div className="flex items-center gap-2">
        <div className="rounded-lg bg-[var(--accent-soft)] p-2 text-[var(--accent)]">
          <Layers size={17} />
        </div>
        <div className="min-w-0 flex-1">
          <ExitNameInput key={policy.id}
            className="w-full truncate rounded px-1 text-sm font-semibold hover:bg-[var(--bg-subtle)] focus:bg-[var(--bg-subtle)]"
            name={policy.name}
            rename={name => update({ name })}
          />
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <span className="policy-tag">{POLICY_TYPE_LABEL[policy.type]}</span>
            <span className="policy-tag">{role}</span>
            {policy.autoForRouteId && <span className="policy-tag">自动生成</span>}
          </div>
        </div>
        <button
          className="policy-btn hover:text-[var(--danger)]"
          disabled={protectDelete}
          title={protectDelete ? '仅可在主配置中删除' : '删除线路'}
          aria-label="删除线路"
          onClick={() => setConfirm(!confirm)}
        >
          <Trash2 size={15} />
        </button>
      </div>
      <p className="text-[var(--text-muted)]">
        {policy.members.length} 项成员 · {consumers ? consumers + ' 处在用' : '暂未使用'}
      </p>
      {confirm && (
        <div className="policy-box space-y-2" role="alert">
          <p>
            删除「{policy.name}」？{consumers > 0 && `删除后需为 ${consumers} 处配置重选线路。`}
          </p>
          <button className="policy-btn" onClick={() => setConfirm(false)}>
            取消
          </button>
          <button className="policy-btn text-[var(--danger)]" onClick={handleDelete}>
            确认删除
          </button>
        </div>
      )}
    </header>
  );
}
