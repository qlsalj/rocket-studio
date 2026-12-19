import { describe, expect, it } from 'vitest';
import { analyzeRoutes } from '../analysis/index';
import { buildOverview } from '../analysis/overview';
import { compileShadowrocket } from '../compile/shadowrocket';
import { GITHUB_RULESET_CATALOG } from '../github-catalog';
import { createEmptyProject } from '../model/defaults';
import {
  addCardsToSandbox,
  applySandboxToMain,
  commitOnBoard,
  createSandboxBoard,
  LOCAL_DEVICE_KEY,
  previewApplySandbox,
  projectForBoard,
  setSandboxProxyTakeover,
} from '../model/layerDraft';
import {
  addSandboxBoard,
  findBoard,
  removeCardFromBoard,
  setBoardLocalEntryTargets,
  updateBoardDraft,
} from '../model/layout';
import {
  addChain,
  updateChain,
  addPolicy,
  addRoute,
  addSubscription,
  deletePolicy,
  setFinalExit,
  updatePolicy,
  updateSubscription,
  upsertRuleSetEntry,
} from '../model/ops';
import { splitRouteSubset } from '../model/routeSplit';
import { validateProject } from '../model/validate';
import { connectLocalEntry, connectOverviewCards } from '../model/wireOps';
import type { Project, RuleSetEntry } from '../model/types';

function makeMainProject(): Project {
  let p = createEmptyProject('主配置');
  p = addSubscription(p, {
    id: 'sub-airport',
    name: '机场A',
    kind: 'airport',
    urlSecretRef: 'sec-airport-url',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '剩余流量: 999G', type: 'trojan', region: 'OTHER' },
        { name: '🇭🇰 香港 01', type: 'trojan', region: 'HK' },
        { name: '🇭🇰 香港 02', type: 'trojan', region: 'HK' },
        { name: '🇺🇸 US 美国 01', type: 'trojan', region: 'US' },
      ],
    },
  });
  p = addSubscription(p, {
    id: 'sub-vps',
    name: '落地VPS',
    kind: 'landing',
    urlSecretRef: 'sec-vps-url',
    shadowrocketMode: 'app',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '到期: 2027-06-01', type: 'vless', region: 'OTHER' },
        { name: '🇹🇼 HiNet 家宽', type: 'vless', region: 'TW' },
        { name: '🇺🇸 AT&T 住宅', type: 'vless', region: 'US' },
      ],
    },
  });

  p = upsertRuleSetEntry(p, {
    id: 'rs-ai',
    name: 'AI 综合',
    category: 'AI',
    shadowrocketUrl: 'https://example.com/AI.list',
    mihomo: { url: 'https://example.com/AI.yaml', behavior: 'classical', format: 'yaml' },
  });

  p = addPolicy(p, {
    id: 'pol-old-us',
    name: '旧美西组',
    type: 'url-test',
    members: [
      {
        kind: 'filter',
        filter: { subscriptionIds: ['sub-airport'], keywordGroups: [['US']], excludeKeywords: ['剩余'] },
      },
    ],
  });
  p = addPolicy(p, {
    id: 'pol-ai',
    name: 'AI',
    type: 'select',
    members: [
      { kind: 'policy', policyId: 'pol-old-us' },
      { kind: 'builtin', name: 'PROXY' },
    ],
  });
  p = addPolicy(p, {
    id: 'pol-google',
    name: 'Google',
    type: 'select',
    members: [{ kind: 'policy', policyId: 'pol-old-us' }],
  });

  p = addRoute(p, {
    id: 'route-apple',
    name: 'Apple',
    matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'apple.com' }],
    target: { kind: 'builtin', name: 'DIRECT' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'route-ai',
    name: 'AI',
    matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai' }],
    target: { kind: 'policy', policyId: 'pol-ai' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'route-google',
    name: 'Google',
    matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'google.com' }],
    target: { kind: 'policy', policyId: 'pol-google' },
    enabled: true,
  });
  p = setFinalExit(p, { kind: 'builtin', name: 'DIRECT' });
  return p;
}

