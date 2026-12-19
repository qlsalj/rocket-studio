import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '../model/defaults';
import type { Project } from '../model/types';
import {
  cleanupEmptyPlaceholderSubscription,
  findPlaceholderMergeCandidates,
  getPlaceholderReferencedNodeNames,
  isUnlinkedPlaceholderSubscription,
  mergePlaceholderIntoSubscription,
  reconcilePlaceholdersWithExistingSubscription,
  reconcilePlaceholderSubscription,
  refreshReconciledSubscription,
  removeReconciledSubscription,
} from '../import/reconcile';

function makeImportedProjectWithAppSub(): { project: Project; placeholderId: string } {
  const base = createEmptyProject('测试导入');
  const placeholderId = 'sub-placeholder';
  const project: Project = {
    ...base,
    subscriptions: [
      {
        id: placeholderId,
        name: 'App 内订阅',
        kind: 'airport',
        urlSecretRef: `sub_${placeholderId}_url`,
        updateIntervalHours: 24,
        shadowrocketMode: 'app',
        cache: {
          fetchedAt: '2026-12-17T00:00:00Z',
          nodes: [
            { name: 'HK-01', type: 'unknown', region: 'HK' },
            { name: 'JP-01', type: 'unknown', region: 'JP' },
            { name: 'US-01', type: 'unknown', region: 'US' },
          ],
        },
      },
    ],
    policies: [
      {
        id: 'pol-ai',
        name: 'AI',
        type: 'select',
        members: [
          { kind: 'node', node: { kind: 'sub', subscriptionId: placeholderId, nodeName: 'HK-01' } },
          { kind: 'node', node: { kind: 'sub', subscriptionId: placeholderId, nodeName: 'JP-01' } },
          { kind: 'node', node: { kind: 'sub', subscriptionId: placeholderId, nodeName: 'US-01' } },
        ],
        healthCheck: base.settings.defaultHealthCheck,
      },
    ],
  };
  return { project, placeholderId };
}

describe('reconcilePlaceholderSubscription', () => {
  it('updates placeholder in place when a single subscription matches 100% of nodes', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();

    const res = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        name: '主力机场',
        nodes: [
          { name: 'HK-01', type: 'ss' },
          { name: 'JP-01', type: 'ss' },
          { name: 'US-01', type: 'vmess' },
          { name: 'SG-01', type: 'ss' },
        ],
      },
      { reusePlaceholderIfComplete: true },
    );

    expect(res.matchedNames).toEqual(['HK-01', 'JP-01', 'US-01']);
    expect(res.remainingUnmatchedNames).toEqual([]);
    expect(res.placeholderRemoved).toBe(false);
    expect(res.savedSubscription.id).toBe(placeholderId);
    expect(res.savedSubscription.name).toBe('主力机场');
    expect(res.project.subscriptions).toHaveLength(1);
    expect(res.project.subscriptions[0].cache?.nodes).toHaveLength(4);
  });

  it('splits node references across multiple subscriptions and removes placeholder once complete', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();

    // First airport matches HK-01 and JP-01
    const step1 = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        id: 'sub-a',
        name: '机场 A',
        nodes: [
          { name: 'HK-01', type: 'ss' },
          { name: 'JP-01', type: 'ss' },
        ],
      },
      { reusePlaceholderIfComplete: true },
    );

    expect(step1.matchedNames).toEqual(['HK-01', 'JP-01']);
    expect(step1.remainingUnmatchedNames).toEqual(['US-01']);
    expect(step1.placeholderRemoved).toBe(false);
    expect(step1.project.subscriptions.map((s) => s.id)).toEqual([placeholderId, 'sub-a']);
    expect(getPlaceholderReferencedNodeNames(step1.project, placeholderId)).toEqual(['US-01']);

    // Second airport matches remaining US-01
    const step2 = reconcilePlaceholderSubscription(
      step1.project,
      placeholderId,
      {
        id: 'sub-b',
        name: '机场 B',
        nodes: [{ name: 'US-01', type: 'trojan' }],
      },
      { reusePlaceholderIfComplete: false },
    );

    expect(step2.matchedNames).toEqual(['US-01']);
    expect(step2.remainingUnmatchedNames).toEqual([]);
    expect(step2.placeholderRemoved).toBe(true);
    expect(step2.project.subscriptions.map((s) => s.id)).toEqual(['sub-a', 'sub-b']);

    const aiMembers = step2.project.policies[0].members;
    expect(aiMembers).toEqual([
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'JP-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-b', nodeName: 'US-01' } },
    ]);
  });

  it('expands regex-only placeholder filters to multiple added subscriptions and cleans up ghost placeholder', () => {
    const base = createEmptyProject('正则配置');
    const placeholderId = 'sub-placeholder';
    const project: Project = {
      ...base,
      subscriptions: [
        {
          id: placeholderId,
          name: 'App 内订阅',
          kind: 'airport',
          urlSecretRef: `sub_${placeholderId}_url`,
          updateIntervalHours: 24,
          shadowrocketMode: 'app',
          cache: { fetchedAt: '2026-12-17T00:00:00Z', nodes: [] },
        },
      ],
      policies: [
        {
          id: 'pol-hk',
          name: '香港',
          type: 'url-test',
          members: [
            {
              kind: 'filter',
              filter: {
                subscriptionIds: [placeholderId],
                keywordGroups: [['香港', 'HK']],
                excludeKeywords: [],
              },
            },
          ],
          healthCheck: base.settings.defaultHealthCheck,
        },
      ],
    };

    const s1 = reconcilePlaceholderSubscription(project, placeholderId, {
      id: 'sub-1',
      name: '机场 1',
      nodes: [{ name: 'HK-01', type: 'ss' }],
    });
    const s2 = reconcilePlaceholderSubscription(s1.project, placeholderId, {
      id: 'sub-2',
      name: '机场 2',
      nodes: [{ name: '香港-02', type: 'vmess' }],
    });
    const cleaned = cleanupEmptyPlaceholderSubscription(s2.project, placeholderId);

    expect(cleaned.subscriptions.map((s) => s.id)).toEqual(['sub-1', 'sub-2']);
    const filterMember = cleaned.policies[0].members[0];
    expect(filterMember.kind).toBe('filter');
    if (filterMember.kind === 'filter') {
      expect(filterMember.filter.subscriptionIds).toEqual(['sub-1', 'sub-2']);
    }
  });

  it('avoids policy/chain/built-in name collisions and reconciles case-differing node names to canonical spelling', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();
    // Policy already named "AI", and placeholder has uppercase "HK-01" while subscription has "hk-01"
    const res = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        name: 'AI',
        nodes: [
          { name: 'hk-01', type: 'ss' },
          { name: 'JP-01', type: 'ss' },
          { name: 'US-01', type: 'vmess' },
        ],
      },
      { reusePlaceholderIfComplete: true },
    );

    expect(res.savedSubscription.name).toBe('AI 2');
    expect(res.remainingUnmatchedNames).toEqual([]);
    const aiNodeNames = res.project.policies[0].members.map((m) =>
      m.kind === 'node' && m.node.kind === 'sub' ? m.node.nodeName : '',
    );
    expect(aiNodeNames).toEqual(['hk-01', 'JP-01', 'US-01']);
  });
});

