import type { Project } from '@shared/model/types';
import { routeSummary } from './routeSummary';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Command, CornerDownLeft, Search, X } from 'lucide-react';
import {
  commandGroups, commandSections, recentCommandIds, rememberCommand, type CommandGroup, type StudioCommand,
} from './commandModel';
import './commandPalette.css';

export type { CommandGroup, StudioCommand } from './commandModel';

export function CommandPalette({ title, items, onClose, projectId, project }: {
  title: string;
  items: StudioCommand[];
  onClose: () => void;
  projectId?: string;
  project?: Pick<Project, 'name' | 'routes'>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const main = title === '命令面板';
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<CommandGroup>('常用');
  const [expanded, setExpanded] = useState(false);
  const [index, setIndex] = useState(0);
  const history = useMemo(() => main ? recentCommandIds(projectId) : [], [main, projectId]);
  const { sections, more } = commandSections(items, query, main ? group : null, history, expanded);
  const matches = sections.flatMap(s => s.items);
  const active = Math.min(index, matches.length - 1);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.focus();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (active <= 0) list.current?.scrollTo(0, 0);
    else list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [active, query, group]);

  function trigger(command: StudioCommand) {
    if (main) rememberCommand(projectId, command.id);
    onClose();
    command.action();
  }
  function selectGroup(next: CommandGroup) {
    setQuery('');
    setGroup(next);
    setExpanded(false);
    setIndex(0);
    input.current?.focus();
  }
  let offset = 0;
  return <dialog className="studio-palette" ref={dialog} aria-label={title}
    onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    onCancel={e => { e.preventDefault(); onClose(); }}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || !matches.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        input.current?.focus();
        setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
      } else if (e.key === 'Enter' && e.target === input.current) {
        e.preventDefault();
        trigger(matches[active]);
      }
    }}>
    <div className="studio-palette-query">
      <Search size={16} aria-hidden="true" />
      <input ref={input} role="combobox" placeholder={main ? '搜索命令或线路' : title}
        aria-label={title} aria-controls={id} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? id + '-' + active : undefined}
        value={query} onChange={e => { setQuery(e.target.value); setIndex(0); setExpanded(false); }} />
      <button onClick={onClose} aria-label="关闭"><X size={16} /></button>
    </div>
    {main && project && <div className="flex items-center gap-3 px-4 pt-3 text-xs text-[var(--text-muted)]" role="group" aria-label="项目信息">
      <span className="min-w-0 flex-1 truncate" title={project.name}>{project.name}</span>
      <span>{routeSummary(project.routes)}</span>
    </div>}
    {main && <div className="command-groups" role="group" aria-label="命令分类">
      {commandGroups.map(name => <button type="button" key={name}
        aria-pressed={!query.trim() && group === name}
        onClick={() => selectGroup(name)}>{name}</button>)}
    </div>}
    <div className="command-results" ref={list} role="listbox" id={id} aria-label={title}>
      {sections.map(section => section.items.length > 0 && (
        <div key={section.name} role="group" aria-label={section.name || title}>
          {section.name && (sections.length > 1 || query.trim()) &&
            <div className="command-heading" aria-hidden="true">{section.name}</div>}
          {section.items.map(item => {
            const i = offset++;
            const Icon = item.icon ?? Command;
            const shortcut = main ? item.shortcut : item.detail;
            return <button type="button" role="option" tabIndex={-1} key={item.id ?? i} id={id + '-' + i}
              aria-label={item.label} aria-selected={active === i}
              onMouseMove={() => setIndex(i)}
              onMouseDown={e => e.preventDefault()} onClick={() => trigger(item)}>
              <Icon size={16} aria-hidden="true" />
              <span className="command-label">{item.label}</span>
              {shortcut ? <small>{shortcut}</small>
                : active === i && <CornerDownLeft size={14} aria-hidden="true" />}
            </button>;
          })}
        </div>
      ))}
    </div>
    {more > 0 && <button className="command-more" type="button" onClick={() => {
      setExpanded(true);
      setIndex(matches.length);
      input.current?.focus();
    }}>显示其余 {more} 项</button>}
    {!matches.length && <p role="status" className="p-4 text-center text-[var(--text-muted)]">无匹配项</p>}
  </dialog>;
}

export function DiscardDraftDialog({ name, onClose, onConfirm }: {
  name: string; onClose: () => void; onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog className="studio-discard" ref={ref} aria-label="丢弃草稿" onCancel={onClose}>
    <h2>丢弃「{name}」？</h2>
    <div className="studio-actions">
      <button onClick={onClose}>取消</button>
      <button style={{ color: 'var(--danger)' }} onClick={onConfirm}>丢弃</button>
    </div>
  </dialog>;
}
