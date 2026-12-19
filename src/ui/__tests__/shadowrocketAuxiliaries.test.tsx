import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ShadowrocketAuxiliaries } from '../ShadowrocketAuxiliaries';

describe('auxiliary disclosure', () => {
  it('shows actual names and why groups are required, hiding any links in names', () => {
    const markup = renderToStaticMarkup(<ShadowrocketAuxiliaries groups={[
      { kind: 'pool', name: '辅助 · 智能香港 · Snail 蜗牛', subscriptionName: 'Snail 蜗牛',
        purpose: '香港节点池', usedBy: ['智能香港'] },
      { kind: 'node', name: '节点 https://secret.invalid/key', subscriptionName: 'B',
        purpose: '指定节点「香港」', usedBy: ['AI', 'Chat'] },
    ]} />);
    expect(markup).toContain('<details');
    expect(markup).toContain('辅助 · 智能香港 · Snail 蜗牛');
    expect(markup).toContain('Snail 蜗牛 · 香港节点池，供「智能香港」使用');
    expect(markup).toContain('同名节点');
    expect(markup).not.toContain('secret.invalid');
    expect(renderToStaticMarkup(<ShadowrocketAuxiliaries groups={[]} />)).toBe('');
  });
});

it('keeps the before/after disclosure and per-line counts when every auxiliary disappears', () => {
  const markup = renderToStaticMarkup(<ShadowrocketAuxiliaries groups={[]} before={12}
    pools={[{ policyName: '香港', merged: true, candidateCount: 5, subscriptionNames: ['蜗牛', '闪电'] }]}
    useHomeSubscriptions onUseHomeSubscriptions={() => {}} />);
  expect(markup).toContain('已从 12 个合并为 0 个');
  expect(markup).toContain('合并同一条件的首页订阅');
  expect(markup).toContain('香港 · 5 个候选节点');
  expect(markup).toContain('蜗牛 → 闪电');
});

it('shows only the current total unless merging removes groups', () => {
  const groups = Array.from({ length: 12 }, (_, i) => ({
    kind: 'pool' as const, name: `辅助 ${i}`, subscriptionName: '蜗牛', purpose: '节点池', usedBy: ['香港'],
  }));
  const render = (before: number) => renderToStaticMarkup(
    <ShadowrocketAuxiliaries groups={groups} before={before} />,
  );
  expect(render(12)).toContain('辅助分组 · 12 个');
  expect(render(12)).not.toMatch(/合并前|合并后|合并为/);
  expect(render(10)).not.toMatch(/合并前|合并后|合并为/);
  expect(render(14)).toContain('已从 14 个合并为 12 个');
});

it('explains full-subscription conversion without an empty disclosure', () => {
  const markup = renderToStaticMarkup(<ShadowrocketAuxiliaries groups={[]} before={62} />);
  expect(markup).toContain('已从 62 个合并为 0 个');
  expect(markup).toContain('整个订阅');
  expect(markup).not.toContain('<details');
});

it('keeps Home as the source even with merging off', () => {
  const markup = renderToStaticMarkup(<ShadowrocketAuxiliaries
    groups={[{ kind: 'pool', name: '香港 A', subscriptionName: 'A', purpose: '香港节点池', usedBy: ['香港'] }]}
    pools={[{ policyName: '香港', merged: false, subscriptionNames: ['A', 'B'] }]}
    useHomeSubscriptions={false} onUseHomeSubscriptions={() => {}} />);
  expect(markup).toContain('合并同一条件的首页订阅');
  expect(markup).toContain('按首页订阅分别筛选');
  expect(markup).not.toMatch(/按链接加载|自动获取|混入其他订阅/);
});
