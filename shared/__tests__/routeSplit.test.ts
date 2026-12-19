import { describe, expect, it } from 'vitest';
import { analyzeRoutes } from '../analysis/index';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { GITHUB_RULESET_CATALOG } from '../github-catalog';
import { createEmptyProject } from '../model/defaults';
import { addChain, addPolicy, addRoute, addSubscription, upsertRuleSetEntry } from '../model/ops';
import { splitRouteSubset } from '../model/routeSplit';
import { validateProject } from '../model/validate';
import type { Project, RuleSetEntry } from '../model/types';

function makeRouteProject(): Project {
  let p = createEmptyProject('分流拆分测试');
  p = addSubscription(p, {
    id: 'sub-airport',
    name: '机场A',
    kind: 'airport',
    urlSecretRef: 'sec-a',
    cache: {
      fetchedAt: '2026-12-18T00:00:00Z',
      nodes: [
        { name: '🇭🇰 HK 01', type: 'trojan', region: 'HK' },
        { name: '🇺🇸 US 01', type: 'trojan', region: 'US' },
      ],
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
        { name: '🇹🇼 HiNet 家宽', type: 'vless', region: 'TW' },
        { name: '🇯🇵 Tokyo 落地', type: 'vless', region: 'JP' },
      ],
    },
  });

  const aiRs: RuleSetEntry = {
    id: 'rs-ai-broad',
    name: 'AI 综合',
    category: 'AI',
    shadowrocketUrl: 'https://example.com/AI.list',
    mihomo: { url: 'https://example.com/AI.yaml', behavior: 'classical', format: 'yaml' },
  };
  p = upsertRuleSetEntry(p, aiRs);

  p = addPolicy(p, {
    id: 'pol-ai',
    name: 'AI',
    type: 'select',
    members: [
      {
        kind: 'filter',
        filter: { subscriptionIds: ['sub-airport'], keywordGroups: [['US']], excludeKeywords: [] },
      },
    ],
  });
  p = addPolicy(p, {
    id: 'pol-front',
    name: '香港前置',
    type: 'fallback',
    role: 'front',
    members: [
      {
        kind: 'filter',
        filter: { subscriptionIds: ['sub-airport'], keywordGroups: [['HK']], excludeKeywords: [] },
      },
    ],
  });
  p = addChain(p, {
    id: 'chain-jp',
    name: '东京落地出口',
    landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: '🇯🇵 Tokyo 落地' },
    via: { kind: 'policy', policyId: 'pol-front' },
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
    matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai-broad' }],
    target: { kind: 'policy', policyId: 'pol-ai' },
    enabled: true,
  });
  p = addRoute(p, {
    id: 'route-google',
    name: 'Google',
    matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'google.com' }],
    target: { kind: 'builtin', name: 'PROXY' },
    enabled: true,
  });
  return p;
}

