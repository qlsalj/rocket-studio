import { describe, expect, it } from 'vitest';
import { createEmptyProject, DEFAULT_HEALTH_CHECK } from '../model/defaults';
import { findIdenticalGroups, MergeGroupsError, mergeGroups } from '../model/groupMerge';
import type { Policy, PolicyMember, Project } from '../model/types';

const nodes: PolicyMember[] = ['A', 'B'].map((n) => ({
  kind: 'node',
  node: { kind: 'sub', subscriptionId: 's', nodeName: n },
}));
const group = (id: string, members = nodes, extra: Partial<Policy> = {}): Policy => ({
  id,
  name: id,
  type: 'select',
  members,
  healthCheck: DEFAULT_HEALTH_CHECK,
  ...extra,
});

function project(): Project {
  const p = createEmptyProject('Merge');
  return {
    ...p,
    policies: [
      group('Apple'),
      group('Google', [...nodes].reverse()), // same members, other order
      group('Netflix'),
      group('Outer', [{ kind: 'policy', policyId: 'Google' }, { kind: 'policy', policyId: 'Apple' }]),
      group('Front', nodes, { role: 'front' }),
      group('Auto', nodes, { type: 'url-test' }),
    ],
    chains: [{ id: 'c', name: 'Chain', landing: { kind: 'manual', manualNodeId: 'm' }, via: { kind: 'policy', policyId: 'Netflix' } }],
    routes: [
      { id: 'r1', name: 'apple', matches: [], target: { kind: 'policy', policyId: 'Apple' }, enabled: true },
      { id: 'r2', name: 'google', matches: [], target: { kind: 'policy', policyId: 'Google' }, enabled: true },
    ],
    final: { kind: 'policy', policyId: 'Netflix' },
  };
}

describe('findIdenticalGroups', () => {
  it('finds select groups with the same members, leaving 前置 and auto groups out', () => {
    expect(findIdenticalGroups(project())).toEqual([{ policyIds: ['Apple', 'Google', 'Netflix'], names: ['Apple', 'Google', 'Netflix'] }]);
  });
});

describe('mergeGroups', () => {
  it('keeps the first, renames it, and points everything that used the others at it', () => {
    const next = mergeGroups(project(), ['Apple', 'Google', 'Netflix'], '节点选择');
    expect(next.policies.map((p) => p.name)).toEqual(['节点选择', 'Outer', 'Front', 'Auto']);
    expect(next.routes.map((r) => r.target)).toEqual([
      { kind: 'policy', policyId: 'Apple' },
      { kind: 'policy', policyId: 'Apple' },
    ]);
    expect(next.final).toEqual({ kind: 'policy', policyId: 'Apple' });
    expect(next.chains[0].via).toEqual({ kind: 'policy', policyId: 'Apple' });
    // Outer listed two of them: now one member
    expect(next.policies.find((p) => p.id === 'Outer')?.members).toEqual([{ kind: 'policy', policyId: 'Apple' }]);
  });

  it('refuses a bad or taken name and fewer than two groups', () => {
    expect(() => mergeGroups(project(), ['Apple', 'Google'], 'Outer')).toThrow(MergeGroupsError);
    expect(() => mergeGroups(project(), ['Apple', 'Google'], 'a,b')).toThrow(MergeGroupsError);
    expect(() => mergeGroups(project(), ['Apple', 'Google'], '  ')).toThrow(MergeGroupsError);
    expect(() => mergeGroups(project(), ['Apple'], 'X')).toThrow(MergeGroupsError);
    // keeping one of the merged names is fine
    expect(mergeGroups(project(), ['Apple', 'Google'], 'Google').policies[0].name).toBe('Google');
  });
});

describe('import: offer to merge identical groups', () => {
  it('adds one finding for three or more identical select groups, and changes nothing', async () => {
    const { importConfig } = await import('../import');
    const conf = [
      '[General]',
      '[Proxy]',
      'JP = ss, jp.example.com, 443, encrypt-method=aes-128-gcm, password=x',
      'US = ss, us.example.com, 443, encrypt-method=aes-128-gcm, password=x',
      '[Proxy Group]',
      'Apple = select, JP, US',
      'Google = select, JP, US',
      'Netflix = select, US, JP',
      'Pair = select, DIRECT, JP',
      '[Rule]',
      'DOMAIN-SUFFIX,apple.com,Apple',
      'DOMAIN-SUFFIX,google.com,Google',
      'DOMAIN-SUFFIX,netflix.com,Netflix',
      'FINAL,Pair',
    ].join('\n');
    const res = importConfig(conf, 'shadowrocket');
    const f = res.findings.filter((x) => x.kind === 'identical-groups');
    expect(f).toHaveLength(1);
    expect(f[0].details?.names).toEqual(['Apple', 'Google', 'Netflix']);
    expect(res.project.policies.map((p) => p.name)).toEqual(expect.arrayContaining(['Apple', 'Google', 'Netflix', 'Pair']));
  });
});

describe('groups named in raw rules', () => {
  const withRaw = (): Project => {
    const p = project();
    return {
      ...p,
      routes: [
        ...p.routes,
        { id: 'r3', name: 'raw', matches: [{ kind: 'raw', target: 'shadowrocket', line: 'DOMAIN-SUFFIX,example.com,Google' }], target: { kind: 'policy', policyId: 'Google' }, enabled: true },
      ],
    } as Project;
  };
  it('are not suggested', () => {
    expect(findIdenticalGroups(withRaw()).flatMap((g) => g.names)).not.toContain('Google');
  });
  it('are refused when merged anyway', () => {
    expect(() => mergeGroups(withRaw(), ['Apple', 'Google', 'Netflix'], 'X')).toThrow(MergeGroupsError);
  });
});

describe('merge name vs node names', () => {
  it('refuses a name that is a node name', () => {
    const p = project();
    const withNode = {
      ...p,
      manualNodes: [...(p.manualNodes ?? []), { ...(p.manualNodes?.[0] ?? {}), id: 'm', name: 'HK 01' }],
    } as unknown as Project;
    expect(() => mergeGroups(withNode, ['Apple', 'Google', 'Netflix'], 'HK 01')).toThrow(MergeGroupsError);
  });
});
