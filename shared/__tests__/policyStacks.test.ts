import { describe, expect, it } from 'vitest';
import { findPolicyStacks } from '../analysis/policyStacks';
import { DEFAULT_HEALTH_CHECK } from '../model/defaults';
import type { Policy, PolicyMember } from '../model/types';

const node = (name: string): PolicyMember => ({
  kind: 'node',
  node: { kind: 'sub', subscriptionId: 's', nodeName: name },
});
const pol = (id: string, type: Policy['type'], members: PolicyMember[]): Policy => ({
  id,
  name: id,
  type,
  members,
  healthCheck: { ...DEFAULT_HEALTH_CHECK },
});

describe('findPolicyStacks', () => {
  it('stacks groups with the same type and members, ignoring order', () => {
    const proxy: PolicyMember = { kind: 'builtin', name: 'PROXY' };
    const direct: PolicyMember = { kind: 'builtin', name: 'DIRECT' };
    const stacks = findPolicyStacks([
      pol('AI', 'select', [proxy, node('a'), node('b')]),
      pol('Google', 'select', [proxy, node('a'), node('b')]),
      pol('Apple', 'select', [direct, proxy, node('a'), node('b')]),
      pol('Steam', 'select', [proxy, node('a'), node('b'), direct]),
      pol('Auto', 'url-test', [node('a'), node('b')]),
      pol('Fallback', 'fallback', [node('a'), node('b')]),
      pol('Empty1', 'select', []),
      pol('Empty2', 'select', []),
    ]);
    expect(stacks).toEqual([
      { id: 'AI', policyIds: ['AI', 'Google'] },
      { id: 'Apple', policyIds: ['Apple', 'Steam'] },
    ]);
  });
});