describe('refreshReconciledSubscription & removeReconciledSubscription', () => {
  it('retries a failed subscription in place, reconciles remaining nodes, and clears cache error', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();

    // First attempt fails with HTTP 403 -> saved with 0 nodes and error
    const failed = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        id: 'sub-fail',
        name: 'api.example.com',
        nodes: [],
        error: '拉取失败：服务器返回 HTTP 403',
      },
      { reusePlaceholderIfComplete: false },
    );

    expect(failed.project.subscriptions).toHaveLength(2);
    expect(failed.savedSubscription.cache?.error).toBe('拉取失败：服务器返回 HTTP 403');
    expect(failed.remainingUnmatchedNames).toEqual(['HK-01', 'JP-01', 'US-01']);

    // Retry succeeds with all 3 nodes -> updates in place, clears error, removes placeholder
    const retried = refreshReconciledSubscription(failed.project, placeholderId, 'sub-fail', {
      nodes: [
        { name: 'hk-01', type: 'trojan' },
        { name: 'JP-01', type: 'trojan' },
        { name: 'US-01', type: 'trojan' },
        { name: 'SG-01', type: 'trojan' },
      ],
    });

    expect(retried).not.toBeNull();
    expect(retried!.matchedNames).toEqual(['HK-01', 'JP-01', 'US-01']);
    expect(retried!.remainingUnmatchedNames).toEqual([]);
    expect(retried!.placeholderRemoved).toBe(true);
    expect(retried!.project.subscriptions.map((s) => s.id)).toEqual(['sub-fail']);
    expect(retried!.savedSubscription.cache?.error).toBeUndefined();
    expect(retried!.savedSubscription.cache?.nodes).toHaveLength(4);
    expect(retried!.project.policies[0].members).toEqual([
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-fail', nodeName: 'hk-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-fail', nodeName: 'JP-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-fail', nodeName: 'US-01' } },
    ]);
  });

  it('deletes a succeeded subscription after placeholder removal and restores only its nodes to placeholder', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();
    const originalPlaceholder = project.subscriptions[0];

    const step1 = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        id: 'sub-a',
        name: '机场 A',
        nodes: [
          { name: 'HK-01', type: 'ss' },
          { name: 'JP-01', type: 'ss' },
        ],
      },
      { reusePlaceholderIfComplete: false },
    );
    const step2 = reconcilePlaceholderSubscription(
      step1.project,
      placeholderId,
      {
        id: 'sub-b',
        name: '机场 B',
        nodes: [{ name: 'us-01', type: 'trojan' }],
      },
      { reusePlaceholderIfComplete: false },
    );
    expect(step2.placeholderRemoved).toBe(true);

    // Delete sub-b: placeholder is restored with original spelling 'US-01', while sub-a keeps HK-01 & JP-01
    const removedB = removeReconciledSubscription(
      step2.project,
      placeholderId,
      'sub-b',
      originalPlaceholder,
      { restorePlaceholderIfNoneLeft: false },
    );

    expect(removedB.placeholderRestored).toBe(true);
    expect(removedB.restoredNodeNames).toEqual(['US-01']);
    expect(removedB.remainingUnmatchedNames).toEqual(['US-01']);
    expect(removedB.project.subscriptions.map((s) => s.id)).toEqual([placeholderId, 'sub-a']);
    expect(removedB.project.policies[0].members).toEqual([
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'JP-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: placeholderId, nodeName: 'US-01' } },
    ]);

    // Also delete sub-a: all 3 nodes return to placeholder in original order
    const removedA = removeReconciledSubscription(
      removedB.project,
      placeholderId,
      'sub-a',
      originalPlaceholder,
      { restorePlaceholderIfNoneLeft: true },
    );
    expect(removedA.project.subscriptions.map((s) => s.id)).toEqual([placeholderId]);
    expect(removedA.remainingUnmatchedNames).toEqual(['HK-01', 'JP-01', 'US-01']);
  });

  it('deletes a failed subscription without resurrecting placeholder when another sub already matched all nodes', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();
    const originalPlaceholder = project.subscriptions[0];

    const step1 = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        id: 'sub-fail',
        name: 'failed.example.com',
        nodes: [],
        error: '拉取失败：HTTP 403',
      },
      { reusePlaceholderIfComplete: false },
    );
    const step2 = reconcilePlaceholderSubscription(
      step1.project,
      placeholderId,
      {
        id: 'sub-good',
        name: '好机场',
        nodes: [
          { name: 'HK-01', type: 'ss' },
          { name: 'JP-01', type: 'ss' },
          { name: 'US-01', type: 'ss' },
        ],
      },
      { reusePlaceholderIfComplete: false },
    );
    expect(step2.placeholderRemoved).toBe(true);

    const removedFail = removeReconciledSubscription(
      step2.project,
      placeholderId,
      'sub-fail',
      originalPlaceholder,
      { restorePlaceholderIfNoneLeft: false },
    );
    expect(removedFail.placeholderRestored).toBe(false);
    expect(removedFail.restoredNodeNames).toEqual([]);
    expect(removedFail.remainingUnmatchedNames).toEqual([]);
    expect(removedFail.project.subscriptions.map((s) => s.id)).toEqual(['sub-good']);
  });

  it('restores original placeholder when deleting an in-place reused placeholder subscription', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();
    const originalPlaceholder = project.subscriptions[0];

    const matched = reconcilePlaceholderSubscription(
      project,
      placeholderId,
      {
        name: '主力机场',
        nodes: [
          { name: 'hk-01', type: 'ss' },
          { name: 'JP-01', type: 'ss' },
          { name: 'US-01', type: 'vmess' },
        ],
      },
      { reusePlaceholderIfComplete: true },
    );
    expect(matched.savedSubscription.id).toBe(placeholderId);

    // Retry on reused placeholder updates cache in place
    const refreshed = refreshReconciledSubscription(matched.project, placeholderId, placeholderId, {
      nodes: [
        { name: 'hk-01', type: 'ss' },
        { name: 'JP-01', type: 'ss' },
        { name: 'US-01', type: 'vmess' },
        { name: 'TW-01', type: 'ss' },
      ],
    });
    expect(refreshed?.savedSubscription.cache?.nodes).toHaveLength(4);

    // Delete restores original placeholder name & original node spelling ('HK-01')
    const reverted = removeReconciledSubscription(
      refreshed!.project,
      placeholderId,
      placeholderId,
      originalPlaceholder,
    );
    expect(reverted.placeholderRestored).toBe(true);
    expect(reverted.project.subscriptions).toHaveLength(1);
    expect(reverted.project.subscriptions[0].name).toBe('App 内订阅');
    expect(reverted.project.policies[0].members[0]).toEqual({
      kind: 'node',
      node: { kind: 'sub', subscriptionId: placeholderId, nodeName: 'HK-01' },
    });
  });
});

