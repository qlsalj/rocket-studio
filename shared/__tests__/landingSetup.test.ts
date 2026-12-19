import { describe, expect, it } from 'vitest';
import { isInfoNodeName } from '../shadowrocket-spec';
import { createEmptyProject } from '../model/defaults';
import { addPolicy, addRoute, addSubscription } from '../model/ops';
import {
  applyLandingSetup,
  applyLandingBatch,
  suggestedRelay,
  buildFrontFilterForRegions,
  countFilterMatchedNodes,
  getAvailableFrontRegions,
  suggestFrontPolicyName,
  suggestLandingExitName,
} from '../model/landingSetup';
import type { Project } from '../model/types';

function makeProjectWithAirportAndVps(): Project {
  let p = createEmptyProject('测试项目');
  p = addSubscription(p, {
    id: 'sub-airport',
    name: 'sub.airport.example',
    kind: 'airport',
    urlSecretRef: 'sec-airport',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '剩余流量：100GB', type: 'trojan', region: 'OTHER' },
        { name: '到期：2026-12-25', type: 'trojan', region: 'OTHER' },
        { name: '🇭🇰 Hong Kong 01', type: 'trojan', region: 'HK' },
        { name: '🇭🇰 Hong Kong 02', type: 'trojan', region: 'HK' },
        { name: '🇯🇵 Japan 01', type: 'trojan', region: 'JP' },
        { name: '🇺🇸 United States 06', type: 'trojan', region: 'US' },
      ],
    },
  });
  p = addSubscription(p, {
    id: 'sub-vps',
    name: 'hinet-edge',
    kind: 'landing',
    urlSecretRef: 'sec-vps',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '剩余流量: 1991G', type: 'vless', region: 'OTHER' },
        { name: '到期: 2027-01-10', type: 'vless', region: 'OTHER' },
        { name: '🇹🇼 HiNet 香港中转', type: 'vless', region: 'TW' },
        { name: '🇹🇼 HiNet 直连 Hy2', type: 'hysteria2', region: 'TW' },
        { name: '🇺🇸 AT&T 美西', type: 'vless', region: 'US' },
      ],
    },
  });
  p = addPolicy(p, {
    id: 'pol-auto',
    name: 'Auto',
    type: 'url-test',
    members: [
      {
        kind: 'filter',
        filter: { subscriptionIds: ['sub-airport'], keywordGroups: [], excludeKeywords: [] },
      },
    ],
  });
  p = addRoute(p, {
    id: 'route-ai',
    name: 'AI',
    matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'openai.com' }],
    target: { kind: 'policy', policyId: 'pol-auto' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'route-gh',
    name: 'GitHub.io',
    matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'github.io' }],
    target: { kind: 'policy', policyId: 'pol-auto' },
    enabled: true,
  });
  return p;
}

describe('isInfoNodeName', () => {
  it('identifies traffic/expiry/announcement pseudo-nodes and preserves real VPS/airport nodes', () => {
    expect(isInfoNodeName('剩余流量: 1991G')).toBe(true);
    expect(isInfoNodeName('剩余流量 1991G')).toBe(true);
    expect(isInfoNodeName('到期: 2027-01-10')).toBe(true);
    expect(isInfoNodeName('到期 2027-01-10')).toBe(true);
    expect(isInfoNodeName('距离下次重置剩余：6 天')).toBe(true);
    expect(isInfoNodeName('套餐到期：2026-12-25')).toBe(true);
    expect(isInfoNodeName('官网: example.com')).toBe(true);
    expect(isInfoNodeName('Expire: 2027-01-10')).toBe(true);
    expect(isInfoNodeName('Remaining Traffic: 100GB')).toBe(true);

    expect(isInfoNodeName('🇹🇼 HiNet 香港中转')).toBe(false);
    expect(isInfoNodeName('🇹🇼 HiNet 直连 Hy2')).toBe(false);
    expect(isInfoNodeName('🇹🇼 HiNet 直连 Reality')).toBe(false);
    expect(isInfoNodeName('🇹🇼 HiNet CF 套壳')).toBe(false);
    expect(isInfoNodeName('🇺🇸 AT&T 美西')).toBe(false);
    expect(isInfoNodeName('🇭🇰 Hong Kong 01')).toBe(false);
  });
});

