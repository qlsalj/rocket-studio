import { describe, expect, it } from 'vitest';
import { matchNodesByFilter } from '../compile/filters';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importConfig } from '../import';
import { encodeMetaHeader, stripMetaHeader } from '../meta';
import { createEmptyProject } from '../model/defaults';
import { addSubscription } from '../model/ops';
import type { Project } from '../model/types';

function parse(lines: string) {
  return importConfig('[Proxy Group]\n' + lines + '\n[Rule]\nFINAL,DIRECT\n');
}

function filterOf(project: Project, index: number) {
  const members = project.policies[index].members;
  expect(members).toHaveLength(1);
  const member = members[0];
  if (member.kind !== 'filter') throw new Error('expected a scoped filter');
  return member.filter;
}

describe('Shadowrocket home-screen subscription import without metadata', () => {
  it('keeps one or multiple sources in each group’s order and never invents a node or URL', () => {
    const { project, findings, secrets, restoredFromMeta } = parse(`香港 = url-test,Snail 蜗牛,FlashNet 闪电,use=true,policy-regex-filter=^HK-[0-9]+$
全部 = select,FlashNet 闪电,USE=TRUE
备用 = fallback,FlashNet 闪电,Snail 蜗牛,FlashNet 闪电,use=1`);
    expect(restoredFromMeta).toBe(false);
    expect(project.subscriptions.map(s => s.name)).toEqual(['Snail 蜗牛', 'FlashNet 闪电']);
    expect(project.subscriptions.every(s => s.kind === 'airport' && s.shadowrocketMode === 'app' && !s.cache)).toBe(true);
    const [snail, flash] = project.subscriptions;
    const hk = filterOf(project, 0);
    expect(hk.subscriptionIds).toEqual([snail.id, flash.id]);
    const nodes = ['HK-01', 'hk-02', 'JP-01', 'HK-01x'].map(name => ({ name, type: 'ss' }));
    expect(matchNodesByFilter(nodes, hk).map(n => n.name)).toEqual(['HK-01']);
    expect(filterOf(project, 1)).toEqual({ subscriptionIds: [flash.id], keywordGroups: [], excludeKeywords: [] });
    expect(filterOf(project, 2).subscriptionIds).toEqual([flash.id, snail.id]);
    expect(secrets).toEqual({});
    expect(findings).toEqual([]);
  });

  it('accepts use=true directly after a regex and preserves its scope over two metadata-free exports', () => {
    let result = parse('香港 = url-test,闪电,蜗牛,policy-regex-filter=^HK-[0-9]+$,use=true');
    for (let i = 0; i < 2; i++) {
      const output = compileShadowrocket(result.project, result.secrets);
      expect(output.warnings.filter(w => w.severity === 'error')).toEqual([]);
      const body = stripMetaHeader(output.conf);
      expect(body).toContain('use=true');
      expect(body).not.toContain('policy-path=');
      result = importConfig(body);
      expect(result.restoredFromMeta).toBe(false);
      const { project } = result;
      const scoped = filterOf(project, 0);
      expect(scoped.subscriptionIds.map(id => project.subscriptions.find(s => s.id === id)?.name))
        .toEqual(['闪电', '蜗牛']);
      const nodes = ['HK-01', 'JP-01', 'hk-02'].map(name => ({ name, type: 'ss' }));
      expect(matchNodesByFilter(nodes, scoped).map(n => n.name)).toEqual(['HK-01']);
    }
  });

  it('keeps a scoped subgroup separate from direct nodes, legacy links and global regexes', () => {
    const { project, secrets } = parse(`传统 = select,policy-path=https://provider.invalid/sub,policy-regex-filter=^JP
筛选 = select,provider.invalid,use=true,policy-regex-filter=^HK
混合 = select,DIRECT,筛选,HK VPS,use=false
全局 = select,policy-regex-filter=^HK`);
    const [legacy, home, global] = project.subscriptions;
    expect(legacy.name).not.toBe(home.name);
    expect(legacy.shadowrocketMode).toBe('policy-path');
    expect(secrets).toEqual({ [legacy.urlSecretRef]: 'https://provider.invalid/sub' });
    expect(home.name).toBe('provider.invalid');
    expect(filterOf(project, 0).subscriptionIds).toEqual([legacy.id]);
    expect(filterOf(project, 1).subscriptionIds).toEqual([home.id]);
    expect(global.cache?.nodes.map(n => n.name)).toEqual(['HK VPS']);
    expect(filterOf(project, 3).subscriptionIds).toEqual([global.id]);
    expect(project.policies[2].members).toEqual([
      { kind: 'builtin', name: 'DIRECT' },
      { kind: 'policy', policyId: project.policies[1].id },
      { kind: 'node', node: { kind: 'sub', subscriptionId: global.id, nodeName: 'HK VPS' } },
    ]);
  });

  it('does not broaden an invalid subscription selection into a global filter', () => {
    for (const line of ['香港 = select,use=true,policy-regex-filter=^HK',
      '香港 = select,https://invalid.example/sub,use=true,policy-regex-filter=^HK']) {
      const result = parse(line);
      expect(result.project.policies[0].members).toEqual([]);
      expect(result.project.subscriptions).toEqual([]);
      expect(result.findings[0].kind).toBe('unsupported-provider');
      expect(JSON.stringify(result)).not.toContain('invalid.example');
    }
  });

  it('does not replace a newly named home subscription with an unrelated landing from older metadata', () => {
    const old = addSubscription(createEmptyProject(), { name: '住宅出口', kind: 'landing', urlSecretRef: 'landing' });
    const meta = encodeMetaHeader(old, '[Rule]\nFINAL,DIRECT\n');
    const result = importConfig(meta.line + '\n[Proxy Group]\n香港 = select,机场 A,use=true\n[Rule]\nFINAL,香港\n');
    expect(result.restoredFromMeta).toBe(false);
    expect(result.project.subscriptions[0]).toMatchObject({ name: '机场 A', kind: 'airport' });
  });
});
