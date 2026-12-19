import { renderToStaticMarkup } from 'react-dom/server';
import { Plus } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette, type StudioCommand } from '../CommandPalette';
import { agentAccessCommand, commandSections, recentCommandIds, rememberCommand } from '../commandModel';

const noop = () => {};
const commands: StudioCommand[] = [
  { id: 'route', label: '添加分流', icon: Plus, group: '常用', shortcut: '⌘N', keywords: 'tjfl add route', action: noop },
  { id: 'sub', label: '添加订阅', group: '常用', keywords: 'tjdy add subscription', action: noop },
  { id: 'default', label: '更改默认线路', group: '常用', action: noop },
  { ...agentAccessCommand, action: noop },
  { id: 'front', label: '香港前置', group: '线路与订阅', action: noop },
  { id: 'layout', label: '自动排版', group: '视图', detail: '拓扑', action: noop },
  { id: 'issues', label: '诊断', group: '工具', detail: '高级', action: noop },
];
const ids = (query = '', history: string[] = []) => commandSections(commands, query, '常用', history, false)
  .sections.flatMap(section => section.items.map(item => item.id));

afterEach(() => vi.unstubAllGlobals());

describe('command palette', () => {
  it('opens with only common commands, and de-duplicates available recents by id', () => {
    expect(ids()).toEqual(['route', 'sub', 'default', 'assistant']);
    expect(ids(' ', ['issues', 'route', 'route', 'layout', 'sub']))
      .toEqual(['issues', 'route', 'layout', 'sub', 'default', 'assistant']);
    expect(ids('', ['removed', 'front', 'sub'])).toEqual(['front', 'sub', 'route', 'default', 'assistant']);
  });

  it('matches English, pinyin initials, labels and multiple words across groups', () => {
    expect(ids('  TJFL ')).toEqual(['route']);
    expect(ids('add')).toEqual(['route', 'sub']);
    expect(ids('ROUTE add')).toEqual(['route']);
    expect(ids('自动')).toEqual(['layout']);
    expect(ids('MCP')).toEqual(['assistant']);
    expect(ids('Agent 接入')).toEqual(['assistant']);
    expect(ids('does not exist')).toEqual([]);
  });

  it.each(['agent', '助手', 'mcp', '接入', 'jieru', 'aizs', 'settings', 'assistant'])(
    'finds Agent 接入 when searching for %s', query => {
      const { sections } = commandSections(commands, query, '常用', [], false);
      expect(sections.flatMap(section => section.items.map(item => item.label))).toEqual(['Agent 接入']);
    },
  );

  it('limits large categories while keeping all commands reachable through expansion or search', () => {
    const items = Array.from({ length: 8 }, (_, i) =>
      ({ id: 'line-' + i, label: '线路 ' + i, group: '线路与订阅' as const, action: noop }));
    const list = (query: string, expanded: boolean) => commandSections(items, query, '线路与订阅', [], expanded);
    expect(list('', false).more).toBe(3);
    expect(list('', false).sections[0].items).toHaveLength(5);
    expect(list('', true).sections[0].items).toHaveLength(8);
    expect(list('线路 7', false).sections[0].items).toEqual([items[7]]);
  });

  it('stores up to three stable command IDs independently for each project', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      setItem: (key: string, value: string) => data.set(key, value), getItem: (key: string) => data.get(key),
    });
    for (const id of ['route', 'layout', 'front', 'layout', 'issues']) rememberCommand('project-a', id);
    rememberCommand('project-b', 'default');
    rememberCommand('project-b', undefined);
    expect(recentCommandIds('project-a')).toEqual(['issues', 'layout', 'front']);
    expect(recentCommandIds('project-b')).toEqual(['default']);
    expect([...data.values()]).toEqual(['["issues","layout","front"]', '["default"]']);
    const html = renderToStaticMarkup(
      <CommandPalette projectId="project-a" title="命令面板" items={commands} onClose={noop} />);
    expect(html).toMatch(/最近使用.*诊断.*自动排版.*香港前置.*常用.*添加分流.*⌘N/);
    expect(html).not.toMatch(/高级|拓扑/);
    expect(html.match(/role="option"/g)).toHaveLength(7);
    expect(html).toContain('aria-activedescendant=');
  });

  it('ignores malformed or unavailable history storage', () => {
    vi.stubGlobal('localStorage', { getItem: () => '{', setItem: () => { throw Error('full'); } });
    expect(recentCommandIds('project')).toEqual([]);
    expect(() => rememberCommand('project', 'route')).not.toThrow();
  });

  it('keeps line creation independent of the main palette, including its helper labels', () => {
    const items = [{ label: '新建中转线路', detail: '前置与落地', action: noop }];
    const html = renderToStaticMarkup(<CommandPalette title="新建线路" items={items} onClose={noop} />);
    expect(html).toMatch(/新建中转线路.*前置与落地/);
    expect(html).not.toMatch(/命令分类|最近使用/);
  });
});