describe('editor-side placeholder auto-reconciliation & candidate detection', () => {
  it('identifies unlinked placeholders vs real subscriptions and finds merge candidates', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();
    const withRealSub: Project = {
      ...project,
      subscriptions: [
        ...project.subscriptions,
        {
          id: 'sub-airport',
          name: 'sub.airport.example',
          kind: 'airport',
          urlSecretRef: 'sec-sub-airport',
          updateIntervalHours: 24,
          shadowrocketMode: 'policy-path',
          cache: {
            fetchedAt: '2026-12-18T00:00:00Z',
            nodes: [
              { name: 'hk-01', type: 'trojan' },
              { name: 'JP-01', type: 'trojan' },
              { name: 'US-01', type: 'trojan' },
            ],
          },
        },
        {
          id: 'sub-vps',
          name: 'hinet-edge',
          kind: 'landing',
          urlSecretRef: 'sec-sub-vps',
          updateIntervalHours: 24,
          shadowrocketMode: 'app',
          cache: {
            fetchedAt: '2026-12-18T00:00:00Z',
            nodes: [{ name: 'HiNet 落地', type: 'vless' }],
          },
        },
      ],
    };
    const secrets = {
      'sec-sub-airport': 'https://api.example.com/sub',
      'sec-sub-vps': 'https://vps.example.com/sub',
    };

    expect(isUnlinkedPlaceholderSubscription(withRealSub.subscriptions[0], secrets)).toBe(true);
    expect(isUnlinkedPlaceholderSubscription(withRealSub.subscriptions[1], secrets)).toBe(false);
    // Real landing sub even without secret in map is NOT a placeholder because its nodes have real types
    expect(isUnlinkedPlaceholderSubscription(withRealSub.subscriptions[2], {})).toBe(false);

    const candidates = findPlaceholderMergeCandidates(withRealSub, placeholderId, secrets);
    expect(candidates).toEqual([
      {
        subscriptionId: 'sub-airport',
        subscriptionName: 'sub.airport.example',
        matchedCount: 3,
        totalReferencedCount: 3,
        isCompleteMatch: true,
      },
    ]);

    const autoRes = reconcilePlaceholdersWithExistingSubscription(withRealSub, 'sub-airport', secrets);
    expect(autoRes.totalMatched).toBe(3);
    expect(autoRes.removedPlaceholderIds).toEqual([placeholderId]);
    expect(autoRes.project.subscriptions.map((s) => s.id)).toEqual(['sub-airport', 'sub-vps']);
    expect(autoRes.project.policies[0].members).toEqual([
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-airport', nodeName: 'hk-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-airport', nodeName: 'JP-01' } },
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-airport', nodeName: 'US-01' } },
    ]);
  });

  it('supports explicit one-click merge for partial matches and updates custom overview board cards', () => {
    const { project, placeholderId } = makeImportedProjectWithAppSub();
    const withSubAndBoard: Project = {
      ...project,
      subscriptions: [
        ...project.subscriptions,
        {
          id: 'sub-a',
          name: '机场 A',
          kind: 'airport',
          urlSecretRef: 'sec-sub-a',
          updateIntervalHours: 24,
          shadowrocketMode: 'policy-path',
          cache: {
            fetchedAt: '2026-12-18T00:00:00Z',
            nodes: [
              { name: 'HK-01', type: 'ss' },
              { name: 'JP-01', type: 'ss' },
            ],
          },
        },
        {
          id: 'sub-b',
          name: '机场 B',
          kind: 'airport',
          urlSecretRef: 'sec-sub-b',
          updateIntervalHours: 24,
          shadowrocketMode: 'policy-path',
          cache: {
            fetchedAt: '2026-12-18T00:00:00Z',
            nodes: [{ name: 'US-01', type: 'trojan' }],
          },
        },
      ],
      layout: {
        overview: {
          boards: [{ id: 'b1', name: '主力', cards: [`sub:${placeholderId}`, 'policy:pol-ai'] }],
        },
      },
    };

    const m1 = mergePlaceholderIntoSubscription(withSubAndBoard, placeholderId, 'sub-a');
    expect(m1.matchedNames).toEqual(['HK-01', 'JP-01']);
    expect(m1.remainingUnmatchedNames).toEqual(['US-01']);
    expect(m1.placeholderRemoved).toBe(false);

    const m2 = mergePlaceholderIntoSubscription(m1.project, placeholderId, 'sub-b');
    expect(m2.matchedNames).toEqual(['US-01']);
    expect(m2.remainingUnmatchedNames).toEqual([]);
    expect(m2.placeholderRemoved).toBe(true);
    expect(m2.project.layout?.overview?.boards?.[0].cards).toEqual(['sub:sub-b', 'policy:pol-ai']);
  });
});
