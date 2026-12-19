import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import type { NodeRef, PolicyMember, Subscription } from '@shared/model/types';
import {
  applySubscriptionFilter,
  buildSubscriptionNodeItems,
  countMatchingNodes,
  groupMembers,
  matchedLandingChains,
  moveMembers,
  subscriptionFilter,
  toggleSingleNodeMember,
  updateMemberFilter,
  removeMembers,
} from '../memberOps';

function source(id: string, kind: Subscription['kind'], names: string[]): Subscription {
  return {
    id,
    name: id,
    kind,
    urlSecretRef: id,
    updateIntervalHours: 24,
    shadowrocketMode: 'app',
    cache: { fetchedAt: '', nodes: names.map((name) => ({ name, type: 'ss' })) },
  };
}
const landing = source('vps', 'landing', ['A', 'B', '剩余流量: 1 GB']);
const airport = source('air', 'airport', ['A', 'hk 01', 'HK 02', 'JP 01', 'Official Site', '剩余流量: 1 GB']);
const node = (nodeName: string, subscriptionId = 'vps'): NodeRef => ({
  kind: 'sub',
  nodeName,
  subscriptionId,
});
const a = { kind: 'node', node: node('A') } as const;
const b = { kind: 'node', node: node('B') } as const;
const other = { kind: 'node', node: node('A', 'air') } as const;
const filter = subscriptionFilter('vps', '', '');
const shared = {
  kind: 'filter',
  filter: { ...filter, subscriptionIds: ['air', 'vps'] },
} satisfies PolicyMember;

describe('策略组单节点保护', () => {
  const original: PolicyMember[] = [a, shared, other, b];
  it('添加筛选时共存，保留原顺序和跨订阅筛选', () => {
    for (const include of ['', 'A']) {
      const draft = subscriptionFilter('vps', include, '');
      expect(applySubscriptionFilter(original, 'vps', 'coexist', draft)).toEqual([
        a,
        shared,
        other,
        b,
        { kind: 'filter', filter: draft },
      ]);
    }
  });
  it('在筛选编辑器勾选或取消来源订阅时保留显式单节点', () => {
    const single = [a, { kind: 'filter', filter }, other, b] satisfies PolicyMember[];
    const selected = updateMemberFilter(single, 1, shared.filter);
    expect(selected).toEqual(original);
    expect(updateMemberFilter(selected, 1, filter)).toEqual(single);
    expect(removeMembers(selected, { start: 1, size: 1 })).toEqual([a, other, b]);
  });
  it('明确替换时只替换本订阅的显式节点，保留首选位置', () => {
    expect(applySubscriptionFilter(original, 'vps', 'replace', filter)).toEqual([
      { kind: 'filter', filter },
      shared,
      other,
    ]);
    expect(original).toEqual([a, shared, other, b]);
  });
  it('勾选和取消只改变目标节点，不影响筛选和其他来源的同名节点', () => {
    const remaining = toggleSingleNodeMember(original, node('A'));
    expect(remaining).toEqual([shared, other, b]);
    expect(toggleSingleNodeMember(remaining, node('A'))).toEqual([...remaining, a]);
  });
  it('连续节点可以整组移动，保持组内次序', () => {
    const members = [a, b, shared, other];
    const [batch, single] = groupMembers(members);
    expect(moveMembers(members, batch, single)).toEqual([shared, a, b, other]);
    expect(moveMembers(members, single, batch)).toEqual([shared, a, b, other]);
  });
});

describe('落地链路占用', () => {
  const project = createEmptyProject();
  project.subscriptions = [landing, airport];
  project.chains = ['住宅', '备用'].map((name) => ({
    id: name,
    name,
    landing: node('A'),
    via: { kind: 'builtin', name: 'PROXY' },
  }));
  it('过滤信息节点，同名不同来源保持可选，列出所有占用链路', () => {
    const items = buildSubscriptionNodeItems(project, landing, []);
    expect(items.map((i) => i.name)).toEqual(['A', 'B']);
    expect(items[0]).toMatchObject({
      disabled: true,
      checked: false,
      notice: '已用于链路「住宅」、「备用」',
    });
    expect(items[1].disabled).toBe(false);
    expect(buildSubscriptionNodeItems(project, { ...landing, id: 'other' }, [a])[0]).toMatchObject({
      disabled: false,
      checked: false,
    });
  });
  it('落地关键词筛选提示匹配到的链路，排除后不再提示', () => {
    expect(matchedLandingChains(project, landing, filter)).toEqual(['住宅', '备用']);
    expect(matchedLandingChains(project, landing, subscriptionFilter('vps', '', 'A'))).toEqual([]);
  });
  it('已有占用节点仅可取消，取消后禁止重选', () => {
    const [item] = buildSubscriptionNodeItems(project, landing, [a]);
    expect(item).toMatchObject({ checked: true, disabled: false });
    const next = toggleSingleNodeMember([a], item.nodeRef);
    expect(buildSubscriptionNodeItems(project, landing, next)[0].disabled).toBe(true);
  });
  it('缓存丢失后仍允许取消历史节点', () => {
    expect(buildSubscriptionNodeItems(project, { ...landing, cache: undefined }, [a])[0]).toMatchObject({
      name: 'A',
      checked: true,
      disabled: false,
    });
  });
});

it('机场实时匹配仅计当前来源，支持大小写、包含、排除及空缓存，排除信息节点', () => {
  const project = createEmptyProject();
  project.subscriptions = [airport, landing];
  const count = (inc: string, exc = '') => countMatchingNodes(project, subscriptionFilter('air', inc, exc));
  expect(count('')).toBe(4);
  expect(count('HK')).toBe(2);
  expect(count('hk， JP', '02')).toBe(2);
  expect(count('hk, jp', '01，02')).toBe(0);
  expect(count('Official')).toBe(0);
  project.subscriptions = [{ ...airport, cache: undefined }];
  expect(count('')).toBe(0);
});
