import { NoteIcon } from './Notes';
import { routeSummary } from './routeSummary';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, ChevronRight, Plus, Search, X } from 'lucide-react';
import { sameExitRef, type AnalysisResult } from '@shared/analysis';
import { coveredExceptions, promoteException, removeCoveredException, type ExceptionCoverage } from '@shared/analysis/coveredExceptions';
import { isInfoNodeName } from '@shared/shadowrocket-spec';
import type { ExitRef, Project } from '@shared/model/types';
import type { SelectedObject } from './types';
import {
  applyDefaultLine, defaultGroups, defaultLineChoice, defaultLineCount, getDefaultLine, lineInfo, lineLabel, lineRows,
  type LineCategory,
} from './lineModel';
import { matchesPath, PathCell } from './PrimaryPaths';
import { ReferenceDialog } from './ReferenceDialog';
import './lineRoutes.css';

interface LineChangeProps {
  project: Project;
  onChange: (fn: (p: Project) => Project) => void;
  onDefaultChange?: (ref: ExitRef) => void;
  onBatch?: (mode: 'default' | 'replace') => void;
}

interface LineRoutesProps extends LineChangeProps {
  main: Project;
  analysis?: AnalysisResult | null;
  draft: boolean;
  onEdit: (id: string | null) => void;
  searchPaths?: boolean;
  onCloseSearch: () => void;
  onOrganize?: () => void;
  onSortRoutes?: () => void;
  onSelect: (s: SelectedObject) => void;
}

function lineChoices(p: Project) {
  const current = defaultLineChoice(p);
  const affected = defaultGroups(p);
  const choices: { ref: ExitRef; title: string; detail: string }[] = [];
  const add = (ref: ExitRef, source?: string) => {
    const { name, type, steps } = lineInfo(p, ref);
    choices.push({ ref, title: name, detail: source ?? [type, ...steps.slice(0, 3)].join(' · ') });
  };
  for (const group of p.policies) {
    if (affected.has(group.id)) continue;
    if (group.type === 'select' && !(p.final.kind === 'policy' && affected.has(p.final.policyId))) continue;
    add({ kind: 'policy', policyId: group.id });
  }
  for (const c of p.chains) add({ kind: 'chain', chainId: c.id }, '线路 · ' + lineLabel(p, c.via));
  for (const name of ['PROXY', 'DIRECT', 'REJECT'] as const) add({ kind: 'builtin', name });
  for (const n of p.manualNodes) add({ kind: 'node', node: { kind: 'manual', manualNodeId: n.id } }, '手动节点');
  for (const sub of p.subscriptions) {
    for (const n of sub.cache?.nodes ?? []) {
      if (!isInfoNodeName(n.name)) add({ kind: 'node', node: { kind: 'sub', subscriptionId: sub.id, nodeName: n.name } }, sub.name);
    }
  }
  return choices.sort((a, b) => Number(sameExitRef(b.ref, current)) - Number(sameExitRef(a.ref, current)));
}

