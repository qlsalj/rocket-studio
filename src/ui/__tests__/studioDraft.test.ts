import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import {
  addCardsToSandbox, applySandboxToMain, commitOnBoard, createSandboxBoard, previewApplySandbox,
  projectForBoard, setSandboxProxyTakeover,
} from '@shared/model/layerDraft';
import { addBoard, findBoard } from '@shared/model/layout';
import {
  addChain, addPolicy, addRoute, addSubscription, deleteRoute, setFinalExit, updateChain, updatePolicy,
  updateRoute, upsertRuleSetEntry,
} from '@shared/model/ops';
import type { Project, RouteMatch } from '@shared/model/types';
import { applyDefaultLine, getDefaultLine } from '../lineModel';
import { saveDrawerRoute } from '../routeDrawerModel';
import { changeStudioProject, setStudioTakeover, studioView } from '../studioDraft';

const proxy = { kind: 'builtin', name: 'PROXY' } as const;
const direct = { kind: 'builtin', name: 'DIRECT' } as const;
const group = (policyId: string) => ({ kind: 'policy', policyId } as const);
const chain = (chainId: string) => ({ kind: 'chain', chainId } as const);
const matches: RouteMatch[] = [{ kind: 'rule', type: 'DOMAIN', value: 'one.example.org' }];
const draft = (p: Project) => findBoard(p, 'd')!.draft!;
const edit = (p: Project, update: (p: Project) => Project) => changeStudioProject(p, 'd', update);
const view = (p: Project) => studioView(p, 'd');

function sample() {
  let p = addSubscription(createEmptyProject(), { id: 'vps', name: 'VPS', kind: 'landing', urlSecretRef: 'ref' });
  p = addPolicy(p, { id: 'front', name: 'Front', type: 'fallback', members: [direct] });
  p = addChain(p, { id: 'c', name: 'Relay', via: group('front'), landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'Relay' } });
  p = addPolicy(p, { id: 'hub', name: 'Hub', type: 'fallback', members: [chain('c')] });
  for (const id of ['Service', 'Final']) {
    p = addPolicy(p, { id, name: id, type: 'select', members: [group('hub'), proxy] });
  }
  p = addRoute(p, { id: 'r', name: 'One', target: group('Service'), matches, enabled: true });
  p = addRoute(p, { id: 'two', name: 'Two', target: proxy, matches, enabled: true });
  p = setFinalExit(p, group('Final'));
  return createSandboxBoard(p, { id: 'd', name: 'draft' });
}

