import { describe, expect, it } from 'vitest';
import { buildExitPathDescription } from '../analysis/tester';
import { createEmptyProject } from '../model/defaults';
import { createSandboxBoard, LOCAL_DEVICE_KEY } from '../model/layerDraft';
import { findBoard } from '../model/layout';
import { addChain, addManualNode, addPolicy, addSubscription } from '../model/ops';
import { validateProject } from '../model/validate';
import { buildFrontFilterForRegions } from '../model/landingSetup';
import {
  applyMultiChainFallback,
  connectLocalDirectLanding,
  connectLocalEntry,
  connectOverviewCards,
  disconnectLocalEntry,
  disconnectOverviewWire,
  findChainsForLandingSub,
  findMatchingFrontPolicies,
  getPolicyChainMembers,
  parseCustomKeywordsInput,
  reconnectOverviewWire,
  STRATEGY_MECHANISM_DOCS,
} from '../model/wireOps';
import type { PolicyType, Project } from '../model/types';

function makeFixture(): Project {
  let p = createEmptyProject('连线测试');
  p = addSubscription(p, {
    id: 'sub-a',
    name: '机场A',
    kind: 'airport',
    urlSecretRef: 'sec-a',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '剩余流量：500G', type: 'trojan', region: 'OTHER' },
        { name: '🇭🇰 香港 01 IPLC', type: 'trojan', region: 'HK' },
        { name: '🇭🇰 香港 02', type: 'trojan', region: 'HK' },
        { name: '🇯🇵 日本 01', type: 'trojan', region: 'JP' },
      ],
    },
  });
  p = addSubscription(p, {
    id: 'sub-b',
    name: '机场B',
    kind: 'airport',
    urlSecretRef: 'sec-b',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [{ name: '🇸🇬 新加坡 01', type: 'trojan', region: 'SG' }],
    },
  });
  p = addSubscription(p, {
    id: 'sub-vps',
    name: '落地VPS',
    kind: 'landing',
    urlSecretRef: 'sec-vps',
    shadowrocketMode: 'app',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '到期: 2027-01-01', type: 'vless', region: 'OTHER' },
        { name: '🇹🇼 HiNet 家宽', type: 'vless', region: 'TW' },
        { name: '🇺🇸 AT&T 家宽', type: 'vless', region: 'US' },
      ],
    },
  });
  p = addManualNode(p, {
    id: 'mn-1',
    name: '自建落地',
    uriSecretRef: 'sec-mn-1',
    meta: { name: '自建落地', type: 'vless', region: 'US' },
  });
  p = addPolicy(p, {
    id: 'pol-ai',
    name: 'AI',
    type: 'select',
    members: [{ kind: 'builtin', name: 'PROXY' }],
  });
  p = addPolicy(p, {
    id: 'pol-front',
    name: '已有前置',
    type: 'fallback',
    role: 'front',
    members: [
      {
        kind: 'filter',
        filter: { subscriptionIds: ['sub-a'], keywordGroups: [['香港', 'HK']], excludeKeywords: ['剩余'] },
      },
    ],
  });
  return p;
}

describe('STRATEGY_MECHANISM_DOCS', () => {
  it('documents every PolicyType in Chinese and marks fallback as recommended for front transit', () => {
    const types: PolicyType[] = ['fallback', 'url-test', 'select', 'load-balance', 'random'];
    for (const t of types) {
      const doc = STRATEGY_MECHANISM_DOCS[t];
      expect(doc).toBeDefined();
      expect(doc.label.length).toBeGreaterThan(2);
      expect(doc.short.length).toBeGreaterThan(4);
      expect(doc.detail.length).toBeGreaterThan(8);
    }
    expect(STRATEGY_MECHANISM_DOCS.fallback.recommendedForFront).toBe(true);
    expect(STRATEGY_MECHANISM_DOCS.fallback.detail).toContain('优先使用列表中第一个可用节点');
    expect(STRATEGY_MECHANISM_DOCS['url-test'].detail).toContain('延迟最低');
    expect(STRATEGY_MECHANISM_DOCS['load-balance'].detail).toContain('Mihomo');
  });
});