export function DefaultLineDialog({ project, onChange, onDefaultChange, onBatch, onClose }: LineChangeProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const current = defaultLineChoice(project);
  const line = getDefaultLine(project);
  const editingMember = !sameExitRef(line, current);
  const [query, setQuery] = useState('');
  const [next, setNext] = useState<ExitRef>(current);
  const choices = useMemo(() => lineChoices(project), [project]);
  const filtered = choices.filter(c => (c.title + ' ' + c.detail).toLowerCase().includes(query.trim().toLowerCase()));
  const unchanged = sameExitRef(next, current);
  const invalid = useMemo(() => !unchanged && applyDefaultLine(project, next) === project, [project, next, unchanged]);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  function confirm() {
    if (unchanged || invalid) return;
    if (onDefaultChange) onDefaultChange(next);
    else onChange(p => applyDefaultLine(p, next));
    onClose();
  }

  return <dialog ref={dialog} className="line-dialog" aria-label="更改默认线路"
    onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={e => e.stopPropagation()}
    onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}>
    <div className="line-dialog-pane">
      <div className="line-dialog-heading">
        <h2>{editingMember ? '更改「' + lineLabel(project, line) + '」的首选成员' : '更改默认线路'}</h2>
        <button aria-label="关闭" onClick={onClose}><X size={16} /></button>
      </div>
      <label className="line-search"><Search size={15} />
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索线路或节点" aria-label="搜索线路或节点" />
      </label>
      <div className="line-choices">
        {filtered.map(c => {
          const selected = sameExitRef(next, c.ref);
          return <button key={JSON.stringify(c.ref)} aria-pressed={selected} onClick={() => setNext(c.ref)}>
            <span><strong>{c.title}</strong><small>{c.detail}</small></span>
            {sameExitRef(c.ref, current) && <small>已设置</small>}
            {selected && <Check size={16} />}
          </button>;
        })}
        {!filtered.length && <p className="line-empty">没有匹配的线路</p>}
      </div>
      {onBatch && <div className="flex flex-wrap gap-4 px-5 py-2 text-xs text-[var(--accent)]">
        <button type="button" onClick={() => { onClose(); onBatch('replace'); }}>批量替换线路</button>
        <button type="button" onClick={() => { onClose(); onBatch('default'); }}>选择跟随默认线路的位置</button>
      </div>}
      <div className="line-dialog-footer">
        {invalid ? <small role="alert">此线路会形成循环或引用已移除的成员</small>
          : <small>应用于 {defaultLineCount(project)} 条分流</small>}
        <button className="line-button" onClick={onClose}>取消</button>
        <button className="line-button line-primary" disabled={unchanged || invalid} onClick={confirm}>确认更改</button>
      </div>
    </div>
  </dialog>;
}

function RuleChips({ rules }: { rules: string[] }) {
  const [expanded, setExpanded] = useState(false);
  const limit = 2;
  return <div className="line-rules" data-expanded={expanded}>
    {(expanded ? rules : rules.slice(0, limit)).map((rule, i) => <span key={i} title={rule}>{rule}</span>)}
    {rules.length > limit && <button type="button" aria-expanded={expanded}
      title={rules.join('、')} aria-label={expanded ? '收起规则' : '显示全部 ' + rules.length + ' 项'}
      onClick={event => { event.stopPropagation(); setExpanded(!expanded); }}>
      {expanded ? '收起' : '+' + (rules.length - limit)}
    </button>}
  </div>;
}

function RouteLine({ label, follows, previous, category, showDefault }: {
  label: string; follows: boolean; previous?: string; category: LineCategory; showDefault?: boolean;
}) {
  return <div className="line-path" title={previous ? previous + ' → ' + label : label}>
    {previous && <><del>{previous}</del><ArrowRight size={13} /></>}
    <span className={follows ? 'line-follow' : ''} data-category={category}>{follows && (!previous || showDefault) ? '默认线路' : label}</span>
  </div>;
}

