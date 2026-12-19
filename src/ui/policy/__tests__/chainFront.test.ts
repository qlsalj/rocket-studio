import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { buildFrontFilterForRegions } from '@shared/model/landingSetup';
import { addCardsToSandbox, commitOnBoard, createSandboxBoard, projectForBoard } from '@shared/model/layerDraft';
import { addChain, addPolicy, addSubscription, updateChain, updatePolicy } from '@shared/model/ops';
import { selectedRegions, chainFront, isSharedFront, saveChainFront, toggleFrontNode } from '../chainFront';

const all = buildFrontFilterForRegions(['airport'], []);
const hk = buildFrontFilterForRegions(['airport'], ['HK']);
const via = { kind: 'policy', policyId: 'front' } as const;
const landing = { kind: 'sub', subscriptionId: 'landing', nodeName: 'A' } as const;

function example() {
  let p = addSubscription(createEmptyProject('Test'), {
    id: 'airport', name: '机场', kind: 'airport', urlSecretRef: 'air',
  });
  p = addSubscription(p, { id: 'landing', name: '落地', kind: 'landing', urlSecretRef: 'vps' });
  p = addPolicy(p, {
    id: 'front', name: '前置', type: 'fallback', members: [{ kind: 'filter', filter: all }],
  });
  return addChain(p, { id: 'a', name: 'A 出口', via, landing });
}

describe('落地链路行的前置筛选', () => {
  it('仅对可无损还原的地区条件启用快捷筛选', () => {
    expect(selectedRegions(all)).toEqual([]);
    expect(selectedRegions(hk)).toEqual(['HK']);
    expect(selectedRegions(buildFrontFilterForRegions(['airport'], ['HK', 'JP']))).toEqual(['HK', 'JP']);
    expect(selectedRegions({ ...hk, keywordGroups: [['HK', '专线']] })).toBeNull();
    expect(selectedRegions({ ...hk, includeRegex: 'HK.*' })).toBeNull();
    expect(selectedRegions({ ...hk, keywordGroups: [...hk.keywordGroups, ['专线']] })).toBeNull();
  });

  it('单独取消和重新勾选节点，拒绝会连带排除其他名称的操作', () => {
    const p = example();
    p.subscriptions[0].cache = { fetchedAt: '', nodes: ['HK 1', 'HK 10', 'JP'].map((name) => ({ name, type: 'ss' })) };
    expect(toggleFrontNode(p, hk, 'HK 1', false)).toBeNull();
    const next = toggleFrontNode(p, hk, 'HK 10', false)!;
    expect(next.excludeKeywords).toContain('HK 10');
    expect(toggleFrontNode(p, next, 'HK 10', true)).toEqual(hk);
  });

  it('草稿中单独更新前置，不会修改主图层或新建第二条链路', () => {
    const main = addCardsToSandbox(createSandboxBoard(example(), { id: 'd', name: '草稿' }), 'd',
      ['sub:airport', 'sub:landing', 'policy:front', 'chain:a']);
    const draft = projectForBoard(main, 'd');
    const front = chainFront(draft, draft.chains[0])!;
    const result = commitOnBoard(main, 'd', (p) => saveChainFront(p, main, front, hk));
    const edited = projectForBoard(result, 'd');
    expect(result.policies).toEqual(main.policies);
    expect(result.chains).toEqual(main.chains);
    expect(edited.chains).toEqual(draft.chains);
    expect(edited.policies).toHaveLength(1);
    expect(chainFront(edited, edited.chains[0])?.filter).toEqual(hk);
  });

  it('共享组在草稿里看不到其他使用者时，仍只为当前链路创建副本', () => {
    const p = addChain(example(), { id: 'b', name: 'B 出口', landing: { ...landing, nodeName: 'B' }, via });
    const main = addCardsToSandbox(createSandboxBoard(p, { id: 'd', name: '草稿' }), 'd',
      ['sub:airport', 'sub:landing', 'policy:front', 'chain:a']);
    const draft = projectForBoard(main, 'd');
    const front = chainFront(draft, draft.chains[0])!;
    expect(isSharedFront(draft, main, front)).toBe(true);
    const edited = saveChainFront(draft, main, front, hk);
    expect(edited.policies).toHaveLength(2);
    expect(edited.policies[0]).toEqual(draft.policies[0]);
    expect(edited.chains[0].via).not.toEqual(via);
    expect(chainFront(edited, edited.chains[0])?.filter).toEqual(hk);
  });

  it('混合成员顺序保留，多筛选组和直连走前置选择器', () => {
    const p = updatePolicy(example(), 'front', { members: [
      { kind: 'builtin', name: 'DIRECT' }, { kind: 'filter', filter: all },
    ] });
    const front = chainFront(p, p.chains[0])!;
    const edited = saveChainFront(p, p, front, hk);
    expect(edited.policies[0].members).toEqual([p.policies[0].members[0], { kind: 'filter', filter: hk }]);
    const multi = updatePolicy(p, 'front', { members: [...p.policies[0].members, { kind: 'filter', filter: hk }] });
    expect(chainFront(multi, multi.chains[0])).toBeNull();
    const direct = updateChain(p, 'a', { via: { kind: 'builtin', name: 'DIRECT' } });
    expect(chainFront(direct, direct.chains[0])).toBeNull();
    expect(saveChainFront(direct, direct, front, hk)).toBe(direct);
    expect(saveChainFront(p, p, front, all)).toBe(p);
    expect(saveChainFront(p, p, front, { ...hk, subscriptionIds: [] })).toBe(p);
  });
});
