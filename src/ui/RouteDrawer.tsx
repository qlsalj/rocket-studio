import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Ban, Check, ChevronDown, Globe2, Plus, Route as RouteIcon, Search, Server, X } from 'lucide-react';
import { sameExitRef } from '@shared/analysis';
import { catalogToRuleSetEntry } from '@shared/compile/rulesets';
import { GITHUB_RULESET_CATALOG } from '@shared/github-catalog';
import { exceptionLabel } from '@shared/model/routeException';
import { routeSplitMode, splitRouteByRuleSet } from '@shared/model/routeSplit';
import { deleteRoute } from '@shared/model/ops';
import type { CompileTarget, ExitRef, Project, RuleSetEntry } from '@shared/model/types';
import type { RuleSetCacheMap } from '@/lib/projectStore';
import { buildExitChoices } from './AddRouteModal';
import { NoteField } from './Notes';
import { PublicRules } from './PublicRules';
import { defaultGroups, getDefaultLine, lineInfo, lineLabel } from './lineModel';
import { appendDrawerRule, drawerPreviewHost, drawerRuleDescription, saveDrawerRoute, type DrawerRules } from './routeDrawerModel';
import { TrafficPathBar } from './TrafficPathBar';
import { trafficPath } from './trafficPath';
import './routeDrawer.css';

interface Props {
  project: Project;
  routeId: string | null;
  mainRouteInDraft?: boolean;
  cache: RuleSetCacheMap;
  target: CompileTarget;
  onChange: (fn: (p: Project) => Project) => void;
  onClose: () => void;
  onAdvanced: () => void;
}

export function RouteDrawer(props: Props) {
  return <Drawer key={props.project.id + '/' + props.routeId} {...props} />;
}

