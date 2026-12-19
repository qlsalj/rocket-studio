import { describe, expect, it } from 'vitest';
import { compileShadowrocketRegex, isInfoNodeName } from '../shadowrocket-spec';
import { usableNodeCount } from '../subscription/cache';
import { subscriptionNotice } from '../subscription/userinfo';
import {
  compileShadowrocketFilterRegex, compileSubscriptionFilter, isRe2Compatible, matchNodesByFilter,
} from '../compile/filters';
import type { NodeFilter, Subscription } from '../model/types';

const banner = '流量 120G / 300G | 2027-02-14 到期';
const nodes = (notices: string[], count = 11) =>
  [...notices, ...Array.from({ length: count }, (_, i) => '香港 IEPL ' + (i + 1) + ' | 1x')]
    .map(name => ({ name, type: 'ss' }));
const filter: NodeFilter = { subscriptionIds: ['snail'], keywordGroups: [], excludeKeywords: [] };
const snail: Subscription = {
  name: 'Snail', id: 'snail', kind: 'airport', urlSecretRef: 'ref', updateIntervalHours: 24,
  shadowrocketMode: 'app', cache: { fetchedAt: '', nodes: nodes([banner]) },
};

describe('subscription status banners', () => {
  it('recognises subscription metadata without hiding real nodes or showing arbitrary text', () => {
    for (const name of [banner, '剩余: 77GB', '已用 800 MB', '重置：21天', '套餐 专享', '到期: 12 天', '过期',
      '官网 https://example.org', '公告 请更新', 'Expire: 2027/01/01', 'Traffic 20 GB', 'RESET IN 9 days',
      '1.5T/3TB', '130 GB / 300 GB', '2027-01-01', '2027/12/01']) expect(isInfoNodeName(name), name).toBe(true);
    for (const name of ['香港 IEPL 01 | 1x', '香港 10Gbps', '香港 10G / 10Gbps', 'HK 2026-01-12', 'Hong Kong | 5G'])
      expect(isInfoNodeName(name), name).toBe(false);
    expect(subscriptionNotice(nodes([banner]))).toBe('120G / 300G · 2027-02-14 到期');
    expect(subscriptionNotice(nodes(['剩余流量：85.3 GB', '套餐到期：2027/03/01', '官网 cloudsail.example'])))
      .toBe('剩余 85.3GB · 2027-03-01 到期');
    expect(subscriptionNotice(nodes(['公告 重要信息', '重置 2027-01-01', '2027/02/30']))).toBe('');
  });

  it('agrees on displayed and unfiltered auto-group counts', () => {
    for (const [rows, count] of [
      [nodes([banner]), 11],
      [nodes(['剩余流量：85.3 GB', '距离下次重置剩余：12 天', '套餐到期：2027-03-01', '官网 cloudsail.example'], 19), 19],
      [nodes(['官网 flashnet.example', 'Traffic 120 GB']), 11],
    ] as const) {
      expect(usableNodeCount(rows)).toBe(count);
      expect(matchNodesByFilter(rows, filter)).toHaveLength(count);
    }
  });

  it('excludes updated banners in both compilers without copying their contents', () => {
    const sources = new Map([[snail.id, snail]]);
    const { include, exclude } = compileSubscriptionFilter(filter, sources);
    expect(exclude).toBeDefined();
    expect(isRe2Compatible(exclude!)).toBe(true);
    expect(exclude).not.toMatch(/,|120G|2027/);
    const mihomoExclude = compileShadowrocketRegex(exclude!);
    const shadowrocketInclude = compileShadowrocketRegex(compileShadowrocketFilterRegex(include, exclude));
    for (const name of [banner, '流量 121g / 300g | 2027-02-14 到期']) {
      expect(mihomoExclude.test(name)).toBe(true);
      expect(shadowrocketInclude.test(name)).toBe(false);
    }
    expect(shadowrocketInclude.test('香港 IEPL 01 | 1x')).toBe(true);
    expect(compileSubscriptionFilter({ ...filter, subscriptionIds: ['other'] }, sources).exclude).toBeUndefined();
    const global = compileSubscriptionFilter({ ...filter, subscriptionIds: ['other'], excludeRegex: '^ABC' }, sources, true);
    const globalExclude = compileShadowrocketRegex(global.exclude!);
    expect(globalExclude.test('ABC')).toBe(true);
    expect(globalExclude.test('abc')).toBe(false);
    expect(globalExclude.test(banner)).toBe(true);
  });
});
