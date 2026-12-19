import { displayNotice } from './displayLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, ArrowRight } from 'lucide-react';
import { sameExitRef } from '@shared/analysis';
import { references, replaceReferences, setDefaultProxy, type Usage } from '@shared/model/routing';
import type { ExitRef, Project } from '@shared/model/types';
import { showToast, showUndoToast } from '@/lib/projectStore';
import { buildExitChoices } from './AddRouteModal';

const labels = { first: '手动组首选', other: '备选或自动组成员', route: '分流', final: '其他（FINAL）', via: '线路前置' };
const proxy: ExitRef = { kind: 'builtin', name: 'PROXY' };
export function ReferenceDialog({ project, mode, initial, commit, close, undo }: {
  project: Project; mode: 'default' | 'replace'; initial?: ExitRef;
  commit: (fn: (p: Project) => Project) => unknown; close: () => void; undo?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const isDefault = mode === 'default';
  const current = project.policies.find(g => g.defaultProxy);
  const choices = useMemo(() => buildExitChoices(project), [project]);
  const first = current?.members[0];
  const keyFor = (ref: ExitRef) => choices.find(c => sameExitRef(c.ref, ref))?.key ?? '';
  const [from, setFrom] = useState(() => keyFor(initial ?? proxy));
  const [to, setTo] = useState(() => isDefault && first && first.kind !== 'filter' ? keyFor(first) : '');
  const source = choices.find(c => c.key === from)?.ref;
  const target = choices.find(c => c.key === to)?.ref;
  const rows = useMemo(() => source ? references(project, source).filter(r => !isDefault || r.key !== 'policy:' + current?.id) : [],
    [project, source, isDefault, current]);
  const [selected, setSelected] = useState(() => rows.filter(r => !r.special && from === 'builtin:PROXY' && !(isDefault && current)).map(r => r.key));
  const [error, setError] = useState('');
  const toggle = (items: Usage[], add: boolean) => {
    setError('');
    setSelected(prev => add ? [...new Set([...prev, ...items.map(r => r.key)])] : prev.filter(k => !items.some(r => r.key === k)));
  };
  const name = isDefault ? (current ? '更换默认线路' : '设置默认线路') : '批量更换线路';
  const picker = (dest: boolean) => (
    <label className="min-w-0 flex-1 space-y-1">
      <span>{dest ? (isDefault ? '默认线路' : '新线路') : isDefault ? '跟随默认线路的位置' : '原线路'}</span>
      <select className="rw-select w-full" value={dest ? to : from} onChange={e => {
        setError('');
        if (dest) setTo(e.target.value);
        else { setFrom(e.target.value); setSelected([]); }
      }}>
        <option value="">选择线路…</option>
        {choices.map(c => <option key={c.key} value={c.key}
          disabled={isDefault ? c.key === 'policy:' + current?.id : dest && c.key === from}>{c.group} · {c.label}</option>)}
      </select>
    </label>
  );
  function apply() {
    if (!target) return;
    try {
      const update = (p: Project) => isDefault ? setDefaultProxy(p, target!, source, selected)
        : replaceReferences(p, source!, target!, selected);
      update(project);
      commit(update);
      const msg = isDefault ? '已更新默认线路' : '已替换 ' + selected.length + ' 处引用';
      if (undo) showUndoToast(msg, undo);
      else showToast({ message: msg, variant: 'success' });
      close();
    } catch (e) { setError((e as Error).message); }
  }
  const assigned = current ? references(project, { kind: 'policy', policyId: current.id }) : [];
  return <dialog role="dialog" aria-label={name} ref={dialog} onCancel={close}
    className="m-auto w-[520px] max-w-[92vw] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xl backdrop:bg-black/30">
    <div className="flex max-h-[85vh] flex-col gap-3 p-5 text-xs">
      <div className="flex items-center justify-between"><strong className="text-base">{name}</strong>
        <button aria-label="关闭" onClick={close}><X size={17}/></button></div>
      {isDefault && <>
        {picker(true)}
        <p className="leading-relaxed text-[var(--text-muted)]">勾选的位置将跟随默认线路。</p>
        {!!assigned.length && <details><summary className="cursor-pointer text-[var(--accent)]">已有 {assigned.length} 处跟随默认线路，会一起切换</summary>
          <p className="mt-1 max-h-16 overflow-auto">{assigned.map(r => r.kind === 'final' ? '其他' : r.label).join('、')}</p></details>}
      </>}
      <div className="flex items-end gap-2">{picker(false)}{!isDefault && <><ArrowRight size={16} className="mb-2"/>{picker(true)}</>}</div>
      <div className="min-h-12 max-h-[43vh] overflow-auto rounded-lg border border-[var(--border-subtle)]">
        {!rows.length && <p className="p-3 text-[var(--text-muted)]">暂无使用此线路的位置</p>}
        {(Object.keys(labels) as Usage['kind'][]).map(kind => {
          const items = rows.filter(r => r.kind === kind);
          if (!items.length) return null;
          const count = items.filter(r => selected.includes(r.key)).length;
          return <section key={kind}>
            <label className="flex items-center gap-2 bg-[var(--bg-subtle)] px-3 py-2 font-medium">
              <input type="checkbox" checked={count === items.length} ref={el => { if (el) el.indeterminate = count > 0 && count < items.length; }}
                onChange={e => toggle(items, e.target.checked)}/>{labels[kind]} · {count}/{items.length}
            </label>
            <div className="grid grid-cols-2 gap-1 px-3 py-2">
              {items.map(r => <label key={r.key} className="flex items-center gap-2 p-1" title={r.kind === 'final' ? '其他' : r.label}>
                <input type="checkbox" checked={selected.includes(r.key)} onChange={e => toggle([r], e.target.checked)}/>
                <span className="truncate">{r.kind === 'final' ? '其他' : r.label}</span></label>)}
            </div>
          </section>;
        })}
      </div>
      <div className="text-[var(--text-muted)]">已选 {selected.length} / {rows.length} · 保留顺序，重复线路仅保留首项。</div>
      {error && <div role="alert" className="text-[var(--danger)]">{displayNotice(error)}</div>}
      <div className="flex justify-end gap-3"><button onClick={close}>取消</button>
        <button className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-40"
          disabled={!target || (!isDefault && (!source || !selected.length || from === to))}
          onClick={apply}>{isDefault ? '保存默认线路' : '确认替换'}</button></div>
    </div>
  </dialog>;
}