function Drawer({ project, routeId, mainRouteInDraft, cache, target, onChange, onClose, onAdvanced }: Props) {
  const route = project.routes.find(r => r.id === routeId);
  const exception = route?.exceptionOf ? exceptionLabel(route, project.routes.find(r => r.id === route.exceptionOf)) : undefined;
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(route?.name ?? '');
  // Undefined means untouched, so another editor's note survives unrelated changes.
  const [note, setNote] = useState<string>();
  const [rules, setRules] = useState<DrawerRules>({ matches: route?.matches ?? [], additions: [] });
  const [typed, setTyped] = useState('');
  const [online, setOnline] = useState('');
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const term = typed.trim();
  const entries = useMemo(() => [...project.settings.ruleSets, ...rules.additions], [project.settings.ruleSets, rules.additions]);
  const descriptions = useMemo(() => rules.matches.map(m => drawerRuleDescription(m, entries, target, cache)),
    [rules.matches, entries, target, cache]);
  const suggestions = useMemo(() => {
    if (!term || online || /[./:,，]/.test(term)) return [];
    const local = [...entries];
    for (const item of GITHUB_RULESET_CATALOG) if (!entries.some(r => r.id === item.id)) local.push(catalogToRuleSetEntry(item));
    return local.filter(r => r.name.toLowerCase().includes(term.toLowerCase()) &&
      !rules.matches.some(m => m.kind === 'ruleset' && m.ruleSetId === r.id)).slice(0, 5);
  }, [term, online, entries, rules.matches]);

  const choices = useMemo(() => buildExitChoices(project), [project]);
  const nodes = choices.filter(c => c.ref.kind === 'node');
  const lines = choices.filter(c => c.ref.kind === 'policy' || c.ref.kind === 'chain' || c.key === 'builtin:PROXY');
  const defaultLine = getDefaultLine(project);
  const current = route?.target;
  const follows = current?.kind === 'policy' && defaultGroups(project).has(current.policyId);
  // Retain service-specific select wrappers when the route already follows the default.
  const followTarget = follows ? current : project.final;
  const [selected, select] = useState(() => {
    if (!current) return '';
    if (follows) return 'default';
    if (current.kind === 'node') return 'node';
    if (current.kind === 'builtin' && current.name !== 'PROXY') return current.name;
    return current.kind !== 'builtin' && sameExitRef(current, defaultLine) ? 'fixed' : 'custom';
  });
  const [alternative, setAlternative] = useState<ExitRef | undefined>(() => selected === 'custom' ? current :
    lines.find(c => c.label.toUpperCase() === 'AI' && !sameExitRef(c.ref, defaultLine))?.ref ??
    lines.find(c => c.ref.kind === 'policy' && !sameExitRef(c.ref, defaultLine))?.ref);
  const [node, setNode] = useState<ExitRef | undefined>(current?.kind === 'node' ? current : undefined);
  const cards: { id: string; label: string; note: string; ref?: ExitRef; icon?: typeof RouteIcon }[] = [
    { id: 'default', label: '默认线路', note: lineLabel(project, defaultLine), ref: followTarget },
  ];
  for (const [id, ref] of [['fixed', defaultLine], ['custom', alternative]] as const) {
    if (!ref || (id === 'fixed' && (ref.kind === 'builtin' || ref.kind === 'node'))) continue;
    const info = lineInfo(project, ref);
    const g = ref.kind === 'policy' ? project.policies.find(g => g.id === ref.policyId) : undefined;
    cards.push({ id, label: info.name, note: g?.type === 'select' ? info.steps[0] || info.type : info.type, ref });
  }
  cards.push(
    { id: 'DIRECT', label: '直连', note: 'DIRECT', ref: { kind: 'builtin', name: 'DIRECT' }, icon: Globe2 },
    { id: 'REJECT', label: '拦截', note: 'REJECT', ref: { kind: 'builtin', name: 'REJECT' }, icon: Ban },
    { id: 'node', label: '指定节点', note: node ? lineLabel(project, node) : '选择节点…', ref: node, icon: Server },
  );
  const chosen = cards.find(c => c.id === selected)?.ref;
  const path = chosen ? trafficPath(project, chosen) : [];
  const host = drawerPreviewHost(descriptions.map(d => d.example));

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>(routeId === null ? 'input' : 'h2')?.focus();
    return () => el.close();
  }, [routeId]);

  function append(value: string | RuleSetEntry) {
    try {
      const next = appendDrawerRule(rules, project.settings.ruleSets, value, target);
      setRules(next);
      setTyped('');
      setOnline('');
      setError('');
      input.current?.focus();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const splitMode = route && routeSplitMode(rules.matches);
  function save(split = false) {
    if (!chosen || !name.trim() || deleting || (!route && routeId !== null)) return;
    try {
      const next = term ? appendDrawerRule(rules, project.settings.ruleSets, term, target) : rules;
      if (!next.matches.length) return;
      onChange(p => {
        const saved = saveDrawerRoute(p, routeId, name, next, chosen, selected === 'default', note);
        return split && routeId ? splitRouteByRuleSet(saved, routeId) : saved;
      });
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    onClose();
  }
  const canSave = Boolean(name.trim() && chosen && (rules.matches.length || term) && (route || routeId === null));
  const exceptions = route ? project.routes.filter(r => r.exceptionOf === route.id).length : 0;

  return <dialog ref={dialog} data-route-drawer className="route-drawer" aria-labelledby="rd-title"
    onCancel={e => { e.preventDefault(); if (deleting) setDeleting(false); else onClose(); }}
    onKeyDown={e => {
      e.stopPropagation();
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); save(); }
    }}
    onClick={e => {
      e.stopPropagation();
      if (e.currentTarget === e.target && e.clientX < e.currentTarget.getBoundingClientRect().left) onClose();
    }}>
    <header>
      <h2 id="rd-title" className="min-w-0 truncate" title={exception?.fullName} tabIndex={-1}>
        {exception?.displayName ?? (routeId === null ? '添加分流' : '编辑分流')}
      </h2>
      <button type="button" className="rd-link" onClick={onAdvanced}>高级设置</button>
      <button type="button" className="rd-icon" aria-label="关闭" onClick={onClose}><X size={18} /></button>
    </header>
    <div className="rd-body">
      <label className="rd-section">
        <b>名称</b>
        <input value={name} placeholder="分流名称" onChange={e => setName(e.target.value)} />
      </label>
      <NoteField objectId={route?.id} text={note ?? route?.note} onChange={setNote} />
      <section className="rd-section" aria-label="规则">
        <div className="rd-heading">
          <b>规则</b>
          {splitMode && <button type="button" className="rd-link" disabled={deleting || !canSave}
            title="保存修改并拆成独立分流，保留当前线路" onClick={() => save(true)}>
            {splitMode === 'rulesets' ? '按规则集拆分' : '按主域名拆分'}
          </button>}
        </div>
        {!!rules.matches.length && <div className="rd-chips">
          {descriptions.map((d, i) => <span key={i} title={d.text}>
            <span>{d.text}</span>
            <button type="button" aria-label={'删除规则 ' + d.text} onClick={() => {
              setRules(r => ({ ...r, matches: r.matches.filter((_, j) => j !== i) }));
              setError('');
            }}><X size={13}/></button>
          </span>)}
        </div>}
        <div className="rd-input-row">
          <div className="rd-input">
            <input ref={input} aria-label="添加规则" value={typed} placeholder="域名、IP 或规则集链接"
              onChange={e => { setTyped(e.target.value); setOnline(''); setError(''); }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing && term) {
                  e.preventDefault(); append(term);
                }
              }} />
            {term && <button type="button" className="rd-icon" aria-label="加入规则" onClick={() => append(term)}><Plus size={16} /></button>}
          </div>
          <button type="button" className="rd-search" onClick={() => {
            if (!term) { setError('先输入要查找的服务名称。'); input.current?.focus(); return; }
            setOnline(term); setError('');
          }}><Search size={14}/>在线查找</button>
        </div>
        {!!suggestions.length && <div className="rd-suggestions">
          {suggestions.map(rs => <button key={rs.id} type="button" onClick={() => append(rs)}>{rs.name}<Plus size={14}/></button>)}
        </div>}
        {online && <div className="rd-online">
          <PublicRules query={online} target={target} onBack={() => setOnline('')} onChoose={append}/>
        </div>}
        {error && <p role="alert">{error}</p>}
      </section>

      <section className="rd-section">
        <div className="rd-heading"><b id="rd-line">线路</b>
          <span className="rd-more">更多线路<ChevronDown size={13}/>
            <select aria-label="更多线路" value="" onChange={e => {
              const ref = lines.find(c => c.key === e.target.value)?.ref;
              if (!ref) return;
              if (sameExitRef(ref, defaultLine) && ref.kind !== 'builtin') select('fixed');
              else { setAlternative(ref); select('custom'); }
            }}><option disabled value="">选择线路</option>
              {lines.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          </span>
        </div>
        <div className="rd-lines" role="radiogroup" aria-labelledby="rd-line">
          {cards.map(({ id, label, note, icon: Icon = RouteIcon }) => (
            <label key={id} data-choice={id} className="rd-line">
              <input type="radio" name="rd-target" value={id} checked={selected === id}
                onChange={() => select(id)} />
              <Icon size={16} />
              <span><strong title={label}>{label}</strong><small title={note}>{note}</small></span>
              <span className="rd-tick">{selected === id && <Check size={11} strokeWidth={3}/>}</span>
            </label>
          ))}
        </div>
        {selected === 'node' && <select aria-label="选择节点" value={nodes.find(c => node && sameExitRef(c.ref, node))?.key ?? ''}
          onChange={e => setNode(nodes.find(c => c.key === e.target.value)?.ref)}>
          <option disabled value="">{nodes.length ? '选择节点…' : '暂无可用节点'}</option>
          {nodes.map(c => <option key={c.key} value={c.key}>{c.label} · {c.group}</option>)}
        </select>}
      </section>
      <section className="rd-preview">
        <b>路径预览{host && <span> · {host}</span>}</b>
        {chosen ? <TrafficPathBar hops={path} /> : '请选择线路'}
      </section>
    </div>
    <footer>
      {deleting && route ? <>
        <span>确认删除{exceptions ? '并移除 ' + exceptions + ' 条例外' : '这条分流'}？</span>
        <button type="button" onClick={() => setDeleting(false)}>取消</button>
        <button type="button" className="rd-delete" onClick={() => {
          onChange(p => deleteRoute(p, route.id, true).project); onClose();
        }}>确认删除</button>
      </> : <>
        {route && (mainRouteInDraft
          ? <span className="text-xs text-[var(--text-muted)]">仅可在主配置中删除</span>
          : <button type="button" className="rd-delete" onClick={() => setDeleting(true)}>删除分流</button>)}
        <button type="button" className="rd-save" disabled={!canSave} onClick={() => save()}>完成</button>
      </>}
    </footer>
  </dialog>;
}
