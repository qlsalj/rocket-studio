import type { LucideIcon } from 'lucide-react';

export const commandGroups = ['常用', '线路与订阅', '视图', '工具'] as const;
export type CommandGroup = typeof commandGroups[number];

export interface StudioCommand {
  id?: string;
  label: string;
  group?: CommandGroup;
  icon?: LucideIcon;
  shortcut?: string;
  detail?: string;
  keywords?: string;
  action: () => void;
}

export const agentAccessCommand = {
  id: 'assistant',
  label: 'Agent 接入',
  group: '常用',
  keywords: 'aizs MCP 设置 mcp settings assistant 助手 agent 接入 jieru',
} as const;

const key = (projectId: string) => 'rocket.commands.recent.' + projectId;
const latest = (ids: string[]) => [...new Set(ids)].slice(0, 3);

export function recentCommandIds(projectId?: string): string[] {
  if (!projectId) return [];
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key(projectId)) ?? '[]');
    if (Array.isArray(ids)) return latest(ids.filter(id => typeof id === 'string' && id.length));
  } catch { /* The palette also works without storage. */ }
  return [];
}

export function rememberCommand(projectId?: string, id?: string) {
  if (!projectId || !id) return;
  try {
    localStorage.setItem(key(projectId), JSON.stringify(latest([id, ...recentCommandIds(projectId)])));
  } catch { /* A storage failure must not interrupt the selected action. */ }
}

function normalize(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

/** Search every available command, including those outside the current category. */
export function commandSections(items: StudioCommand[], query: string, category: CommandGroup | null,
  recent: string[], expanded: boolean) {
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  const matches = terms.length ? items.filter(item => {
    const text = normalize([item.label, item.keywords, item.detail, item.shortcut].join(' '));
    return terms.every(term => text.includes(term));
  }) : items;
  if (!category) return { sections: [{ name: '', items: matches }], more: 0 };

  const inGroup = (group: CommandGroup) => matches.filter(item => (item.group ?? '工具') === group);
  if (terms.length) {
    const sections = commandGroups.map(name => ({ name, items: inGroup(name) })).filter(s => s.items.length);
    return { sections, more: 0 };
  }
  if (category === '常用') {
    const history = latest(recent).flatMap(id => matches.find(item => item.id === id) ?? []);
    const common = inGroup('常用').filter(item => !history.includes(item));
    const sections = [
      { name: '最近使用', items: history },
      { name: '常用', items: common },
    ].filter(s => s.items.length);
    return { sections, more: 0 };
  }
  const group = inGroup(category);
  const visible = expanded ? group : group.slice(0, 5);
  return { sections: [{ name: category, items: visible }], more: group.length - visible.length };
}