describe('applyLandingSetup', () => {
  it('discovers available airport front regions excluding info nodes and builds matching filters', () => {
    const p = makeProjectWithAirportAndVps();
    const regions = getAvailableFrontRegions(p, ['sub-airport']);
    expect(regions).toEqual([
      { code: 'HK', label: '香港', count: 2 },
      { code: 'JP', label: '日本', count: 1 },
      { code: 'US', label: '美国', count: 1 },
    ]);

    const hkJpFilter = buildFrontFilterForRegions(['sub-airport'], ['HK', 'JP']);
    expect(countFilterMatchedNodes(p, hkJpFilter)).toBe(3);

    const allFilter = buildFrontFilterForRegions(['sub-airport'], []);
    // 6 nodes minus 2 info nodes = 4 real nodes
    expect(countFilterMatchedNodes(p, allFilter)).toBe(4);

    expect(suggestFrontPolicyName(['HK'])).toBe('香港前置');
    expect(suggestFrontPolicyName(['HK', 'JP'])).toBe('香港日本前置');
    expect(suggestLandingExitName('🇹🇼 HiNet 直连 Hy2')).toBe('🇹🇼 HiNet 直连 Hy2 出口');
  });

  it('atomically creates a regional fallback front policy, chain, rewires routes, and adds new routes', () => {
    const p = makeProjectWithAirportAndVps();
    const res = applyLandingSetup(p, {
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 直连 Hy2' },
      connectionMode: 'chain',
      exitName: 'HiNet 台湾家宽',
      front: {
        mode: 'new-filter',
        name: '香港前置',
        policyType: 'fallback',
        subscriptionIds: ['sub-airport'],
        regionCodes: ['HK'],
      },
      routeIds: ['route-ai', 'route-gh'],
      newRoutes: [
        {
          name: 'claude.ai',
          matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'claude.ai' }],
        },
      ],
    });

    expect(res.createdFrontPolicyId).toBeTruthy();
    expect(res.createdChainId).toBeTruthy();
    expect(res.exitRef).toEqual({ kind: 'chain', chainId: res.createdChainId });
    expect(res.updatedRouteIds).toEqual(['route-ai', 'route-gh']);
    expect(res.createdRouteIds).toHaveLength(1);

    const frontPol = res.project.policies.find((x) => x.id === res.createdFrontPolicyId);
    expect(frontPol?.name).toBe('香港前置');
    expect(frontPol?.type).toBe('fallback');
    expect(frontPol?.role).toBe('front');

    const chain = res.project.chains.find((x) => x.id === res.createdChainId);
    expect(chain?.name).toBe('HiNet 台湾家宽');
    expect(chain?.via).toEqual({ kind: 'policy', policyId: res.createdFrontPolicyId });
    expect(chain?.landing).toEqual({
      kind: 'sub',
      subscriptionId: 'sub-vps',
      nodeName: '🇹🇼 HiNet 直连 Hy2',
    });

    for (const rid of ['route-ai', 'route-gh', res.createdRouteIds[0]]) {
      const route = res.project.routes.find((r) => r.id === rid);
      expect(route?.target).toEqual({ kind: 'chain', chainId: res.createdChainId });
    }
  });

  it('supports direct VPS exit mode without creating unnecessary front policy or chain', () => {
    const p = makeProjectWithAirportAndVps();
    const res = applyLandingSetup(p, {
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 香港中转' },
      connectionMode: 'direct',
      routeIds: ['route-ai'],
    });

    expect(res.createdFrontPolicyId).toBeUndefined();
    expect(res.createdChainId).toBeUndefined();
    expect(res.project.chains).toHaveLength(0);
    expect(res.exitRef).toEqual({
      kind: 'node',
      node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 香港中转' },
    });
    expect(res.project.routes.find((r) => r.id === 'route-ai')?.target).toEqual(res.exitRef);
  });
  it('adds the new exit to an existing group as its first member and leaves that group\'s routes on it', () => {
    let p = makeProjectWithAirportAndVps();
    p = addPolicy(p, {
      id: 'pol-ai',
      name: 'AI',
      type: 'select',
      members: [
        { kind: 'builtin', name: 'PROXY' },
        { kind: 'policy', policyId: 'pol-auto' },
      ],
    });
    p = {
      ...p,
      routes: p.routes.map((r) =>
        r.id === 'route-ai' ? { ...r, target: { kind: 'policy' as const, policyId: 'pol-ai' } } : r,
      ),
    };

    const res = applyLandingSetup(p, {
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 美西' },
      connectionMode: 'chain',
      front: {
        mode: 'new-filter',
        name: '美国前置',
        policyType: 'fallback',
        subscriptionIds: ['sub-airport'],
        regionCodes: ['US'],
      },
      policyIds: ['pol-ai'],
    });

    expect(res.updatedPolicyIds).toEqual(['pol-ai']);
    expect(res.skippedPolicyIds).toEqual([]);
    expect(res.updatedRouteIds).toEqual([]);
    const ai = res.project.policies.find((x) => x.id === 'pol-ai');
    expect(ai?.members[0]).toEqual({ kind: 'chain', chainId: res.createdChainId });
    expect(ai?.members).toHaveLength(3);
    expect(res.project.routes.find((r) => r.id === 'route-ai')?.target).toEqual({
      kind: 'policy',
      policyId: 'pol-ai',
    });
  });

  it('skips a group that is the new chain\'s own front, which would make it depend on itself', () => {
    const p = makeProjectWithAirportAndVps();
    const res = applyLandingSetup(p, {
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 美西' },
      connectionMode: 'chain',
      front: { mode: 'existing', via: { kind: 'policy', policyId: 'pol-auto' } },
      policyIds: ['pol-auto'],
    });

    expect(res.updatedPolicyIds).toEqual([]);
    expect(res.skippedPolicyIds).toEqual(['pol-auto']);
    expect(p.policies.find((x) => x.id === 'pol-auto')?.members).toEqual(
      res.project.policies.find((x) => x.id === 'pol-auto')?.members,
    );
  });
});

