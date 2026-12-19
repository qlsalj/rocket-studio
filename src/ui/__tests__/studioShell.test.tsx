import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addPolicy } from '@shared/model/ops';
import { PolicyMembersSection } from '../policy/PolicyMembersSection';
import { AgentAccessModal } from '../AgentAccessModal';
import { TopBar } from '../TopBar';
import { LineRoutes } from '../LineRoutes';

const noop = () => {};
const project = { ...createEmptyProject(), name: 'Workshop' };

describe('compact workspace', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { platform: 'MacIntel', key: '⌘K', isDraft: true },
    { platform: 'Linux x86_64', key: 'Ctrl K', isDraft: false },
    { platform: 'Win32', key: 'Ctrl K', isDraft: true },
  ])('shows the command shortcut and draft status on $platform', ({ platform, key, isDraft }) => {
    vi.stubGlobal('navigator', { platform });
    const html = renderToStaticMarkup(<TopBar
      project={project} isDraft={isDraft} tab="routes" tester={<input placeholder="测试域名或 IP" />}
      saveStatus="saved" saveError={null} canUndo canRedo
      onOpenMcp={noop} onCommands={noop} onTab={noop} onDraft={noop} onBackHome={noop}
      onRenameProject={noop} onExportProjectFile={noop} onNewProject={noop}
      onUndo={noop} onRedo={noop} onSaveNow={noop} onOpenExport={noop}
    />);
    expect(html.match(/<header/g)).toHaveLength(1);
    expect(html).toMatch(/返回首页.*Workshop.*已保存.*分流.*拓扑.*测试域名或 IP.*命令面板.*草稿.*导出/);
    expect(html).toContain(`title="命令面板 (${key})">${key}</button>`);
    if (platform !== 'MacIntel') expect(html).not.toContain('⌘');
    expect(html.includes('草稿中')).toBe(isDraft);
    expect(html).not.toMatch(/撤销|重做|个提醒|小火箭|Shadowrocket|Mihomo|添加卡片|图层|Agent 接入|首选路径/);
  });

  it('labels the Agent access panel and switch consistently for screen readers', () => {
    const html = renderToStaticMarkup(<AgentAccessModal open onClose={noop} />);
    expect(html).toContain('aria-label="Agent 接入"');
    expect(html).toContain('>Agent 接入</h2>');
    expect(html).toContain('>允许 Agent 访问当前项目</span>');
    expect(html).toContain('role="switch" aria-label="允许 Agent 访问当前项目"');
  });

  it('keeps names and status on separate lines without losing reorder actions', () => {
    const p = addPolicy(project, { name: 'Pool', type: 'fallback', members: [
      { kind: 'builtin', name: 'DIRECT' }, { kind: 'builtin', name: 'PROXY' },
    ] });
    const html = renderToStaticMarkup(<PolicyMembersSection project={p} policy={p.policies[0]}
      onChangeProject={noop} onSelect={noop} update={noop} />);
    expect(html.match(/policy-member-name truncate/g)).toHaveLength(2);
    expect(html).toMatch(/直连（DIRECT）<\/span>.*主用/);
    expect(html).toContain('title="下移"');
    expect(html).toContain('title="移除"');
  });

  it('keeps FINAL visible on a new project without adding a route', () => {
    const html = renderToStaticMarkup(<LineRoutes project={project} main={project} draft={false}
      onChange={noop} onEdit={noop} onCloseSearch={noop} onSelect={noop} />);
    expect(html).toMatch(/<table.*<th>名称<\/th><th>规则<\/th><th>线路<\/th>/);
    expect(html).toMatch(/<tfoot>.*其他.*FINAL.*默认线路.*<\/tfoot>/);
    expect(project.routes).toEqual([]);
  });
});
