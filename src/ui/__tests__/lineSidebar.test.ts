import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addChain, addPolicy, addSubscription, setFinalExit } from '@shared/model/ops';
import type { Subscription } from '@shared/model/types';
import { sidebarLines, subscriptionSummary } from '../lineSidebar';

const policy = (policyId: string) => ({ kind: 'policy', policyId } as const);
const direct = { kind: 'builtin', name: 'DIRECT' } as const;

describe('line sidebar', () => {
  it('keeps lines and bare landing nodes visible and groups followers and front policies under All', () => {
    let p = addSubscription(createEmptyProject(), { id: 'vps', name: 'Landing', kind: 'landing', urlSecretRef: 'vps' });
    p = addPolicy(p, { id: 'front', name: '香港前置', type: 'fallback', members: [direct] });
    p = addChain(p, {
      id: 'hk', name: '🇹🇼 Pool 香港中转 出口', via: policy('front'),
      landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'Relay' },
    });
    p = addPolicy(p, { id: 'pool', name: 'Pool', type: 'fallback', members: [
      { kind: 'chain', chainId: 'hk' }, { kind: 'node', node: { kind: 'sub', subscriptionId: 'vps', nodeName: 'Pool Entrance' } },
    ] });
    p = addPolicy(p, { id: 'ai', name: 'AI', type: 'select', members: [{ kind: 'chain', chainId: 'hk' }] });
    for (const id of ['Final', 'Media']) p = addPolicy(p, { id, name: id, type: 'select', members: [policy('pool')] });
    const { primary, rest } = sidebarLines(setFinalExit(p, policy('Final')));
    expect(primary.map(row => [row.title, row.detail, row.current])).toEqual([
      ['Pool', '故障转移 · 2 条线路', true],
      ['AI', '手动选择 · Pool 香港中转', false],
      ['香港中转', '经 香港前置', false],
      ['Entrance', '直连', false],
    ]);
    expect(rest.map(r => r.title)).toEqual(['香港前置', 'Final', 'Media']);
  });

  it('excludes traffic, expiry and reset notices from subscription counts', () => {
    const s: Subscription = {
      id: 'sub', name: 'A', kind: 'airport', urlSecretRef: 'ref', updateIntervalHours: 24, shadowrocketMode: 'app',
      cache: {
        nodes: ['Hong Kong 01', '剩余流量: 20G', '到期 2099-12-25', '距离下次重置剩余：6 天']
          .map(name => ({ name, type: 'ss' })), fetchedAt: '',
      },
    };
    expect(subscriptionSummary(s)).toBe('1 个节点');
    expect(subscriptionSummary({ ...s, kind: 'landing' })).toBe('1 个节点 · 落地');
    expect(subscriptionSummary({ ...s, cache: undefined })).toBe('未下载');
  });

  it('uses local dates for expiry in seconds or milliseconds and keeps landing role visible', () => {
    const date = new Date(2099, 11, 25).getTime();
    for (const expire of [date, date / 1000]) {
      const s: Subscription = {
        id: 'sub', name: 'A', kind: 'airport', urlSecretRef: 'ref', updateIntervalHours: 24, shadowrocketMode: 'app',
        cache: { nodes: [{ name: 'HK', type: 'ss' }], fetchedAt: '', userInfo: { expire } },
      };
      expect(subscriptionSummary(s)).toBe('1 个节点 · 12 月 25 日到期');
      expect(subscriptionSummary({ ...s, kind: 'landing' })).toBe('1 个节点 · 落地');
    }
  });
});