describe('layerDraft sandbox isolation & lifecycle', () => {
  it('keeps a draft chain when the front selector is cleared or changed', () => {
    const main = makeMainProject();
    const board = createSandboxBoard(main, { id: 'sb', name: '草稿' });
    const draft = commitOnBoard(board, 'sb', (p) => addChain(p, {
      id: 'relay', name: 'Relay',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'VPS' },
      via: { kind: 'builtin', name: 'DIRECT' },
    }));
    const empty = commitOnBoard(draft, 'sb', (p) => updateChain(p, 'relay', { via: undefined }));
    expect(empty).toBe(draft);
    const changed = commitOnBoard(empty, 'sb', (p) =>
      updateChain(p, 'relay', { via: { kind: 'builtin', name: 'PROXY' } }));
    expect(projectForBoard(changed, 'sb').chains).toEqual([
      { ...projectForBoard(draft, 'sb').chains[0], via: { kind: 'builtin', name: 'PROXY' } },
    ]);
    expect(changed.chains).toEqual(main.chains);
  });

  it('retains references outside the board and previews explicit member removals', () => {
    const p = addCardsToSandbox(createSandboxBoard(makeMainProject(), { id: 'sb', name: 'draft' }), 'sb', ['policy:pol-ai']);
    const eff = projectForBoard(p, 'sb');
    expect(eff.policies.find(x => x.id === 'pol-ai')?.members).toEqual(p.policies.find(x => x.id === 'pol-ai')?.members);
    expect(eff.policies.some(x => x.id === 'pol-old-us')).toBe(true);
    const edit = commitOnBoard(p, 'sb', d => ({ ...d, policies: d.policies.map(g => g.id === 'pol-ai'
      ? { ...g, type: 'fallback' as const, members: g.members.slice(0, 1),
        healthCheck: { ...g.healthCheck, intervalSec: 120 } } : g) }));
    const changes = JSON.stringify(previewApplySandbox(edit, 'sb').policies);
    expect(changes).toContain('PROXY');
    expect(changes).toContain('故障转移');
    expect(changes).toMatch(/检测间隔（秒）.*300 → 120/);
    expect(changes).not.toMatch(/intervalSec|fallback/);
    expect(applySandboxToMain(edit, 'sb').project.policies.find(x => x.id === 'pol-ai')?.members)
      .toEqual([{ kind: 'policy', policyId: 'pol-old-us' }]);
  });

  it('starts clean with local:device anchor, zero old wires, and never changes compiled main output', () => {
    const main = makeMainProject();
    let p = createSandboxBoard(main, { id: 'sb-1', name: '草稿 1' });
    const board = findBoard(p, 'sb-1')!;
    expect(board.mode).toBe('sandbox');
    expect(board.cards).toEqual([LOCAL_DEVICE_KEY]);
    expect(board.localEntryTargets).toEqual([]);
    expect(board.draft).toEqual({ policies: [], chains: [], routes: [], ruleSets: [] });

    // Pull existing subscriptions and main AI policy into sandbox with zero old wires
    p = addCardsToSandbox(p, 'sb-1', ['sub:sub-airport', 'sub:sub-vps', 'policy:pol-ai']);
    const eff = projectForBoard(p, 'sb-1');

    // Shared pools remain readable
    expect(eff.subscriptions).toHaveLength(2);
    // Keep upstream members even when the cards are not drawn.
    const effAi = eff.policies.find((x) => x.id === 'pol-ai');
    expect(effAi).toBeDefined();
    expect(effAi?.members).toEqual(main.policies.find(x => x.id === 'pol-ai')?.members);
    // AI route chip is projected so it is immediately splittable & re-wireable
    expect(eff.routes.map((r) => r.id)).toEqual(['route-ai']);
    expect(findBoard(p, 'sb-1')!.cards).not.toContain('policy:pol-old-us');

    // Untouched imported cards produce ZERO spurious apply diffs
    const preview = previewApplySandbox(p, 'sb-1');
    expect(preview.totalChanges).toBe(0);
    expect(preview.policies).toEqual([]);
    expect(preview.routes).toEqual([]);
    expect(preview.finalChanged).toBe(false);

    // Sandbox draft never affects compiled main output
    const body = (conf: string) => conf.split('\n').slice(1).join('\n');
    expect(body(compileShadowrocket(p, {}).conf)).toBe(body(compileShadowrocket(main, {}).conf));
  });

  it('keeps wires between cards that are all on the layer (全部加入 reproduces main)', () => {
    let p = createSandboxBoard(makeMainProject(), { id: 'sb-all', name: '草稿 全部' });
    p = addCardsToSandbox(p, 'sb-all', ['sub:sub-airport', 'policy:pol-old-us', 'policy:pol-ai']);
    const eff = projectForBoard(p, 'sb-all');
    // 旧美西组 → 机场A: both on the layer, wire kept
    expect(eff.policies.find((x) => x.id === 'pol-old-us')?.members).toHaveLength(1);
    // AI → 旧美西组 kept; AI → PROXY retained without a visible card
    expect(eff.policies.find((x) => x.id === 'pol-ai')?.members).toEqual([
      { kind: 'policy', policyId: 'pol-old-us' },
      { kind: 'builtin', name: 'PROXY' },
    ]);
    // Kept wires are not edits: nothing to apply
    expect(previewApplySandbox(p, 'sb-all').totalChanges).toBe(0);
  });

  it('syncs subscription edits back to shared pool while keeping policies/chains/routes isolated from main', () => {
    let p = createSandboxBoard(makeMainProject(), { id: 'sb-1', name: '草稿 1' });
    p = commitOnBoard(p, 'sb-1', (eff) => updateSubscription(eff, 'sub-airport', { name: '机场A-新' }));
    expect(p.subscriptions.find((s) => s.id === 'sub-airport')?.name).toBe('机场A-新');

    // Security invariant: LayerDraft never stores subscription URLs, secrets, or node URIs
    const draftJson = JSON.stringify(findBoard(p, 'sb-1')?.draft ?? {});
    expect(draftJson).not.toContain('sec-airport-url');
    expect(draftJson).not.toContain('sec-vps-url');
    expect(draftJson).not.toContain('urlSecretRef');
    expect(draftJson).not.toContain('uriSecretRef');
  });

  it('end-to-end: 本机 → 机场A → 落地VPS(fallback) → AI + split Gemini(dedicated policy → AT&T node) + applySandboxToMain keeps 0 shadowing and unrelated main routes intact', () => {
    let p = createSandboxBoard(makeMainProject(), { id: 'sb-e2e', name: '重构 AI 链路' });
    p = addCardsToSandbox(p, 'sb-e2e', ['sub:sub-airport', 'sub:sub-vps', 'policy:pol-ai']);

    // 1. Wire 本机 → 机场A
    p = commitOnBoard(p, 'sb-e2e', (eff) => connectLocalEntry(eff, 'sb-e2e', 'sub:sub-airport').project);
    expect(findBoard(p, 'sb-e2e')?.localEntryTargets).toEqual(['sub:sub-airport']);

    // 2. Wire 机场A → 落地VPS (HK fallback front policy + HiNet landing chain)
    let createdFrontKey = '';
    let createdChainKey = '';
    p = commitOnBoard(p, 'sb-e2e', (eff) => {
      const res = connectOverviewCards(eff, 'sub:sub-airport', 'sub:sub-vps', {
        landing: {
          landingNodeName: '🇹🇼 HiNet 家宽',
          frontRegions: ['HK'],
          frontStrategy: 'fallback',
          frontPolicyName: '香港前置',
          chainName: 'HiNet 台湾家宽',
        },
      });
      expect(res.changed).toBe(true);
      [createdFrontKey, createdChainKey] = res.createdCardKeys;
      return res.project;
    });
    const frontId = createdFrontKey.slice('policy:'.length);
    const chainId = createdChainKey.slice('chain:'.length);

    // Newly created cards auto-added to sandbox board.cards, main still untouched
    expect(findBoard(p, 'sb-e2e')?.cards).toContain(createdFrontKey);
    expect(findBoard(p, 'sb-e2e')?.cards).toContain(createdChainKey);
    expect(p.chains).toHaveLength(0);
    expect(p.policies.find((x) => x.id === 'pol-ai')?.members).toHaveLength(2); // main untouched!

    // 3. Wire HiNet 台湾家宽 chain → AI policy
    p = commitOnBoard(p, 'sb-e2e', (eff) => {
      const res = connectOverviewCards(eff, createdChainKey, 'policy:pol-ai');
      expect(res.changed).toBe(true);
      return res.project;
    });

    // 4. Split Gemini from AI route with dedicated policy group pointing to another VPS node (AT&T 住宅)
    const geminiCat = GITHUB_RULESET_CATALOG.find((c) => c.id === 'bm7-gemini')!;
    const geminiRs: RuleSetEntry = {
      id: geminiCat.id,
      name: 'Gemini',
      category: geminiCat.category,
      shadowrocketUrl: geminiCat.url,
      mihomo: geminiCat.mihomo,
    };
    let geminiRouteId = '';
    let geminiPolicyId = '';
    p = commitOnBoard(p, 'sb-e2e', (eff) => {
      const res = splitRouteSubset(eff, {
        parentRouteId: 'route-ai',
        subsetName: 'Gemini',
        subsetMatches: [{ kind: 'ruleset', ruleSetId: geminiRs.id }],
        ruleSetEntry: geminiRs,
        subsetTarget: {
          kind: 'node',
          node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 住宅' },
        },
        exitMode: 'dedicated-policy',
      });
      geminiRouteId = res.subsetRouteId;
      geminiPolicyId = res.createdPolicyId!;
      return res.project;
    });

    // Verify sandbox projection has Gemini immediately above AI
    const effAfterSplit = projectForBoard(p, 'sb-e2e');
    expect(effAfterSplit.routes.map((r) => r.name)).toEqual(['Gemini', 'AI']);

    // Verify Main is STILL 100% untouched before apply!
    expect(p.routes.map((r) => r.name)).toEqual(['Apple', 'AI', 'Google']);
    expect(p.chains).toHaveLength(0);
    expect(p.policies.find((x) => x.id === 'pol-ai')?.members).toEqual([
      { kind: 'policy', policyId: 'pol-old-us' },
      { kind: 'builtin', name: 'PROXY' },
    ]);

    // 5. Preview apply diff
    const preview = previewApplySandbox(p, 'sb-e2e', { overrideByName: true });
    expect(preview.policies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: frontId, name: '香港前置', action: 'add' }),
        expect.objectContaining({ id: 'pol-ai', name: 'AI', action: 'override', targetMainId: 'pol-ai' }),
        expect.objectContaining({ id: geminiPolicyId, name: 'Gemini', action: 'add' }),
      ]),
    );
    expect(preview.chains).toEqual([
      expect.objectContaining({ id: chainId, name: 'HiNet 台湾家宽', action: 'add' }),
    ]);
    expect(preview.routes).toEqual([
      expect.objectContaining({ id: geminiRouteId, name: 'Gemini', action: 'add' }),
    ]);
    expect(preview.ruleSetsAdded).toBe(1);
    expect(preview.finalChanged).toBe(false);

    // 6. Apply back to Main
    const applied = applySandboxToMain(p, 'sb-e2e', { keepBoard: true, overrideByName: true });
    const mainAfter = applied.project;

    // Gemini sits IMMEDIATELY ABOVE AI, while unrelated Apple, Google, FINAL stay intact in order!
    expect(mainAfter.routes.map((r) => r.name)).toEqual(['Apple', 'Gemini', 'AI', 'Google']);
    const mainGemini = mainAfter.routes.find((r) => r.id === geminiRouteId)!;
    expect(mainGemini.exceptionOf).toBe('route-ai');
    expect(mainGemini.target).toEqual({ kind: 'policy', policyId: geminiPolicyId });

    // AI policy overridden with HiNet chain; unrelated Google & 旧美西组 & FINAL stay untouched
    expect(mainAfter.policies.find((x) => x.id === 'pol-ai')?.members).toEqual([
      { kind: 'chain', chainId },
      { kind: 'policy', policyId: 'pol-old-us' },
      { kind: 'builtin', name: 'PROXY' },
    ]);
    expect(mainAfter.policies.find((x) => x.id === 'pol-google')?.members).toEqual([
      { kind: 'policy', policyId: 'pol-old-us' },
    ]);
    expect(mainAfter.routes.find((r) => r.id === 'route-apple')?.target).toEqual({
      kind: 'builtin',
      name: 'DIRECT',
    });
    expect(mainAfter.routes.find((r) => r.id === 'route-google')?.target).toEqual({
      kind: 'policy',
      policyId: 'pol-google',
    });
    expect(mainAfter.final).toEqual({ kind: 'builtin', name: 'DIRECT' });

    // Zero shadowing via analyzeRoutes (both Shadowrocket & Mihomo)!
    const cache = {
      'rs-ai': 'DOMAIN-SUFFIX,openai.com\nDOMAIN-SUFFIX,gemini.google.com',
      'bm7-gemini': 'DOMAIN-SUFFIX,gemini.google.com\nDOMAIN-SUFFIX,aistudio.google.com',
    };
    for (const target of ['shadowrocket', 'mihomo'] as const) {
      const analysis = analyzeRoutes(mainAfter, target, cache);
      const shadowIssues = analysis.issues.filter(
        (i) => i.code === 'RULE_SHADOWED' || i.code === 'RULE_SHADOWED_FULL',
      );
      expect(shadowIssues).toHaveLength(0);
    }

    // Zero model validation errors (no dangling IDs, no cycles, no duplicate names)
    expect(validateProject(mainAfter).filter((i) => i.severity === 'error')).toHaveLength(0);

    // Board kept with cleared draft -> preview now reports 0 changes
    expect(findBoard(mainAfter, 'sb-e2e')).not.toBeNull();
    expect(previewApplySandbox(mainAfter, 'sb-e2e').totalChanges).toBe(0);
  });

  it('remaps overridden policy/chain/route IDs across all references when matched by name and supports keepBoard=false', () => {
    let p = createSandboxBoard(makeMainProject(), { id: 'sb-remap', name: '同名覆盖测试' });

    // Create brand-new policy with different UUID named 'AI', brand-new route named 'AI' + split 'Gemini' referencing it
    p = commitOnBoard(p, 'sb-remap', (eff) => {
      let next = addPolicy(eff, {
        id: 'draft-ai-uuid',
        name: 'AI',
        type: 'fallback',
        members: [{ kind: 'builtin', name: 'DIRECT' }],
      });
      next = addRoute(next, {
        id: 'draft-route-ai-uuid',
        name: 'AI',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai' }],
        target: { kind: 'policy', policyId: 'draft-ai-uuid' },
        enabled: true,
      });
      next = splitRouteSubset(next, {
        parentRouteId: 'draft-route-ai-uuid',
        subsetName: 'Gemini',
        subsetMatches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'gemini.google.com' }],
        subsetTarget: { kind: 'policy', policyId: 'draft-ai-uuid' },
      }).project;
      return next;
    });

    const preview = previewApplySandbox(p, 'sb-remap', { overrideByName: true });
    expect(preview.policies).toEqual([
      expect.objectContaining({ id: 'draft-ai-uuid', action: 'override', targetMainId: 'pol-ai' }),
    ]);
    expect(preview.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'draft-route-ai-uuid',
          action: 'override',
          targetMainId: 'route-ai',
        }),
        expect.objectContaining({ name: 'Gemini', action: 'add' }),
      ]),
    );

    const applied = applySandboxToMain(p, 'sb-remap', { keepBoard: false, overrideByName: true });
    const main = applied.project;

    // Board removed when keepBoard=false
    expect(findBoard(main, 'sb-remap')).toBeNull();
    // Main 'pol-ai' overridden in place keeping its original ID; no dangling 'draft-ai-uuid' anywhere
    expect(main.policies.some((x) => x.id === 'draft-ai-uuid')).toBe(false);
    expect(main.policies.find((x) => x.id === 'pol-ai')?.type).toBe('fallback');
    // Gemini route remapped exceptionOf -> 'route-ai' and target -> 'pol-ai', positioned right above 'route-ai'
    expect(main.routes.map((r) => r.name)).toEqual(['Apple', 'Gemini', 'AI', 'Google']);
    const gemini = main.routes.find((r) => r.name === 'Gemini')!;
    expect(gemini.exceptionOf).toBe('route-ai');
    expect(gemini.target).toEqual({ kind: 'policy', policyId: 'pol-ai' });
    expect(validateProject(main).filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('adds deduped copies when overrideByName is false without touching main policy of the same name', () => {
    let p = createSandboxBoard(makeMainProject(), { id: 'sb-add', name: '新增模式' });
    p = commitOnBoard(p, 'sb-add', (eff) =>
      addPolicy(eff, {
        id: 'new-ai-copy',
        name: 'AI',
        type: 'fallback',
        members: [{ kind: 'builtin', name: 'DIRECT' }],
      }),
    );

    const preview = previewApplySandbox(p, 'sb-add', { overrideByName: false });
    expect(preview.policies).toEqual([
      expect.objectContaining({ id: 'new-ai-copy', name: 'AI', action: 'add' }),
    ]);

    const applied = applySandboxToMain(p, 'sb-add', { overrideByName: false });
    expect(applied.project.policies.find((x) => x.id === 'pol-ai')?.members).toHaveLength(2);
    expect(applied.project.policies.find((x) => x.id === 'new-ai-copy')?.name).toBe('AI 2');
    expect(validateProject(applied.project).filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('tracks FINAL override cleanly and supports layout sandbox helpers (addSandboxBoard, setBoardLocalEntryTargets, updateBoardDraft)', () => {
    let p = addSandboxBoard(makeMainProject(), {
      id: 'sb-layout',
      name: '布局测试',
      cards: [LOCAL_DEVICE_KEY, 'sub:sub-airport'],
    });
    p = setBoardLocalEntryTargets(p, 'sb-layout', ['sub:sub-airport', 'sub:sub-airport']);
    expect(findBoard(p, 'sb-layout')?.localEntryTargets).toEqual(['sub:sub-airport']);

    p = updateBoardDraft(p, 'sb-layout', (draft) => ({
      ...draft,
      final: { kind: 'policy', policyId: 'pol-ai' },
    }));
    const preview = previewApplySandbox(p, 'sb-layout');
    expect(preview.finalChanged).toBe(true);
    expect(preview.previousFinal).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(preview.nextFinal).toEqual({ kind: 'policy', policyId: 'pol-ai' });
    expect(preview.totalChanges).toBe(1);

    const applied = applySandboxToMain(p, 'sb-layout');
    expect(applied.project.final).toEqual({ kind: 'policy', policyId: 'pol-ai' });
    expect(applied.touchedCardKeys).toContain('policy:pol-ai');
  });

  it('full PROXY takeover: redirects PROXY routes + FINAL + untouched policy PROXY members in-place with dedupe & cycle guard, supports replaceProxyInPolicies=false, and clears on policy delete', () => {
    let base = makeMainProject();
    // Add main policies containing PROXY in slot 0 (and one cyclic policy + one already referencing target)
    base = addPolicy(base, {
      id: 'pol-netflix',
      name: 'Netflix',
      type: 'select',
      members: [
        { kind: 'builtin', name: 'PROXY' },
        { kind: 'policy', policyId: 'pol-old-us' },
        { kind: 'builtin', name: 'DIRECT' },
      ],
    });
    base = addPolicy(base, {
      id: 'pol-apple-grp',
      name: 'AppleGroup',
      type: 'select',
      members: [
        { kind: 'builtin', name: 'PROXY' },
        { kind: 'policy', policyId: 'pol-most-existing' },
        { kind: 'builtin', name: 'DIRECT' },
      ],
    });
    base = addPolicy(base, {
      id: 'pol-cycle-target',
      name: 'CycleGroup',
      type: 'select',
      members: [
        { kind: 'builtin', name: 'PROXY' },
        { kind: 'policy', policyId: 'pol-old-us' },
      ],
    });
    base = addPolicy(base, {
      id: 'pol-most-existing',
      name: '大部分服务',
      type: 'select',
      members: [{ kind: 'policy', policyId: 'pol-old-us' }],
    });
    // Also update pol-google to have PROXY first
    base = {
      ...base,
      policies: base.policies.map((p) =>
        p.id === 'pol-google'
          ? {
              ...p,
              members: [
                { kind: 'builtin', name: 'PROXY' },
                { kind: 'policy', policyId: 'pol-old-us' },
              ],
            }
          : p,
      ),
    };
    // Add main routes targeting PROXY, DIRECT, and REJECT; set FINAL to PROXY
    base = addRoute(base, {
      id: 'route-github',
      name: 'GitHub',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'github.com' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    base = addRoute(base, {
      id: 'route-ad',
      name: 'AdBlock',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'ads.example.com' }],
      target: { kind: 'builtin', name: 'REJECT' },
      enabled: true,
    });
    base = setFinalExit(base, { kind: 'builtin', name: 'PROXY' });

    let p = createSandboxBoard(base, { id: 'sb-takeover', name: '接管 PROXY' });
    p = addCardsToSandbox(p, 'sb-takeover', ['sub:sub-airport', 'sub:sub-vps', 'policy:pol-ai']);

    // Builtin cannot be set as takeover target
    expect(
      findBoard(setSandboxProxyTakeover(p, 'sb-takeover', { kind: 'builtin', name: 'DIRECT' }), 'sb-takeover')
        ?.draft?.proxyTakeoverExit,
    ).toBeUndefined();

    // Create a draft policy named '大部分服务' (overrides pol-most-existing by name!)
    // which also references 'pol-cycle-target' to verify cycle protection skips pol-cycle-target,
    // override 'pol-ai' in draft (so AI is explicitly configured in sandbox and not touched by PROXY takeover),
    // plus create a draft standalone route 'twing.com' and a split 'Gemini' route.
    p = commitOnBoard(p, 'sb-takeover', (eff) => {
      let next = connectOverviewCards(
        eff,
        'node:sub:sub-vps:🇹🇼 HiNet 家宽',
        'policy:pol-ai',
      ).project;
      next = addPolicy(next, {
        id: 'draft-most-id',
        name: '大部分服务',
        type: 'fallback',
        members: [
          {
            kind: 'filter',
            filter: { subscriptionIds: ['sub-airport'], keywordGroups: [['HK', '香港']], excludeKeywords: ['剩余'] },
          },
          { kind: 'policy', policyId: 'pol-cycle-target' },
        ],
      });
      next = addRoute(next, {
        id: 'route-twing',
        name: 'twing.com',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'twing.com' }],
        target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' } },
        enabled: true,
      });
      next = splitRouteSubset(next, {
        parentRouteId: 'route-ai',
        subsetName: 'Gemini',
        subsetMatches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'gemini.google.com' }],
        subsetTarget: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 住宅' } },
        exitMode: 'dedicated-policy',
      }).project;
      return next;
    });

    p = setSandboxProxyTakeover(p, 'sb-takeover', { kind: 'policy', policyId: 'draft-most-id' });
    expect(findBoard(p, 'sb-takeover')?.draft?.proxyTakeoverExit).toEqual({
      kind: 'policy',
      policyId: 'draft-most-id',
    });

    // Verify clearing when deleting the takeover policy inside sandbox
    const afterDel = commitOnBoard(p, 'sb-takeover', (eff) => deletePolicy(eff, 'draft-most-id').project);
    expect(findBoard(afterDel, 'sb-takeover')?.draft?.proxyTakeoverExit).toBeUndefined();

    // Preview accurately reports remapped target, routes, FINAL, and non-cyclic policies
    const preview = previewApplySandbox(p, 'sb-takeover', { overrideByName: true });
    expect(preview.proxyTakeover).toBeDefined();
    expect(preview.proxyTakeover?.targetExit).toEqual({ kind: 'policy', policyId: 'pol-most-existing' });
    expect(preview.proxyTakeover?.targetName).toBe('大部分服务');
    expect(preview.proxyTakeover?.affectedRouteCount).toBe(1);
    expect(preview.proxyTakeover?.affectedRouteLabels).toEqual(['GitHub']);
    expect(preview.proxyTakeover?.affectsFinal).toBe(true);
    expect(preview.proxyTakeover?.affectedPolicyMemberCount).toBe(3);
    expect(preview.proxyTakeover?.affectedPolicyNames).toEqual(
      expect.arrayContaining(['Google', 'Netflix', 'AppleGroup']),
    );
    expect(preview.proxyTakeover?.affectedPolicyNames).not.toContain('CycleGroup');
    expect(preview.proxyTakeover?.affectedPolicyNames).not.toContain('大部分服务');

    // Apply with explicit policy replacement
    const applied = applySandboxToMain(p, 'sb-takeover', { overrideByName: true, replaceProxyInPolicies: true });
    const main = applied.project;

    // 1. Direct PROXY route redirected; DIRECT / REJECT / AI / twing / Gemini untouched by takeover
    expect(main.routes.find((r) => r.id === 'route-github')?.target).toEqual({
      kind: 'policy',
      policyId: 'pol-most-existing',
    });
    expect(main.routes.find((r) => r.id === 'route-apple')?.target).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(main.routes.find((r) => r.id === 'route-ad')?.target).toEqual({ kind: 'builtin', name: 'REJECT' });
    expect(main.routes.find((r) => r.id === 'route-ai')?.target).toEqual({ kind: 'policy', policyId: 'pol-ai' });
    expect(main.routes.find((r) => r.id === 'route-twing')?.target).toEqual({
      kind: 'node',
      node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' },
    });

    // 2. FINAL redirected to remapped 大部分服务
    expect(main.final).toEqual({ kind: 'policy', policyId: 'pol-most-existing' });

    // 3. Untouched main policies have slot-0 PROXY replaced in-place, deduped, and cycle-guarded
    expect(main.policies.find((x) => x.id === 'pol-google')?.members).toEqual([
      { kind: 'policy', policyId: 'pol-most-existing' },
      { kind: 'policy', policyId: 'pol-old-us' },
    ]);
    expect(main.policies.find((x) => x.id === 'pol-netflix')?.members).toEqual([
      { kind: 'policy', policyId: 'pol-most-existing' },
      { kind: 'policy', policyId: 'pol-old-us' },
      { kind: 'builtin', name: 'DIRECT' },
    ]);
    // AppleGroup had [PROXY, pol-most-existing, DIRECT] -> deduped keeping slot 0!
    expect(main.policies.find((x) => x.id === 'pol-apple-grp')?.members).toEqual([
      { kind: 'policy', policyId: 'pol-most-existing' },
      { kind: 'builtin', name: 'DIRECT' },
    ]);
    // CycleGroup was skipped due to cycle guard (keeps PROXY, zero cycle!)
    expect(main.policies.find((x) => x.id === 'pol-cycle-target')?.members[0]).toEqual({
      kind: 'builtin',
      name: 'PROXY',
    });
    expect(validateProject(main).filter((i) => i.severity === 'error')).toHaveLength(0);

    // The default skips policy member replacement
    const appliedNoPol = applySandboxToMain(p, 'sb-takeover', {
      overrideByName: true,
    });
    expect(appliedNoPol.project.routes.find((r) => r.id === 'route-github')?.target).toEqual({
      kind: 'policy',
      policyId: 'pol-most-existing',
    });
    expect(appliedNoPol.project.final).toEqual({ kind: 'policy', policyId: 'pol-most-existing' });
    expect(appliedNoPol.project.policies.find((x) => x.id === 'pol-google')?.members[0]).toEqual({
      kind: 'builtin',
      name: 'PROXY',
    });
    expect(appliedNoPol.project.policies.find((x) => x.id === 'pol-netflix')?.members[0]).toEqual({
      kind: 'builtin',
      name: 'PROXY',
    });
  });

  it('places newly created standalone draft routes (e.g. twing.com) above broad rules without reverse-shadowing finer rules and preserves batch order', () => {
    let base = makeMainProject();
    base = upsertRuleSetEntry(base, {
      id: 'rs-global',
      name: 'Global',
      shadowrocketUrl: 'https://example.com/Global.list',
      mihomo: { url: 'https://example.com/Global.yaml', behavior: 'classical', format: 'yaml' },
    });
    // Main routes: [Exact sub.twing.com (DOMAIN), AI (ruleset), Global (broad ruleset), CN (GEOIP)]
    base = {
      ...base,
      routes: [
        {
          id: 'r-exact-sub',
          name: 'sub.twing.com',
          matches: [{ kind: 'rule', type: 'DOMAIN', value: 'sub.twing.com' }],
          target: { kind: 'builtin', name: 'DIRECT' },
          enabled: true,
        },
        {
          id: 'route-ai',
          name: 'AI',
          matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai' }],
          target: { kind: 'policy', policyId: 'pol-ai' },
          enabled: true,
        },
        {
          id: 'r-global',
          name: 'Global',
          matches: [{ kind: 'ruleset', ruleSetId: 'rs-global' }],
          target: { kind: 'builtin', name: 'PROXY' },
          enabled: true,
        },
        {
          id: 'r-cn',
          name: 'CN GeoIP',
          matches: [{ kind: 'rule', type: 'GEOIP', value: 'CN', noResolve: true }],
          target: { kind: 'builtin', name: 'DIRECT' },
          enabled: true,
        },
      ],
    };

    let p = createSandboxBoard(base, { id: 'sb-place', name: '独立规则放置' });
    p = commitOnBoard(p, 'sb-place', (eff) => {
      let next = addRoute(eff, {
        id: 'r-twing',
        name: 'twing.com',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'twing.com' }],
        target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇹🇼 HiNet 家宽' } },
        enabled: true,
      });
      next = addRoute(next, {
        id: 'r-cursor',
        name: 'cursor.sh',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'cursor.sh' }],
        target: { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 住宅' } },
        enabled: true,
      });
      return next;
    });

    const applied = applySandboxToMain(p, 'sb-place');
    const names = applied.project.routes.map((r) => r.name);

    // Finer exact DOMAIN `sub.twing.com` stays #0 (not reverse-shadowed!),
    // `twing.com` and `cursor.sh` keep their relative order right below it and ABOVE AI / Global / CN (never at bottom!)
    expect(names).toEqual(['sub.twing.com', 'twing.com', 'cursor.sh', 'AI', 'Global', 'CN GeoIP']);

    // Verify 0 shadowing for `twing.com` even when Global.list also contains twing.com!
    const analysis = analyzeRoutes(applied.project, 'shadowrocket', {
      'rs-ai': 'DOMAIN-SUFFIX,openai.com',
      'rs-global': 'DOMAIN-SUFFIX,twing.com\nDOMAIN-SUFFIX,cursor.sh\nDOMAIN-SUFFIX,example.org',
    });
    const twingShadowed = analysis.issues.filter(
      (i) =>
        (i.code === 'RULE_SHADOWED' || i.code === 'RULE_SHADOWED_FULL' || i.code === 'ROUTE_UNREACHABLE') &&
        (i.ref?.id === 'r-twing' || i.ref?.id === 'r-exact-sub' || i.ref?.id === 'r-cursor'),
    );
    expect(twingShadowed).toHaveLength(0);
  });

  it('regression #99: disableStacking keeps sandbox policy cards unstacked, commitOnBoard adds node/builtin route exit keys, removeCardFromBoard clears proxyTakeoverExit, and renamed overrides dedupe cleanly', () => {
    // Give both groups identical initial membership: importing no longer clears their differences.
    const source = makeMainProject();
    source.policies.find(g => g.id === 'pol-google')!.members = source.policies.find(g => g.id === 'pol-ai')!.members;
    let p = createSandboxBoard(source, { id: 'sb-reg', name: '回归测试' });
    p = addCardsToSandbox(p, 'sb-reg', ['sub:sub-airport', 'sub:sub-vps', 'policy:pol-ai', 'policy:pol-google']);

    // 1. Wire identical chain into BOTH pol-ai & pol-google: default buildOverview stacks them,
    //    while buildOverview(eff, { disableStacking: true }) keeps individual policy:<id> cards!
    let chainKey = '';
    p = commitOnBoard(p, 'sb-reg', (eff) => {
      const relay = connectOverviewCards(eff, 'sub:sub-airport', 'sub:sub-vps', {
        landing: {
          landingNodeName: '🇹🇼 HiNet 家宽',
          frontRegions: ['HK'],
          frontStrategy: 'fallback',
        },
      });
      chainKey = relay.createdCardKeys[1];
      let next = connectOverviewCards(relay.project, chainKey, 'policy:pol-ai').project;
      next = connectOverviewCards(next, chainKey, 'policy:pol-google').project;
      return next;
    });
    const effStacked = projectForBoard(p, 'sb-reg');
    expect(buildOverview(effStacked).exits.some((e) => e.card.kind === 'stack')).toBe(true);
    const unstackedKeys = buildOverview(effStacked, { disableStacking: true }).exits.map(
      (e) => e.card.key,
    );
    expect(unstackedKeys).toContain('policy:pol-ai');
    expect(unstackedKeys).toContain('policy:pol-google');

    // 2. commitOnBoard adds node:* and builtin:* exit card keys when routes are added or retargeted
    p = commitOnBoard(p, 'sb-reg', (eff) =>
      splitRouteSubset(eff, {
        parentRouteId: 'route-ai',
        subsetName: 'Gemini直绑',
        subsetMatches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'gemini.google.com' }],
        subsetTarget: {
          kind: 'node',
          node: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇺🇸 AT&T 住宅' },
        },
        exitMode: 'direct',
      }).project,
    );
    expect(findBoard(p, 'sb-reg')?.cards).toContain('node:sub:sub-vps:🇺🇸 AT&T 住宅');

    p = commitOnBoard(p, 'sb-reg', (eff) =>
      addRoute(eff, {
        id: 'r-direct-new',
        name: '直连规则',
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'direct.example.com' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      }),
    );
    expect(findBoard(p, 'sb-reg')?.cards).toContain('builtin:DIRECT');

    // 3. removeCardFromBoard clears proxyTakeoverExit when its card is removed
    p = setSandboxProxyTakeover(p, 'sb-reg', { kind: 'policy', policyId: 'pol-google' });
    expect(findBoard(p, 'sb-reg')?.draft?.proxyTakeoverExit).toEqual({
      kind: 'policy',
      policyId: 'pol-google',
    });
    // Removing an unrelated card keeps proxyTakeoverExit
    p = removeCardFromBoard(p, 'sb-reg', 'builtin:DIRECT');
    expect(findBoard(p, 'sb-reg')?.draft?.proxyTakeoverExit).toEqual({
      kind: 'policy',
      policyId: 'pol-google',
    });
    // Removing the takeover card itself clears proxyTakeoverExit
    p = removeCardFromBoard(p, 'sb-reg', 'policy:pol-google');
    expect(findBoard(p, 'sb-reg')?.draft?.proxyTakeoverExit).toBeUndefined();

    // 4. Renaming an overridden policy to collide with an untouched main policy ('旧美西组') dedupes cleanly
    p = commitOnBoard(p, 'sb-reg', (eff) =>
      updatePolicy(eff, 'pol-ai', { name: '旧美西组' }),
    );
    const applied = applySandboxToMain(p, 'sb-reg');
    expect(applied.project.policies.find((x) => x.id === 'pol-old-us')?.name).toBe('旧美西组');
    expect(applied.project.policies.find((x) => x.id === 'pol-ai')?.name).toBe('旧美西组 2');
    expect(validateProject(applied.project).filter((i) => i.severity === 'error')).toHaveLength(0);
  });
});

