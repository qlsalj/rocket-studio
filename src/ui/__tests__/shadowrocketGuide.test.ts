import { describe, expect, it } from 'vitest';
import { compileShadowrocket } from '@shared/compile/shadowrocket';
import { createEmptyProject } from '@shared/model/defaults';
import { addChain, addPolicy, addSubscription } from '@shared/model/ops';
import { buildFrontFilterForRegions } from '@shared/model/landingSetup';
import { guideText } from '../ShadowrocketGuide';

describe('小火箭导入指南', () => {
  it('只列实际用到的同名首页订阅和链路映射，复制时不带链接', () => {
    let p = addSubscription(createEmptyProject('Test'), {
      id: 'airport', name: 'A 机场', kind: 'airport', urlSecretRef: 'air',
    });
    p = addSubscription(p, { id: 'vps', name: 'B 落地', kind: 'landing', urlSecretRef: 'vps' });
    p = addSubscription(p, { id: 'unused', name: '未用机场', kind: 'airport', urlSecretRef: 'unused' });
    p = addPolicy(p, { id: 'f', name: '香港前置', type: 'fallback',
      members: [{ kind: 'filter', filter: buildFrontFilterForRegions(['airport'], ['HK']) }],
    });
    p = addChain(p, { name: '台北出口', via: { kind: 'policy', policyId: 'f' },
      landing: { kind: 'sub', subscriptionId: 'vps', nodeName: '台北中转' },
    });
    const result = compileShadowrocket(p, {
      air: 'https://example.org/secret-one', vps: 'https://example.org/secret-two', unused: 'https://example.org/unused',
    });
    const text = guideText(result);
    expect(result.automaticSubscriptions).toEqual([]);
    expect(text).toContain('A 机场');
    expect(text).toContain('首页添加以下订阅');
    expect(text).toContain('名称须与项目一致');
    expect(text).not.toContain('自动获取');
    expect(text).toContain('限时订阅');
    expect(text).toContain('B 落地');
    expect(text).toContain('台北中转 → 香港前置');
    expect(text).not.toMatch(/https:|secret|未用机场/);
    expect(guideText(compileShadowrocket(p, {}))).not.toContain('自动获取');
  });

  it('无需手动设置时只显示导入步骤', () => {
    const text = guideText({ checklist: [] });
    expect(text).toContain('导入并启用配置');
    expect(text).not.toMatch(/首页添加订阅|代理通过/);
  });
});
