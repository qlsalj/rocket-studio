import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addChain, addPolicy, addSubscription } from '@shared/model/ops';
import type { ExitRef, NodeRef } from '@shared/model/types';
import { trafficPath } from '../trafficPath';

describe('test result terminal role', () => {
  it('distinguishes a policy or airport exit from a VPS, including chained nodes', () => {
    let project = createEmptyProject();
    const front: ExitRef = { kind: 'policy', policyId: 'hk' };
    project = addPolicy(project, { id: 'hk', name: '香港', type: 'url-test', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    expect(trafficPath(project, front)).toMatchObject([{ label: '香港', role: '出口' }]);
    for (const [kind, role] of [['airport', '出口'], ['landing', '落地']] as const) {
      project = addSubscription(project, { id: kind, kind, name: kind, urlSecretRef: kind });
      const node: NodeRef = { kind: 'sub', subscriptionId: kind, nodeName: kind + ' 01' };
      project = addChain(project, { id: kind, name: '经香港到 ' + kind, via: front, landing: node });
      expect(trafficPath(project, { kind: 'node', node })).toMatchObject([{ role }]);
      expect(trafficPath(project, { kind: 'chain', chainId: kind })).toMatchObject([{ role: '入口' }, { role }]);
    }
  });
});
