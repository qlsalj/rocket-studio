import { describe, expect, it } from 'vitest';
import { buildOverview } from '../analysis/overview';
import { importShadowrocketConf } from '../import/shadowrocket';

const CONF = `[General]
ipv6 = false

[Proxy Group]
Auto = url-test,🇭🇰 HK 01,🇭🇰 HK 02,url=http://www.gstatic.com/generate_204,interval=600
Netflix = select,Auto,🇭🇰 HK 01,🇭🇰 HK 02,DIRECT
Disney = select,Auto,🇭🇰 HK 01,🇭🇰 HK 02,DIRECT
AI = select,🇭🇰 HK 01,PROXY

[Rule]
DOMAIN-SUFFIX,netflix.com,Netflix
DOMAIN-SUFFIX,disneyplus.com,Disney
DOMAIN-SUFFIX,example.com,🇭🇰 HK 01
DOMAIN-SUFFIX,example.org,AI
IP-CIDR,10.0.0.0/8,DIRECT
FINAL,Netflix
`;

describe('topology overview', () => {
  const { project } = importShadowrocketConf(CONF);
  const ov = buildOverview(project);
  const kinds = ov.exits.map((e) => e.card.kind);

  it('puts identical exit groups on one card and keeps rule order', () => {
    // PROXY (当前选中节点) and REJECT are always offered, even before any route uses them
    expect(kinds).toEqual(['stack', 'node', 'policy', 'builtin', 'builtin', 'builtin']);
    expect(ov.exits[4].card).toMatchObject({ kind: 'builtin', name: 'PROXY' });
    expect(ov.exits[4].routes).toEqual([]);
    expect(ov.exits[5].card).toMatchObject({ kind: 'builtin', name: 'REJECT' });
    expect(ov.exits[5].routes).toEqual([]);
    const stack = ov.exits[0];
    expect(stack.routes.map((r) => r.isFinal)).toEqual([false, false, true]);
    expect(stack.routes.map((r) => r.kindLabel)).toEqual(['后缀', '后缀', '']);
    expect(ov.exits[3].routes[0].kindLabel).toBe('IP');
    expect(stack.card.kind === 'stack' && stack.card.policyIds.length).toBe(2);
  });

  it("tags each of a stack's routes with the group it goes to, so one group can be shown alone", () => {
    const netflix = project.policies.find((p) => p.name === 'Netflix')!;
    const disney = project.policies.find((p) => p.name === 'Disney')!;
    const stack = ov.exits[0];
    expect(stack.routes.map((r) => r.targetPolicyId)).toEqual([netflix.id, disney.id, netflix.id]);
    expect(stack.routes.filter((r) => r.targetPolicyId === disney.id).map((r) => r.name)).toHaveLength(1);
    // exits that are not groups carry no group
    expect(ov.exits[1].routes[0].targetPolicyId).toBeUndefined();
    expect(ov.exits[3].routes[0].targetPolicyId).toBeUndefined();
  });

  it('draws what cards are built from, with builtins as tags instead of links', () => {
    const auto = project.policies.find((p) => p.name === 'Auto')!;
    expect(ov.inner.map((i) => i.card.key)).toEqual([`policy:${auto.id}`]);
    const stackKey = ov.exits[0].card.key;
    expect(ov.links.some((l) => l.from === stackKey && l.to === `policy:${auto.id}`)).toBe(true);
    expect(ov.builtinMembers.get(stackKey)).toEqual(['DIRECT']);
    expect(ov.links.every((l) => !l.to.startsWith('builtin:'))).toBe(true);
    // the single-node exit links to where the node lives
    const nodeCard = ov.exits[1].card;
    expect(ov.links.some((l) => l.from === nodeCard.key && l.to.startsWith('sub:'))).toBe(true);
  });

  it('shows chains before any route uses them, with the groups, linked to their 前置 and landing', () => {
    const p2 = structuredClone(project);
    const front = p2.policies.find((x) => x.name === 'Auto')!;
    p2.chains.push({
      id: 'c1',
      name: 'TW 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-x', nodeName: 'TW VPS' },
      via: { kind: 'policy', policyId: front.id },
    });
    p2.subscriptions.push({ ...p2.subscriptions[0], id: 'sub-x', name: 'VPS' });
    const ov2 = buildOverview(p2);
    // Not an exit until a route uses it: it waits in the group column, marked unused
    expect(ov2.exits.some((e) => e.card.key === 'chain:c1')).toBe(false);
    expect(ov2.inner.find((i) => i.card.key === 'chain:c1')).toEqual({
      card: { key: 'chain:c1', kind: 'chain', chainId: 'c1' },
      unused: true,
    });
    expect(ov2.links).toContainEqual({ from: 'chain:c1', to: `policy:${front.id}` });
    expect(ov2.links).toContainEqual({ from: 'chain:c1', to: 'sub:sub-x' });

    // Once a route goes there it is an exit, with that route on it
    p2.routes[0] = { ...p2.routes[0], target: { kind: 'chain', chainId: 'c1' } };
    const ov3 = buildOverview(p2);
    expect(ov3.exits.find((e) => e.card.key === 'chain:c1')?.routes.map((r) => r.routeId)).toEqual([p2.routes[0].id]);
    expect(ov3.inner.some((i) => i.card.key === 'chain:c1')).toBe(false);
  });

  it('a group used only as an unused chain’s 前置 is not marked unused', () => {
    const p2 = structuredClone(project);
    p2.policies.push({ ...p2.policies[0], id: 'child-only', name: 'ChildOnly', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    p2.policies.push({ ...p2.policies[0], id: 'front-only', name: 'FrontOnly', type: 'select', members: [{ kind: 'policy', policyId: 'child-only' }] });
    p2.chains.push({
      id: 'c2',
      name: 'JP 出口',
      landing: { kind: 'sub', subscriptionId: p2.subscriptions[0].id, nodeName: 'JP VPS' },
      via: { kind: 'policy', policyId: 'front-only' },
    });
    const ov2 = buildOverview(p2);
    expect(ov2.inner.find((i) => i.card.key === 'chain:c2')?.unused).toBe(true);
    expect(ov2.inner.find((i) => i.card.key === 'policy:front-only')?.unused).toBe(false);
    expect(ov2.inner.find((i) => i.card.key === 'policy:child-only')?.unused).toBe(false); // chain → Front → Child
    expect(ov2.links).toContainEqual({ from: 'chain:c2', to: 'policy:front-only' });
  });

  it('expands transitive unused policies cleanly and ignores dangling policy/chain references', () => {
    const p2 = structuredClone(project);
    const subId = p2.subscriptions[0].id;
    p2.policies.push(
      {
        id: 'unused-parent',
        name: 'UnusedParent',
        type: 'select',
        members: [
          { kind: 'policy', policyId: 'unused-child' },
          { kind: 'chain', chainId: 'dangling-chain' },
        ],
        healthCheck: p2.settings.defaultHealthCheck,
      },
      {
        id: 'unused-child',
        name: 'UnusedChild',
        type: 'select',
        members: [{ kind: 'filter', filter: { subscriptionIds: [subId], keywordGroups: [], excludeKeywords: [] } }],
        healthCheck: p2.settings.defaultHealthCheck,
      },
    );
    const ov2 = buildOverview(p2);
    expect(ov2.inner.find((i) => i.card.key === 'policy:unused-child')?.unused).toBe(true);
    expect(ov2.inner.some((i) => i.card.key === 'chain:dangling-chain')).toBe(false);
    expect(ov2.links).toContainEqual({ from: 'policy:unused-parent', to: 'policy:unused-child' });
    expect(ov2.links).toContainEqual({ from: 'policy:unused-child', to: `sub:${subId}` });
  });
});