describe('independent landing drafts', () => {
  it('pairs by relay name and keeps manual nodes separate from the automatic group', () => {
    const p = makeProjectWithAirportAndVps();
    const hk = '🇹🇼 HiNet 香港中转';
    const jp = '🇹🇼 HiNet 日本中转';
    p.subscriptions[1].cache!.nodes.push({ name: jp, type: 'ss' });
    expect([hk, jp].map(suggestedRelay)).toEqual(['HK', 'JP']);
    const result = applyLandingBatch(p, [
      {
        landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: hk },
        connectionMode: 'chain',
        front: { mode: 'new-filter', name: '香港', policyType: 'fallback', subscriptionIds: ['sub-airport'], regionCodes: ['HK'] },
      },
      {
        landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: jp },
        connectionMode: 'chain',
        front: { mode: 'new-nodes', name: '日本', policyType: 'fallback',
          nodes: [{ kind: 'sub', subscriptionId: 'sub-airport', nodeName: '🇯🇵 Japan 01' }] },
      },
    ]);
    const groups = result.project.policies.slice(-2);
    expect(groups.map(g => g.members[0].kind)).toEqual(['filter', 'node']);
    expect(result.project.chains.map(c => c.via)).toEqual(groups.map(g => ({ kind: 'policy', policyId: g.id })));
    expect(p.chains).toHaveLength(0);
  });

  it('rejects conflicting bindings instead of overwriting the first one', () => {
    const p = makeProjectWithAirportAndVps();
    expect(() => applyLandingBatch(p, ['A', 'B'].map(name => ({
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: name },
      connectionMode: 'direct', routeIds: ['route-ai'],
    })))).toThrow('同一分流');
    expect(p.routes[0].target.kind).toBe('policy');
  });
});