describe('connectOverviewCards', () => {
  it('connects airport sub -> landing sub atomically creating fallback front policy + landing chain', () => {
    const p = makeFixture();
    const res = connectOverviewCards(p, 'sub:sub-a', 'sub:sub-vps', {
      landing: {
        landingNodeName: '🇹🇼 HiNet 家宽',
        frontRegions: ['HK'],
        frontKeywordGroups: parseCustomKeywordsInput('IPLC, IEPL'),
        frontStrategy: 'fallback',
        frontPolicyName: '香港专线前置',
        chainName: '台湾家宽出口',
      },
    });

    expect(res.changed).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.createdCardKeys).toHaveLength(2);
    expect(res.createdCardKeys[0]).toMatch(/^policy:/);
    expect(res.createdCardKeys[1]).toMatch(/^chain:/);

    const frontId = res.createdCardKeys[0].slice('policy:'.length);
    const chainId = res.createdCardKeys[1].slice('chain:'.length);
    const front = res.project.policies.find((x) => x.id === frontId);
    const chain = res.project.chains.find((x) => x.id === chainId);

    expect(front?.name).toBe('香港专线前置');
    expect(front?.type).toBe('fallback');
    expect(front?.role).toBe('front');
    expect(front?.members).toHaveLength(1);
    expect(front?.members[0].kind).toBe('filter');
    if (front?.members[0].kind === 'filter') {
      expect(front.members[0].filter.subscriptionIds).toEqual(['sub-a']);
      expect(front.members[0].filter.keywordGroups).toHaveLength(2);
      expect(front.members[0].filter.keywordGroups[1]).toEqual(['IPLC', 'IEPL']);
      expect(front.members[0].filter.excludeKeywords).toContain('剩余');
    }

    expect(chain?.name).toBe('台湾家宽出口');
    const path = buildExitPathDescription(res.project, { kind: 'chain', chainId });
    expect(path.segments.map((step) => step.label)).toEqual([
      '链路「台湾家宽出口」',
      expect.stringContaining('前置 香港专线前置'),
      '落地 🇹🇼 HiNet 家宽',
    ]);
    expect(path.summary).toMatch(/香港专线前置.*→ 落地 🇹🇼 HiNet 家宽/);
    expect(chain?.landing).toEqual({
      kind: 'sub',
      subscriptionId: 'sub-vps',
      nodeName: '🇹🇼 HiNet 家宽',
    });
    expect(chain?.via).toEqual({ kind: 'policy', policyId: frontId });
    expect(findChainsForLandingSub(res.project, 'sub-vps')).toHaveLength(1);
    expect(validateProject(res.project).filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('connects front policy -> landing sub creating a chain using that policy as via', () => {
    const p = makeFixture();
    const res = connectOverviewCards(p, 'policy:pol-front', 'sub:sub-vps', {
      landingNodeName: '🇺🇸 AT&T 家宽',
      chainName: '美西家宽',
    });

    expect(res.changed).toBe(true);
    expect(res.createdCardKeys).toHaveLength(1);
    const chainId = res.createdCardKeys[0].slice('chain:'.length);
    const chain = res.project.chains.find((c) => c.id === chainId);
    expect(chain?.name).toBe('美西家宽');
    expect(chain?.via).toEqual({ kind: 'policy', policyId: 'pol-front' });
    expect(chain?.landing).toEqual({
      kind: 'sub',
      subscriptionId: 'sub-vps',
      nodeName: '🇺🇸 AT&T 家宽',
    });
  });

  it('connects airport sub -> policy with default non-info filter and dedupes repeated calls', () => {
    const p = makeFixture();
    const first = connectOverviewCards(p, 'sub:sub-a', 'policy:pol-ai');
    expect(first.changed).toBe(true);
    const ai = first.project.policies.find((x) => x.id === 'pol-ai')!;
    const filterMember = ai.members.find((m) => m.kind === 'filter');
    expect(filterMember?.kind).toBe('filter');
    if (filterMember?.kind === 'filter') {
      expect(filterMember.filter.subscriptionIds).toEqual(['sub-a']);
      expect(filterMember.filter.excludeKeywords).toContain('剩余');
    }

    const dup = connectOverviewCards(first.project, 'sub:sub-a', 'policy:pol-ai');
    expect(dup.changed).toBe(false);

    // Passing options.front.frontStrategy updates target policy type even when filter already exists
    const updateTypeOnly = connectOverviewCards(first.project, 'sub:sub-a', 'policy:pol-ai', {
      front: { frontStrategy: 'fallback' },
    });
    expect(updateTypeOnly.changed).toBe(true);
    expect(updateTypeOnly.project.policies.find((x) => x.id === 'pol-ai')?.type).toBe('fallback');

    // Passing options.front.frontStrategy with a new region filter applies both filter and policy type
    const freshWithStrategy = connectOverviewCards(p, 'sub:sub-a', 'policy:pol-ai', {
      front: { frontRegions: ['HK'], frontStrategy: 'url-test' },
    });
    expect(freshWithStrategy.changed).toBe(true);
    expect(freshWithStrategy.project.policies.find((x) => x.id === 'pol-ai')?.type).toBe('url-test');
  });

  it('guards against dumping raw landing sub into policy (bypassing relay), while allowing useChainId or direct chain creation', () => {
    let p = makeFixture();
    const relay = connectOverviewCards(p, 'sub:sub-a', 'sub:sub-vps', {
      landing: {
        landingNodeName: '🇹🇼 HiNet 家宽',
        frontRegions: ['HK'],
        frontStrategy: 'fallback',
      },
    });
    p = relay.project;
    const chainId = relay.createdCardKeys[1].slice('chain:'.length);

    // Blindly wiring landing sub -> policy is blocked
    const blocked = connectOverviewCards(p, 'sub:sub-vps', 'policy:pol-ai');
    expect(blocked.changed).toBe(false);
    expect(blocked.error).toContain('落地链路');

    // Picking existing chain succeeds and prepends chain into AI policy
    const viaExisting = connectOverviewCards(p, 'sub:sub-vps', 'policy:pol-ai', {
      useChainId: chainId,
    });
    expect(viaExisting.changed).toBe(true);
    const ai = viaExisting.project.policies.find((x) => x.id === 'pol-ai')!;
    expect(ai.members[0]).toEqual({ kind: 'chain', chainId });

    // Or creating a direct landing chain when landingNodeName is provided
    const viaNewDirect = connectOverviewCards(makeFixture(), 'sub:sub-vps', 'policy:pol-ai', {
      landingNodeName: '🇹🇼 HiNet 家宽',
      chainName: 'HiNet 直连',
    });
    expect(viaNewDirect.changed).toBe(true);
    expect(viaNewDirect.createdCardKeys).toHaveLength(1);
    const newChainId = viaNewDirect.createdCardKeys[0].slice('chain:'.length);
    const newChain = viaNewDirect.project.chains.find((c) => c.id === newChainId);
    expect(newChain?.via).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(viaNewDirect.project.policies.find((x) => x.id === 'pol-ai')?.members[0]).toEqual({
      kind: 'chain',
      chainId: newChainId,
    });
  });

  it('supports local:device -> airport (visual entry) and local:device -> landing sub (direct landing Chain with via=DIRECT)', () => {
    let p = createSandboxBoard(makeFixture(), { id: 'sb-1', name: '草稿 1' });

    const localToAirport = connectLocalEntry(p, 'sb-1', 'sub:sub-a');
    expect(localToAirport.changed).toBe(true);
    expect(findBoard(localToAirport.project, 'sb-1')?.localEntryTargets).toEqual(['sub:sub-a']);

    const disconnected = disconnectLocalEntry(localToAirport.project, 'sb-1', 'sub:sub-a');
    expect(disconnected.changed).toBe(true);
    expect(findBoard(disconnected.project, 'sb-1')?.localEntryTargets).toEqual([]);

    // Direct landing: local:device -> sub-vps creates a real Chain with via=DIRECT and links local:device to it
    const directRes = connectLocalDirectLanding(disconnected.project, 'sb-1', 'sub-vps', {
      landingNodeName: '🇹🇼 HiNet 家宽',
      chainName: 'HiNet 直连出口',
    });
    expect(directRes.changed).toBe(true);
    expect(directRes.createdCardKeys).toHaveLength(1);
    const chainId = directRes.createdCardKeys[0].slice('chain:'.length);
    const chain = directRes.project.chains.find((c) => c.id === chainId);
    expect(chain?.via).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(chain?.landing).toEqual({
      kind: 'sub',
      subscriptionId: 'sub-vps',
      nodeName: '🇹🇼 HiNet 家宽',
    });
    expect(findBoard(directRes.project, 'sb-1')?.localEntryTargets).toEqual([`chain:${chainId}`]);

    // Also works through connectOverviewCards(project, LOCAL_DEVICE_KEY, 'sub:sub-vps', { boardId, landingNodeName })
    const viaConnect = connectOverviewCards(disconnected.project, LOCAL_DEVICE_KEY, 'sub:sub-vps', {
      boardId: 'sb-1',
      landingNodeName: '🇺🇸 AT&T 家宽',
    });
    expect(viaConnect.changed).toBe(true);
    expect(viaConnect.createdCardKeys[0]).toMatch(/^chain:/);
  });

  it('prevents self-links, policy cycles, and chain cycles (including mixed policy<->chain cycles)', () => {
    let p = makeFixture();
    // Self-link
    expect(connectOverviewCards(p, 'policy:pol-ai', 'policy:pol-ai').changed).toBe(false);

    // Policy A -> Policy B -> Policy A cycle
    const step1 = connectOverviewCards(p, 'policy:pol-front', 'policy:pol-ai');
    expect(step1.changed).toBe(true);
    const cyclePol = connectOverviewCards(step1.project, 'policy:pol-ai', 'policy:pol-front');
    expect(cyclePol.changed).toBe(false);
    expect(cyclePol.error).toContain('循环');

    // Chain via = pol-front; adding chain into pol-front must be blocked
    const withChain = addChain(step1.project, {
      id: 'c1',
      name: 'TW 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' },
      via: { kind: 'policy', policyId: 'pol-front' },
    });
    const chainCycle = connectOverviewCards(withChain, 'chain:c1', 'policy:pol-front');
    expect(chainCycle.changed).toBe(false);
    expect(chainCycle.error).toContain('循环');

    // Chain cannot have REJECT as via
    const rejectVia = connectOverviewCards(withChain, 'builtin:REJECT', 'chain:c1');
    expect(rejectVia.changed).toBe(false);
    expect(rejectVia.error).toContain('REJECT');

    // sub -> chain creates front policy and sets via
    const subToChain = connectOverviewCards(withChain, 'sub:sub-b', 'chain:c1', {
      front: { frontRegions: ['SG'], frontStrategy: 'fallback', frontPolicyName: '狮城前置' },
    });
    expect(subToChain.changed).toBe(true);
    expect(subToChain.createdCardKeys).toHaveLength(1);
    const newFrontId = subToChain.createdCardKeys[0].slice('policy:'.length);
    expect(subToChain.project.chains.find((c) => c.id === 'c1')?.via).toEqual({
      kind: 'policy',
      policyId: newFrontId,
    });
  });
});

describe('disconnectOverviewWire & reconnectOverviewWire', () => {
  it('removes single-sub filters, strips sub from multi-sub filters, removes raw nodes, and resets chain.via to DIRECT', () => {
    let p = makeFixture();
    p = addPolicy(p, {
      id: 'pol-mix',
      name: '混合组',
      type: 'select',
      members: [
        {
          kind: 'filter',
          filter: { subscriptionIds: ['sub-a', 'sub-b'], keywordGroups: [], excludeKeywords: [] },
        },
        {
          kind: 'filter',
          filter: { subscriptionIds: ['sub-a'], keywordGroups: [['HK']], excludeKeywords: [] },
        },
        { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: '🇭🇰 香港 02' } },
        { kind: 'policy', policyId: 'pol-front' },
        { kind: 'builtin', name: 'DIRECT' },
      ],
    });
    p = addChain(p, {
      id: 'c1',
      name: 'TW 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' },
      via: { kind: 'policy', policyId: 'pol-front' },
    });

    // Disconnect sub-a from pol-mix: multi-sub filter keeps sub-b, single-sub filter & raw node removed
    const d1 = disconnectOverviewWire(p, 'sub:sub-a', 'policy:pol-mix');
    expect(d1.changed).toBe(true);
    const mix = d1.project.policies.find((x) => x.id === 'pol-mix')!;
    expect(mix.members).toEqual([
      {
        kind: 'filter',
        filter: { subscriptionIds: ['sub-b'], keywordGroups: [], excludeKeywords: [] },
      },
      { kind: 'policy', policyId: 'pol-front' },
      { kind: 'builtin', name: 'DIRECT' },
    ]);

    // Disconnect pol-front from chain c1: via resets to DIRECT
    const d2 = disconnectOverviewWire(d1.project, 'policy:pol-front', 'chain:c1');
    expect(d2.changed).toBe(true);
    expect(d2.project.chains.find((c) => c.id === 'c1')?.via).toEqual({
      kind: 'builtin',
      name: 'DIRECT',
    });

    // Disconnecting landing sub from chain does not corrupt chain.landing
    const d3 = disconnectOverviewWire(d2.project, 'sub:sub-vps', 'chain:c1');
    expect(d3.changed).toBe(false);
  });

  it('reconnects wires atomically and rolls back if the new connection is invalid', () => {
    let p = makeFixture();
    p = addChain(p, {
      id: 'c1',
      name: 'TW 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' },
      via: { kind: 'policy', policyId: 'pol-front' },
    });

    // Valid reconnect: c1.via from pol-front -> pol-ai
    const ok = reconnectOverviewWire(p, 'policy:pol-front', 'chain:c1', 'policy:pol-ai', 'chain:c1');
    expect(ok.changed).toBe(true);
    expect(ok.project.chains.find((c) => c.id === 'c1')?.via).toEqual({
      kind: 'policy',
      policyId: 'pol-ai',
    });

    // Invalid reconnect (REJECT as chain via) must roll back and preserve pol-ai
    const rolledBack = reconnectOverviewWire(
      ok.project,
      'policy:pol-ai',
      'chain:c1',
      'builtin:REJECT',
      'chain:c1',
    );
    expect(rolledBack.changed).toBe(false);
    expect(rolledBack.error).toBeTruthy();
    expect(rolledBack.project.chains.find((c) => c.id === 'c1')?.via).toEqual({
      kind: 'policy',
      policyId: 'pol-ai',
    });
  });
});