describe('editing the post-apply studio view', () => {
  it('allows a main line to receive PROXY traffic without altering the current configuration', () => {
    const main = sample();
    const changed = setStudioTakeover(main, 'd', group('hub'));
    expect(draft(changed).proxyTakeoverExit).toEqual(group('hub'));
    expect(changed.routes).toBe(main.routes);
    expect(view(changed).routes.find(r => r.id === 'two')?.target).toEqual(group('hub'));
    expect(setStudioTakeover(main, 'd', group('missing'))).toBe(main);
  });

  it('commits only changed default selectors and resolves their main dependencies without copying them', () => {
    const main = sample();
    expect(view(main)).toBe(main);
    const result = edit(main, p => applyDefaultLine(p, chain('c')));
    expect(result.policies).toBe(main.policies);
    expect(result.routes).toBe(main.routes);
    expect(result.chains).toBe(main.chains);
    expect(draft(result).policies.map(p => p.id)).toEqual(['Service', 'Final']);
    expect(draft(result).chains).toEqual([]);
    expect(draft(result).routes).toEqual([]);
    expect(projectForBoard(result, 'd').policies.find(g => g.id === 'front')).toBeDefined();
    expect(getDefaultLine(view(result))).toEqual(chain('c'));
    expect(view(result).layout).toBe(result.layout);
    expect(previewApplySandbox(result, 'd').totalChanges).toBe(2);
    expect(edit(result, p => structuredClone(p))).toBe(result);
    const reverted = edit(result, p => applyDefaultLine(p, group('hub')));
    expect(previewApplySandbox(reverted, 'd').totalChanges).toBe(0);
  });

  it('edits a main route and creates a custom rule set only in the draft, preserving unrelated lines', () => {
    const main = sample();
    const entry = { id: 'custom', name: 'Custom', shadowrocketUrl: 'https://example.org/one.list' };
    const next = edit(main, p => saveDrawerRoute(p, 'r', 'Edited', {
      matches: [{ kind: 'ruleset', ruleSetId: 'custom' }], additions: [entry],
    }, group('hub')));
    expect(next.settings).toBe(main.settings);
    expect(draft(next).ruleSets).toEqual([entry]);
    expect(draft(next).policies).toHaveLength(0);
    expect(draft(next).routes).toMatchObject([{ id: 'r', name: 'Edited', target: group('hub') }]);
    expect(projectForBoard(next, 'd').policies.find(g => g.id === 'hub')).toBeDefined();
    const applied = applySandboxToMain(next, 'd').project;
    expect(applied.routes).toEqual(view(next).routes);
    expect(applied.settings.ruleSets).toEqual([entry]);
    expect(applied.routes[1]).toEqual(main.routes[1]);
  });

  it('maps merged ids back to the existing draft overrides, including same-URL custom rules and references', () => {
    const rs = { id: 'main', name: 'Example', shadowrocketUrl: 'https://example.org/example.list' };
    const main = upsertRuleSetEntry(sample(), rs);
    const original = commitOnBoard(main, 'd', p => {
      let d = upsertRuleSetEntry(p, { ...rs, id: 'draftRule' });
      d = addPolicy(d, { id: 'draftFront', name: 'Front', type: 'fallback', members: [proxy] });
      d = addChain(d, { ...main.chains[0], id: 'draftChain', via: group('draftFront') });
      return addRoute(d, { id: 'draftRoute', name: 'One', target: chain('draftChain'),
        matches: [{ kind: 'ruleset', ruleSetId: 'draftRule' }], enabled: true });
    });
    expect(view(original).routes[0]).toMatchObject({ id: 'r', target: chain('c'), matches: [{ ruleSetId: 'main' }] });
    const next = edit(original, p => {
      let n = updateRoute(p, 'r', { note: 'edit' });
      n = updatePolicy(n, 'front', { members: [direct, proxy] });
      n = updateChain(n, 'c', { landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'Updated' } });
      return updatePolicy(n, 'hub', { members: [chain('c'), direct] });
    });
    expect(draft(next).chains).toMatchObject([{ id: 'draftChain', via: group('draftFront'), landing: { nodeName: 'Updated' } }]);
    expect(draft(next).routes).toMatchObject([{ id: 'draftRoute', target: chain('draftChain'),
      matches: [{ ruleSetId: 'draftRule' }], note: 'edit' }]);
    expect(draft(next).policies).toMatchObject([
      { id: 'draftFront', members: [direct, proxy] }, { id: 'hub', members: [chain('draftChain'), direct] },
    ]);
    expect(view(next).chains).toMatchObject([{ id: 'c', via: group('front'), landing: { nodeName: 'Updated' } }]);
  });

  it('simulates PROXY takeover without duplicating inferred overrides, and honors an explicit PROXY choice', () => {
    const base = setFinalExit(sample(), proxy);
    const imported = addCardsToSandbox(base, 'd', ['policy:hub']);
    const main = setSandboxProxyTakeover(imported, 'd', group('hub'));
    expect(view(main).routes[1].target).toEqual(group('hub'));
    expect(view(main).final).toEqual(group('hub'));
    const next = edit(main, p => updateRoute(p, 'r', { name: 'New' }));
    expect(draft(next).routes.map(r => r.id)).toEqual(['r']);
    expect(draft(next).final).toBeUndefined();
    expect(draft(next).proxyTakeoverExit).toEqual(group('hub'));
    const reset = edit(next, p => setFinalExit(updateRoute(p, 'two', { target: proxy }), proxy));
    expect(view(reset).routes[1].target).toEqual(proxy);
    expect(view(reset).final).toEqual(proxy);
  });

  it('shares subscriptions, permits draft-only deletions and refuses stale board edits', () => {
    const main = sample();
    const next = edit(main, p => addRoute(addSubscription(p, {
      id: 'sub', name: 'New', kind: 'airport', urlSecretRef: 'mock',
    }), { id: 'new', name: 'Three', target: direct, matches, enabled: true }));
    expect(next.subscriptions.length).toBe(2);
    expect(draft(next).routes).toHaveLength(1);
    expect(edit(next, p => deleteRoute(p, 'r').project)).toBe(next);
    const removed = edit(next, p => deleteRoute(p, 'new').project);
    expect(draft(removed).routes).toHaveLength(0);
    expect(changeStudioProject(main, 'missing', p => setFinalExit(p, direct))).toBe(main);
    expect(changeStudioProject(main, null, p => setFinalExit(p, direct)).final).toEqual(direct);
    const viewBoard = addBoard(main, { id: 'regular', name: 'view' });
    expect(changeStudioProject(viewBoard, 'regular', p => setFinalExit(p, direct)).final).toEqual(direct);
  });
});
