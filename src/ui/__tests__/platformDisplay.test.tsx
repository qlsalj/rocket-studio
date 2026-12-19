import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addSubscription } from '@shared/model/ops';
import { usableNodeCount, usableNodes } from '@shared/subscription/cache';
import { formatAppDate, formatAppTime, shortcut, undoChangedMessage } from '@/lib/display';
import { clientReloadHint } from '../AgentAccessModal';
import { InspectorPanel } from '../InspectorPanel';
import { subscriptionAddedMessage } from '../LeftSidebar';
import { subscriptionSummary } from '../lineSidebar';

const noop = () => {};

describe('platform-specific display', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['MacIntel', '⌘', '⇧⌘Z', '⌘↵', '⌘Q', '⌘E'],
    ['Win32', 'Ctrl', 'Ctrl Shift Z', 'Ctrl Enter', 'Ctrl Q', 'Ctrl E'],
    ['Linux x86_64', 'Ctrl', 'Ctrl Shift Z', 'Ctrl Enter', 'Ctrl Q', 'Ctrl E'],
  ])('formats shortcut labels and reload hints on %s', (platform, mod, redo, enter, quit, exportKey) => {
    vi.stubGlobal('navigator', { platform });
    expect(shortcut()).toBe(mod);
    expect(shortcut('Z', { shift: true })).toBe(redo);
    expect(shortcut('Enter')).toBe(enter);
    expect(shortcut('E')).toBe(exportKey);
    expect(undoChangedMessage()).toContain(platform === 'MacIntel' ? '⌘Z' : 'Ctrl Z');
    expect(clientReloadHint({ id: 'claude-desktop', reloadHint: '重启' })).toContain('完全退出（' + quit + '）');
    expect(clientReloadHint({ id: 'claude-code', reloadHint: '新开会话' })).toBe('新开会话');
  });

  it('uses Chinese calendar labels and the local 24-hour clock even with an English OS language', () => {
    vi.stubGlobal('navigator', { language: 'en-US' });
    const day = new Date(2026, 11, 19, 19, 57);
    expect(formatAppDate(day.toISOString(), { time: true })).toBe('12 月 19 日 19:57');
    expect(formatAppDate(day.getTime(), { year: true })).toBe('2026 年 12 月 19 日');
    expect(formatAppTime(new Date(2026, 11, 19, 0, 4))).toBe('00:04');
    expect(formatAppDate('invalid')).toBe('—');
  });

  it.each(['airport', 'landing'] as const)('uses the same seven usable nodes in every %s subscription summary', kind => {
    const nodes = ['剩余流量：26 GB', '到期时间：2099-12-19', ...Array.from({ length: 7 }, (_, i) => '香港 ' + (i + 1))]
      .map(name => ({ name, type: 'ss' }));
    const project = addSubscription(createEmptyProject(), {
      id: 'test', name: 'TestAir', kind, urlSecretRef: 'test',
      cache: { nodes, fetchedAt: new Date(2026, 11, 19, 19, 57).toISOString() },
    });
    expect(usableNodes(nodes)[0].name).toBe('香港 1');
    expect(usableNodeCount(nodes.slice(0, 2))).toBe(0);
    expect(subscriptionAddedMessage('TestAir', nodes)).toBe('已添加订阅「TestAir」（7 个节点）');
    expect(subscriptionSummary(project.subscriptions[0])).toContain('7 个节点');
    const html = renderToStaticMarkup(<InspectorPanel
      project={project} secrets={{}} selected={{ kind: 'subscription', id: 'test' }}
      onSelect={noop} onSetSecret={async () => {}} onChangeProject={noop} onRequestDeleteChain={noop}
    />);
    expect(html).toContain('缓存节点 7 个');
    expect(html).toContain('上次成功 12 月 19 日 19:57');
    if (kind === 'landing') expect(html).toContain('7 个节点 · 0 条线路');
    expect(project.subscriptions[0].cache?.nodes).toHaveLength(9);
  });
});
