import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addPolicy } from '@shared/model/ops';
import { displayLineName, displayNotice } from '../displayLabels';

describe('display terminology', () => {
  it('translates built-ins without changing user-defined labels', () => {
    const project = addPolicy(createEmptyProject('Test'), {
      id: 'custom', name: 'DIRECT 出口', type: 'select', members: [{ kind: 'builtin', name: 'REJECT' }],
    });
    expect(displayLineName(project, { kind: 'policy', policyId: 'custom' })).toBe('DIRECT 出口');
    expect(displayLineName(project, { kind: 'builtin', name: 'DIRECT' })).toBe('直连（DIRECT）');
    expect(displayLineName(project, { kind: 'builtin', name: 'REJECT' })).toBe('拦截（REJECT）');
  });

  it('translates application copy while retaining quoted names and rule paths', () => {
    expect(displayNotice('策略组「我的小火箭」与链路「原出口」不支持小火箭（Shadowrocket）'))
      .toBe('线路「我的小火箭」与线路「原出口」不支持 Shadowrocket');
    expect(displayNotice('小火箭 https://example.invalid/链路.list')).toBe('Shadowrocket https://example.invalid/链路.list');
  });
});