describe('splitRouteSubset', () => {
  it('inserts split subset immediately above parentRouteId with exceptionOf and zero shadowing in Shadowrocket & Mihomo', () => {
    const p = makeRouteProject();
    const geminiCat = GITHUB_RULESET_CATALOG.find((c) => c.id === 'bm7-gemini')!;
    const geminiRs: RuleSetEntry = {
      id: geminiCat.id,
      name: 'Gemini',
      category: geminiCat.category,
      shadowrocketUrl: geminiCat.url,
      mihomo: geminiCat.mihomo,
    };

    const res = splitRouteSubset(p, {
      parentRouteId: 'route-ai',
      subsetName: 'Gemini',
      subsetMatches: [{ kind: 'ruleset', ruleSetId: geminiRs.id }],
      ruleSetEntry: geminiRs,
      subsetTarget: { kind: 'chain', chainId: 'chain-jp' },
    });

    expect(res.subsetRouteId).toBeTruthy();
    expect(res.addedRuleSetId).toBe('bm7-gemini');
    expect(res.createdPolicyId).toBeUndefined();
    expect(res.exitCardKey).toBe('chain:chain-jp');

    // Must sit IMMEDIATELY ABOVE route-ai: [Apple, Gemini, AI, Google]
    expect(res.project.routes.map((r) => r.name)).toEqual(['Apple', 'Gemini', 'AI', 'Google']);
    const splitRoute = res.project.routes.find((r) => r.id === res.subsetRouteId)!;
    expect(splitRoute.exceptionOf).toBe('route-ai');
    expect(splitRoute.enabled).toBe(true);
    expect(splitRoute.target).toEqual({ kind: 'chain', chainId: 'chain-jp' });

    // Verify zero shadowing via analyzeRoutes (both Shadowrocket & Mihomo) when parent ruleset also contains gemini.google.com
    const cache = {
      'rs-ai-broad': 'DOMAIN-SUFFIX,openai.com\nDOMAIN-SUFFIX,gemini.google.com\nDOMAIN-SUFFIX,claude.ai',
      'bm7-gemini': 'DOMAIN-SUFFIX,gemini.google.com\nDOMAIN-SUFFIX,aistudio.google.com',
    };
    for (const target of ['shadowrocket', 'mihomo'] as const) {
      const analysis = analyzeRoutes(res.project, target, cache);
      const shadowIssues = analysis.issues.filter(
        (i) => i.code === 'RULE_SHADOWED' || i.code === 'RULE_SHADOWED_FULL',
      );
      expect(shadowIssues).toHaveLength(0);
    }

    // Verify both compilers emit Gemini rule BEFORE AI rule
    const srConf = compileShadowrocket(res.project, {}).conf;
    const geminiSrPos = srConf.indexOf('Gemini.list');
    const aiSrPos = srConf.indexOf('https://example.com/AI.list');
    expect(geminiSrPos).toBeGreaterThan(-1);
    expect(aiSrPos).toBeGreaterThan(geminiSrPos);

    const mhYaml = compileMihomo(res.project, {}).yaml;
    const geminiMhPos = mhYaml.indexOf('RULE-SET,Gemini,东京落地出口');
    const aiMhPos = mhYaml.indexOf('RULE-SET,AI 综合,AI');
    expect(geminiMhPos).toBeGreaterThan(-1);
    expect(aiMhPos).toBeGreaterThan(geminiMhPos);

    expect(validateProject(res.project).filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('supports dedicated-policy exitMode creating an independent select Policy group for the split subset', () => {
    const p = makeRouteProject();
    const res = splitRouteSubset(p, {
      parentRouteId: 'route-ai',
      subsetName: 'Gemini',
      subsetMatches: [
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'gemini.google.com' },
        { kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'aistudio.google.com' },
      ],
      subsetTarget: { kind: 'chain', chainId: 'chain-jp' },
      exitMode: 'dedicated-policy',
      parentTarget: { kind: 'builtin', name: 'PROXY' },
    });

    expect(res.createdPolicyId).toBeTruthy();
    expect(res.exitCardKey).toBe(`policy:${res.createdPolicyId}`);
    const pol = res.project.policies.find((x) => x.id === res.createdPolicyId)!;
    expect(pol.name).toBe('Gemini');
    expect(pol.type).toBe('select');
    expect(pol.role).toBe('exit');
    expect(pol.members).toEqual([{ kind: 'chain', chainId: 'chain-jp' }]);

    const splitRoute = res.project.routes.find((r) => r.id === res.subsetRouteId)!;
    expect(splitRoute.target).toEqual({ kind: 'policy', policyId: res.createdPolicyId });
    expect(splitRoute.exceptionOf).toBe('route-ai');

    // Parent target updated cleanly too
    expect(res.project.routes.find((r) => r.id === 'route-ai')?.target).toEqual({
      kind: 'builtin',
      name: 'PROXY',
    });
  });

  it('reuses existing RuleSetEntry when URL matches (including GitHub blob URL normalization) and dedupes repeated names', () => {
    const p = makeRouteProject();
    const existingEntry: RuleSetEntry = {
      id: 'existing-gemini-id',
      name: 'Existing Gemini',
      shadowrocketUrl:
        'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Gemini/Gemini.list',
    };
    const withExisting = upsertRuleSetEntry(p, existingEntry);

    const incoming: RuleSetEntry = {
      id: 'new-temp-id',
      name: 'Gemini',
      // GitHub blob URL normalizes to the same raw URL!
      shadowrocketUrl:
        'https://github.com/blackmatrix7/ios_rule_script/blob/master/rule/Shadowrocket/Gemini/Gemini.list',
      mihomo: {
        url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Gemini/Gemini.yaml',
        behavior: 'classical',
        format: 'yaml',
      },
    };

    const first = splitRouteSubset(withExisting, {
      parentRouteId: 'route-ai',
      subsetName: 'Gemini',
      subsetMatches: [{ kind: 'ruleset', ruleSetId: 'new-temp-id' }],
      ruleSetEntry: incoming,
      subsetTarget: { kind: 'chain', chainId: 'chain-jp' },
    });

    // Reused existing ID (no duplicate ruleset added) and enriched mihomo spec
    expect(first.addedRuleSetId).toBeUndefined();
    expect(first.project.settings.ruleSets.filter((r) => r.id === 'new-temp-id')).toHaveLength(0);
    const enriched = first.project.settings.ruleSets.find((r) => r.id === 'existing-gemini-id');
    expect(enriched?.mihomo?.url).toContain('Gemini.yaml');
    const r1 = first.project.routes.find((r) => r.id === first.subsetRouteId)!;
    expect(r1.matches).toEqual([{ kind: 'ruleset', ruleSetId: 'existing-gemini-id' }]);

    // Second split with same name dedupes cleanly ("Gemini 2")
    const second = splitRouteSubset(first.project, {
      parentRouteId: 'route-ai',
      subsetName: 'Gemini',
      subsetMatches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'makersuite.google.com' }],
      subsetTarget: { kind: 'builtin', name: 'DIRECT' },
    });
    expect(second.project.routes.find((r) => r.id === second.subsetRouteId)?.name).toBe('Gemini 2');
  });

  it('inserts at index 0 without exceptionOf when parentRouteId is omitted', () => {
    const p = makeRouteProject();
    const res = splitRouteSubset(p, {
      subsetName: 'Gemini 独立',
      subsetMatches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'gemini.google.com' }],
      subsetTarget: { kind: 'chain', chainId: 'chain-jp' },
    });
    expect(res.project.routes[0].id).toBe(res.subsetRouteId);
    expect(res.project.routes[0].exceptionOf).toBeUndefined();
  });
});