describe('front policy reuse & multi-chain fallback', () => {
  it('finds matching front policies by set-equal subscriptionIds and equivalent keywordGroups and reuses without creating duplicates', () => {
    let p = makeFixture();
    // First sub -> sub creates HK fallback front policy
    const first = connectOverviewCards(p, 'sub:sub-a', 'sub:sub-vps', {
      landing: {
        landingNodeName: '🇹🇼 HiNet 家宽',
        frontRegions: ['HK'],
        frontStrategy: 'fallback',
        frontPolicyName: '香港前置',
        chainName: 'HiNet 出口',
      },
    });
    expect(first.changed).toBe(true);
    p = first.project;
    const frontId = first.createdCardKeys[0].slice('policy:'.length);

    // Matching filter (same sub + HK preset keywords, different order/case) finds 香港前置 first
    const hkFilter = buildFrontFilterForRegions(['sub-a'], ['HK']);
    const reversedFilter = {
      subscriptionIds: ['sub-a'],
      keywordGroups: [[...hkFilter.keywordGroups[0]].reverse().map((k) => k.toLowerCase())],
      excludeKeywords: [],
    };
    const matches = findMatchingFrontPolicies(p, reversedFilter);
    expect(matches.map((m) => m.id)).toContain(frontId);
    expect(matches[0].id).toBe(frontId);

    // Non-matching filter (different region or different sub) returns empty
    expect(findMatchingFrontPolicies(p, buildFrontFilterForRegions(['sub-a'], ['JP']))).toEqual([]);
    expect(findMatchingFrontPolicies(p, buildFrontFilterForRegions(['sub-b'], ['HK']))).toEqual([]);

    // Reusing frontId in sub -> sub creates ONLY the new chain, NO duplicate policy!
    const policyCountBefore = p.policies.length;
    const second = connectOverviewCards(p, 'sub:sub-a', 'sub:sub-vps', {
      landing: {
        landingNodeName: '🇺🇸 AT&T 家宽',
        frontRegions: ['HK'],
        frontStrategy: 'fallback',
        chainName: 'AT&T 出口',
        reuseFrontPolicyId: frontId,
      },
    });
    expect(second.changed).toBe(true);
    expect(second.project.policies).toHaveLength(policyCountBefore);
    expect(second.createdCardKeys).toHaveLength(1);
    expect(second.createdCardKeys[0]).toMatch(/^chain:/);
    const secondChainId = second.createdCardKeys[0].slice('chain:'.length);
    expect(second.project.chains.find((c) => c.id === secondChainId)?.via).toEqual({
      kind: 'policy',
      policyId: frontId,
    });

    // Reusing frontId in sub -> chain updates chain.via without creating a new policy
    let withDirectChain = addChain(second.project, {
      id: 'c-direct',
      name: '直连链路',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' },
      via: { kind: 'builtin', name: 'DIRECT' },
    });
    const reusedOnChain = connectOverviewCards(withDirectChain, 'sub:sub-a', 'chain:c-direct', {
      front: { reuseFrontPolicyId: frontId },
    });
    expect(reusedOnChain.changed).toBe(true);
    expect(reusedOnChain.createdCardKeys).toEqual([]);
    expect(reusedOnChain.project.policies).toHaveLength(policyCountBefore);
    expect(reusedOnChain.project.chains.find((c) => c.id === 'c-direct')?.via).toEqual({
      kind: 'policy',
      policyId: frontId,
    });
    expect(validateProject(reusedOnChain.project).filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('lists chain members and applies multi-chain switch-to-fallback, create-fallback-group, and append modes cleanly', () => {
    let p = makeFixture();
    p = addChain(p, {
      id: 'c-tw',
      name: 'HiNet 台湾',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' },
      via: { kind: 'policy', policyId: 'pol-front' },
    });
    p = addChain(p, {
      id: 'c-us',
      name: 'AT&T 美西',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 家宽' },
      via: { kind: 'policy', policyId: 'pol-front' },
    });
    // Wire c-tw into pol-ai (pol-ai now has [c-tw, PROXY])
    p = connectOverviewCards(p, 'chain:c-tw', 'policy:pol-ai').project;
    expect(getPolicyChainMembers(p, 'pol-ai').map((c) => c.id)).toEqual(['c-tw']);

    // Mode 1: switch-to-fallback with c-us primary, c-tw backup, preserving PROXY
    const switched = applyMultiChainFallback(p, 'pol-ai', {
      mode: 'switch-to-fallback',
      orderedChainIds: ['c-us', 'c-tw'],
    });
    expect(switched.changed).toBe(true);
    expect(switched.createdCardKeys).toEqual([]);
    const aiSwitched = switched.project.policies.find((x) => x.id === 'pol-ai')!;
    expect(aiSwitched.type).toBe('fallback');
    expect(aiSwitched.members).toEqual([
      { kind: 'chain', chainId: 'c-us' },
      { kind: 'chain', chainId: 'c-tw' },
      { kind: 'builtin', name: 'PROXY' },
    ]);
    expect(getPolicyChainMembers(switched.project, 'pol-ai').map((c) => c.id)).toEqual(['c-us', 'c-tw']);
    expect(validateProject(switched.project).filter((i) => i.severity === 'error')).toHaveLength(0);

    // Mode 2: create-fallback-group replaces chain members in pol-ai with new fallback group
    const grouped = applyMultiChainFallback(p, 'pol-ai', {
      mode: 'create-fallback-group',
      orderedChainIds: ['c-tw', 'c-us'],
      fallbackGroupName: 'AI 落地容灾',
    });
    expect(grouped.changed).toBe(true);
    expect(grouped.createdCardKeys).toHaveLength(1);
    const groupId = grouped.createdCardKeys[0].slice('policy:'.length);
    const fbGroup = grouped.project.policies.find((x) => x.id === groupId)!;
    expect(fbGroup.name).toBe('AI 落地容灾');
    expect(fbGroup.type).toBe('fallback');
    expect(fbGroup.role).toBe('exit');
    expect(fbGroup.members).toEqual([
      { kind: 'chain', chainId: 'c-tw' },
      { kind: 'chain', chainId: 'c-us' },
    ]);
    const aiGrouped = grouped.project.policies.find((x) => x.id === 'pol-ai')!;
    expect(aiGrouped.type).toBe('select');
    expect(aiGrouped.members).toEqual([
      { kind: 'policy', policyId: groupId },
      { kind: 'builtin', name: 'PROXY' },
    ]);
    expect(validateProject(grouped.project).filter((i) => i.severity === 'error')).toHaveLength(0);

    // Mode 3: append keeps pol-ai.type='select' and updates chain order
    const appended = applyMultiChainFallback(p, 'pol-ai', {
      mode: 'append',
      orderedChainIds: ['c-tw', 'c-us'],
    });
    expect(appended.changed).toBe(true);
    const aiAppended = appended.project.policies.find((x) => x.id === 'pol-ai')!;
    expect(aiAppended.type).toBe('select');
    expect(aiAppended.members).toEqual([
      { kind: 'chain', chainId: 'c-tw' },
      { kind: 'chain', chainId: 'c-us' },
      { kind: 'builtin', name: 'PROXY' },
    ]);

    // Cycle protection: c-tw uses pol-front as via, so applying c-tw into pol-front must fail
    const cyclic = applyMultiChainFallback(p, 'pol-front', {
      mode: 'switch-to-fallback',
      orderedChainIds: ['c-tw', 'c-us'],
    });
    expect(cyclic.changed).toBe(false);
    expect(cyclic.error).toContain('循环');
  });
});