export function LineRoutes({ project, main, analysis, draft, onChange, onDefaultChange, onEdit, onSelect, searchPaths, onCloseSearch, onOrganize, onSortRoutes, onBatch }: LineRoutesProps) {
  const [category, setCategory] = useState<'全部' | LineCategory>('全部');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<ExitRef | null>(null);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [onlyChanges, setOnlyChanges] = useState(true);
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<ExceptionCoverage>();
  const coverage = useMemo(() => coveredExceptions(project, analysis), [project, analysis]);
  const { rows, final } = useMemo(() => lineRows(project, main, draft), [project, main, draft]);
  const line = getDefaultLine(project);
  const info = lineInfo(project, line);
  const oldRef = getDefaultLine(main);
  const old = lineInfo(main, oldRef);
  const oldLabel = oldRef.kind === 'builtin' && oldRef.name === 'PROXY' ? 'PROXY' : old.name;
  const steps = info.steps.length > 4 ? info.steps.slice(0, 3).join(' → ') + ' 等 ' + info.steps.length + ' 项' : info.steps.join(' → ');
  const filtered = draft && onlyChanges;
  const fits = (r: { category: LineCategory; changed: boolean }) =>
    (!filtered || r.changed) && (category === '全部' || r.category === category);
  const visible = rows.filter(r => fits(r) &&
    (!searchPaths || matchesPath(project, r.exception ? r.route.name + '\n' + r.exception.fullName : r.route.name, r.route.target, search, filter)));
  const group = visible.filter(row => row.merge);
  const groupNotes = group.flatMap(({ route }) => route.note?.trim() ? [route.name + ' · ' + route.note] : []).join('\n');
  const count = rows.filter(r => r.changed).length;
  function inspect() {
    if (line.kind === 'policy') onSelect({ kind: 'policy', id: line.policyId });
    else if (line.kind === 'chain') onSelect({ kind: 'chain', id: line.chainId });
    else if (line.kind === 'builtin') onSelect(line);
    else if (line.node.kind === 'sub') onSelect({ kind: 'subscription', id: line.node.subscriptionId });
    else setEditing(true);
  }
  function renderRow(row: (typeof rows)[number], nested = false) {
    const r = row.route;
    const covered = coverage.get(r.id);
    const mainOnly = draft && main.routes.some(route => route.id === r.id) && !covered?.partial;
    const label = row.exception?.displayName ?? r.name;
    return <tr key={r.id} className={nested || row.exception ? 'line-nested' : undefined} onClick={() => onEdit(r.id)}>
      <td><div className="line-name">
        <button title={row.exception?.fullName ?? r.name} aria-label={'编辑分流 ' + (row.exception?.fullName ?? r.name)}>{label}</button>
        <NoteIcon object={{ kind: 'route', id: r.id }} text={r.note} />
        {row.changed && <span className="line-change">{row.added ? '新增' : '已修改'}</span>}
        {!r.enabled && <small>停用</small>}
      </div>
      {covered && <div className="line-coverage" onClick={e => e.stopPropagation()}>
        <div>{covered.partial ? '部分规则' : ''}目前被「{covered.name}」覆盖，结果相同</div>
        {confirmRemove === covered ? <>
          {covered.partial && <div>仅移除已覆盖的 {covered.rules.length} 条规则，其余保留</div>}
          <button className="text-[var(--danger)]" onClick={() => {
            onChange(p => removeCoveredException(p, covered));
            setConfirmRemove(undefined);
          }}>{covered.partial ? '确认移除已覆盖规则' : '确认移除此例外'}</button>
          <button onClick={() => setConfirmRemove(undefined)}>取消</button>
        </> : <>
          {mainOnly ? <span>仅可在主配置中移除</span> :
            covered.partial && !covered.rules.length ? <button onClick={() => onEdit(r.id)}>查看例外</button> :
              <button onClick={() => setConfirmRemove(covered)}>
                {covered.partial ? '仅移除已覆盖规则' : '移除此例外'}
              </button>}
          <button title={'移到「' + covered.name + '」上方'} onClick={() =>
            onChange(p => promoteException(p, r.id, covered.id))}>移到上面</button>
        </>}
      </div>}
      </td>
      <td><RuleChips rules={row.rules} /></td>
      <td>{searchPaths ? <PathCell project={project} target={r.target} filter={filter} onFilter={setFilter} />
        : <RouteLine {...row} />}</td>
    </tr>;
  }
  return <section className="line-routes" aria-label="分流">
    <div className="line-card">
      <div>
        <small>默认线路</small>
        <div className="line-hero">
          {final.changed && old.name !== info.name && <><del title={old.name}>{oldLabel}</del><ArrowRight size={17} /></>}
          <button title={info.name} onClick={inspect}>{info.name}</button>
          <NoteIcon object={line.kind === 'policy' ? { kind: 'policy', id: line.policyId } :
            line.kind === 'chain' ? { kind: 'chain', id: line.chainId } : undefined} text={line.kind === 'policy' ? project.policies.find(g => g.id === line.policyId)?.note :
            line.kind === 'chain' ? project.chains.find(c => c.id === line.chainId)?.note : undefined} />
          {info.type && <span>{info.type}</span>}
        </div>
        <div className="line-subtitle">
          {final.changed && old.name === info.name && old.steps.length > 0 &&
            <><del>{old.steps.join(' → ')}</del><ArrowRight size={13} /></>}
          {steps && <><span title={info.steps.join(' → ')}>{steps}</span> · </>}
          应用于 {defaultLineCount(project)} 条分流
        </div>
      </div>
      <button className="line-button" onClick={() => setEditing(true)}>更改</button>
    </div>
    <header className="line-toolbar">
      <h2>{routeSummary(project.routes)}{draft && <span>{count} 项更改</span>}</h2>
      {draft && <label><input type="checkbox" checked={onlyChanges} onChange={e => setOnlyChanges(e.target.checked)} />仅显示有更改</label>}
      <div role="group" aria-label="分流类别" className="line-filters">
        {(['全部', '代理', '直连', '拦截'] as const).map(c =>
          <button key={c} aria-pressed={category === c} onClick={() => setCategory(c)}>{c}</button>)}
      </div>
      <div className="ml-auto flex items-center gap-2">
        {onOrganize && !searchPaths && <button className="line-button" onClick={onOrganize}>整理分流</button>}
        <button className="line-button line-primary" onClick={() => onEdit(null)}><Plus size={15} />添加分流</button>
      </div>
    </header>
    {searchPaths && <div className="mb-3 flex items-center gap-2">
      <input autoFocus className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] px-3 py-1.5"
        value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索分流、前置或落地" />
      {filter && <button className="line-button" onClick={() => setFilter(null)}>
        {lineLabel(project, filter)}<X size={13} /></button>}
      {onSortRoutes && <button className="line-button" onClick={onSortRoutes}>排序与冲突</button>}
      <button className="line-button" onClick={() => setReplaceOpen(true)}>批量更换</button>
      <button aria-label="关闭路径筛选" onClick={() => { setFilter(null); setSearch(''); onCloseSearch(); }}>
        <X size={16} /></button>
    </div>}
    {replaceOpen && <ReferenceDialog mode="replace" initial={filter ?? undefined} project={project} commit={onChange}
      close={() => { setReplaceOpen(false); setFilter(null); }} />}
    <div className="line-scroll">
      <table className="line-table" aria-label="分流列表">
        <colgroup><col style={{ width: '27%' }} /><col style={{ width: '40%' }} /><col style={{ width: '33%' }} /></colgroup>
        <thead><tr><th>名称</th><th>规则</th><th>线路</th></tr></thead>
        <tbody>
          {visible.map(row => {
            if (searchPaths || !row.merge || group.length < 2) return renderRow(row);
            if (row !== group[0]) return null;
            return <React.Fragment key="followers">
              <tr className="line-group" onClick={() => setExpanded(!expanded)}>
                <td><button aria-expanded={expanded}>
                  {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span>跟随默认<span className="line-wide">线路</span></span><small>{group.length} 条</small>
                  {!expanded && <NoteIcon text={groupNotes} onOpen={() => setExpanded(true)} />}
                </button></td>
                <td><RuleChips rules={group.map(r => r.route.name)} /></td>
                <td><RouteLine follows category={row.category} label={row.label} /></td>
              </tr>
              {expanded && group.map(item => renderRow(item, true))}
            </React.Fragment>;
          })}
          {!visible.length && <tr className="line-blank"><td className="line-empty" colSpan={3}>
            {filtered && !count ? '草稿中的分流尚无更改' : '没有匹配的分流'}
          </td></tr>}
        </tbody>
        {fits(final) && (!searchPaths || matchesPath(project, '其他 FINAL', project.final, search, filter)) && <tfoot><tr onClick={() => setEditing(true)}>
          <td><button>其他</button>{final.changed && <span className="line-change">已修改</span>}</td>
          <td><RuleChips rules={['FINAL']} /></td>
          <td>{searchPaths ? <PathCell project={project} target={project.final} filter={filter} onFilter={setFilter} />
            : <RouteLine {...final} follows />}</td>
        </tr></tfoot>}
      </table>
    </div>
    {editing && <DefaultLineDialog {...{ project, onChange, onDefaultChange, onBatch }} onClose={() => setEditing(false)} />}
  </section>;
}