it('preserves an intentional shadow across same-name remapping but warns when the covered rules change', () => {
  const build = (p: ReturnType<typeof createEmptyProject>, prefix: string) => {
    const upper = addRoute(p, {
      id: prefix + 'A', name: '上方分流', enabled: true, target: { kind: 'builtin', name: 'DIRECT' },
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'example.org' }],
    });
    return addRoute(upper, {
      id: prefix + 'B', name: '下方分流', enabled: true, target: { kind: 'builtin', name: 'PROXY' },
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'a.example.org' }],
    });
  };
  let project = createSandboxBoard(build(createEmptyProject('重名覆盖'), 'main'), { id: 'd', name: '草稿' });
  project = commitOnBoard(project, 'd', p => build(p, 'draft'));
  project = commitOnBoard(project, 'd', p => {
    const pair = analyzeRoutes(p, 'shadowrocket', {}).overlaps[0];
    expect(pair.earlierRouteId).toBe('draftA');
    return { ...p, routes: p.routes.map(route => route.id === 'draftB' ? {
      ...route, acceptedShadows: [{ byRouteId: pair.earlierRouteId, fingerprint: pair.fingerprint }],
    } : route) };
  });
  expect(analyzeRoutes(projectForBoard(project, 'd'), 'shadowrocket', {}).overlaps[0].accepted).toBe(true);
  const applied = applySandboxToMain(project, 'd', { keepBoard: true }).project;
  expect(applied.routes[1].acceptedShadows?.[0].byRouteId).toBe('mainA');
  expect(analyzeRoutes(applied, 'shadowrocket', {}).overlaps[0].accepted).toBe(true);
  expect(analyzeRoutes(applySandboxToMain(applied, 'd').project, 'shadowrocket', {}).overlaps[0].accepted).toBe(true);
  applied.routes[1].matches.push({ kind: 'rule', type: 'DOMAIN', value: 'b.example.org' });
  expect(analyzeRoutes(applied, 'shadowrocket', {}).overlaps[0].accepted).toBe(false);
});
