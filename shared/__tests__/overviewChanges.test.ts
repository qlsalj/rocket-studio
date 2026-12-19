import { describe, expect, it } from 'vitest';
import { diffOverview, isEmptyChange } from '../analysis/overviewChanges';
import { keepCanvasOrder } from '../analysis/placement';
import { createEmptyProject } from '../model/defaults';
import { addPolicy, addRoute, addSubscription, deleteRoute, reorderRoutes, setFinalExit, updateRoute } from '../model/ops';
import type { Project, Route } from '../model/types';

const route = (id: string, target: Route['target'] = { kind: 'builtin', name: 'PROXY' }): Route => ({
  id,
  name: id,
  matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: `${id}.example.com` }],
  target,
  enabled: true,
});

function base(): Project {
  const p = createEmptyProject('Changes');
  p.routes = ['a', 'b', 'c', 'd'].map((id) => route(id));
  return p;
}

describe('diffOverview', () => {
  it('finds nothing when nothing changed', () => {
    const p = base();
    expect(isEmptyChange(diffOverview(p, structuredClone(p)))).toBe(true);
  });

  it('flags only a new route, never the existing destination or its upstream wire', () => {
    const p = base();
    const next = addRoute(p, {
      id: 'e',
      name: 'e',
      matches: route('e').matches,
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    const ch = diffOverview(p, next);
    expect([...ch.routes]).toEqual(['e']);
    expect(ch.changed.has('builtin:DIRECT')).toBe(false);
    expect(ch.links.size).toBe(0);
    expect(ch.changed.has('builtin:PROXY')).toBe(false);
  });

  it('marks only the route that moved, not the ones it jumped over', () => {
    const p = base();
    const next = reorderRoutes(p, 3, 0); // d to the top
    const ch = diffOverview(p, next);
    expect([...ch.routes]).toEqual(['d']);
  });

  it('retargets only the route, leaving both unchanged exits unmarked', () => {
    const p = base();
    const next = updateRoute(p, 'b', { target: { kind: 'builtin', name: 'REJECT' } });
    const ch = diffOverview(p, next);
    expect(ch.routes.has('b')).toBe(true);
    expect(ch.changed.size).toBe(0);
    expect(ch.links.size).toBe(0);
    expect(diffOverview(p, next, undefined, ['b']).links).toEqual(new Set(['builtin:REJECT->route:b']));
  });

  it('does not highlight the old exit when a route is deleted', () => {
    const p = base();
    const ch = diffOverview(p, deleteRoute(p, 'c').project);
    expect(ch.routes.size).toBe(0);
    expect(ch.changed.size).toBe(0);
  });

  it('highlights a genuinely new group, but not a group that simply gains a route', () => {
    const p = base();
    const withGroup = addPolicy(p, {
      id: 'g1',
      name: 'G1',
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }],
    } as never);
    expect(diffOverview(p, withGroup).added.has('policy:g1')).toBe(true);
    const used = updateRoute(withGroup, 'a', { target: { kind: 'policy', policyId: 'g1' } });
    const ch = diffOverview(withGroup, used);
    expect(ch.changed.has('policy:g1')).toBe(false);
    expect(ch.routes.has('a')).toBe(true);
    expect(diffOverview(withGroup, p).removed.has('policy:g1')).toBe(true);
  });

  it('keeps existing paths unlit for chip edits, detached route edits and FINAL changes', () => {
    let p = addPolicy(base(), { id: 'ai', name: 'AI', type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }, { kind: 'builtin', name: 'PROXY' }] });
    const target = { kind: 'policy', policyId: 'ai' } as const;
    p = addRoute(p, route('ads', { kind: 'builtin', name:'DIRECT' }));
    const withRoute = addRoute(p, route('new', target));
    expect(diffOverview(p, withRoute)).toMatchObject({
      added: new Set(), changed: new Set(), links: new Set(), routes: new Set(['new']),
    });
    const edited = updateRoute(withRoute, 'new', { matches: route('changed').matches });
    for (const expanded of [[], ['new']]) {
      expect(diffOverview(withRoute, edited, undefined, expanded)).toMatchObject({
        changed: new Set(), links: new Set(), routes: new Set(['new']),
      });
    }
    const next = setFinalExit(edited, target);
    expect(diffOverview(edited, next)).toMatchObject({
      added: new Set(), changed: new Set(), routes: new Set(['__FINAL__']), links: new Set(),
    });
    expect(diffOverview(edited, next, undefined, ['__FINAL__']).links).toEqual(new Set(['route:__FINAL__->policy:ai']));
    expect(diffOverview(next, { ...next, policies: next.policies.map(g => ({ ...g, name:'AI 新名称' })) }).links.size).toBe(0);
    const switched = { ...next, policies: next.policies.map(g => ({ ...g, members: [...g.members].reverse() })) };
    expect(diffOverview(next, switched).links).toEqual(new Set(['policy:ai->builtin:PROXY','policy:ai->local:network']));
  });

  it('reports lines that appear', () => {
    const p = base();
    p.chains = [];
    const sub = { id: 's1', name: 'S1', kind: 'airport', urlSecretRef: 'sec-sub-s1' } as never;
    const withSub = { ...p, subscriptions: [sub] } as Project;
    const g = addPolicy(withSub, {
      id: 'g2',
      name: 'G2',
      type: 'select',
      members: [{ kind: 'filter', filter: { subscriptionIds: ['s1'] } }],
    } as never);
    const ch = diffOverview(withSub, g);
    expect(ch.links.has('policy:g2->sub:s1')).toBe(true);
  });

  it('flags FINAL when the fallback exit changes', () => {
    const p = base();
    const ch = diffOverview(p, setFinalExit(p, { kind: 'builtin', name: 'REJECT' }));
    expect(ch.routes.has('__FINAL__')).toBe(true);
  });

  it('highlights only the edited groups and their new link when an exit stack splits', () => {
    let before = base();
    for (const id of ['hk', 'tw']) {
      before = addSubscription(before, { id, name: id, kind: 'airport', urlSecretRef: id });
    }
    for (const id of ['a', 'b', 'c', 'd']) {
      before = addPolicy(before, {
        id, name: id, type: 'select',
        members: [{ kind: 'filter', filter: { subscriptionIds: ['hk'], keywordGroups: [], excludeKeywords: [] } }],
      });
      before = updateRoute(before, id, { target: { kind: 'policy', policyId: id } });
    }
    const after = {
      ...before,
      policies: before.policies.map((p) => ['c', 'd'].includes(p.id) ? {
        ...p,
        members: [...p.members, {
          kind: 'filter' as const, filter: { subscriptionIds: ['tw'], keywordGroups: [], excludeKeywords: [] },
        }],
      } : p),
    };
    const ch = diffOverview(before, after);
    expect(ch.editedPolicies).toEqual(new Set(['c', 'd']));
    expect(ch.added).toEqual(new Set(['stack:c']));
    expect(ch.changed.size).toBe(0);
    expect(ch.links).toEqual(new Set(['stack:c->sub:tw']));
    const draft = diffOverview(before, after, { disableStacking: true });
    expect(draft.changed).toEqual(new Set(['policy:c', 'policy:d']));
    expect(draft.links).toEqual(new Set(['policy:c->sub:tw', 'policy:d->sub:tw']));
  });

  it('highlights only the renamed chip even when neighbouring selects differ only by default', () => {
    let before = base();
    for (const id of ['a', 'b']) {
      before = addPolicy(before, {
        id, name: id, type: 'select',
        members: [
          { kind: 'builtin', name: id === 'a' ? 'DIRECT' : 'PROXY' },
          { kind: 'builtin', name: id === 'a' ? 'PROXY' : 'DIRECT' },
        ],
      });
      before = updateRoute(before, id, { target: { kind: 'policy', policyId: id } });
    }
    const after = updateRoute(before, 'b', { name: 'Renamed' });
    const change = diffOverview(before, after);
    expect(change.routes).toEqual(new Set(['b']));
    expect(change.changed.size + change.added.size + change.links.size).toBe(0);
  });

  it('ignores layout-only changes such as a frozen card order', () => {
    const p = base();
    const next = keepCanvasOrder(p, reorderRoutes(p, 3, 0));
    const ch = diffOverview(reorderRoutes(p, 3, 0), next);
    expect(isEmptyChange(ch)).toBe(true);
  });
});
