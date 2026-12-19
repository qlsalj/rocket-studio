import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChecklistItem } from '@shared/model/types';
import { ShadowrocketGuide, ShadowrocketGuideDetails, manualStepsText } from '../ShadowrocketGuide';

describe('export setup instructions', () => {
  it('numbers the exact checklist, preserves front names and strips embedded links from the copy', () => {
    const checklist: ChecklistItem[] = [
      { kind: 'add-subscription', subscriptionName: '落地' },
      { kind: 'proxy-via', landingNodeName: '香港中转', viaName: '香港前置' },
      { kind: 'proxy-via', landingNodeName: '美西', viaName: '美国前置' },
      { kind: 'proxy-via', landingNodeName: '直连 https://secret.invalid/token', viaName: 'DIRECT' },
    ];
    const data = { checklist, automaticSubscriptions: ['自动订阅'] };
    const copy = manualStepsText(data);
    expect(copy).toContain('1. 在首页添加同名订阅「落地」（已有可跳过）');
    expect(copy).toContain('2. 香港中转：代理通过 → 香港前置');
    expect(copy).toContain('3. 美西：代理通过 → 美国前置');
    expect(copy).toContain('4. 直连 （链接已隐藏）：清除「代理通过」');
    expect(copy).not.toMatch(/secret|自动订阅/);
    const markup = renderToStaticMarkup(<ShadowrocketGuide data={data} />);
    expect(markup.match(/<li /g)).toHaveLength(checklist.length);
    expect(markup).not.toMatch(/secret|自动订阅/);
  });

  it('hides an empty guide and leaves out the chain note when only adding a subscription', () => {
    const data = { checklist: [], automaticSubscriptions: ['已配置'] };
    expect(renderToStaticMarkup(<ShadowrocketGuide data={data} />)).toBe('');
    expect(manualStepsText(data)).toBe('');
    expect(manualStepsText({ ...data, checklist: [{ kind: 'add-subscription', subscriptionName: 'A' }] }))
      .not.toContain('链式代理');
  });
});

it('offers a copy button only for available remote addresses', () => {
  const checklist: ChecklistItem[] = ['机场', '落地'].map(subscriptionName => ({ kind: 'add-subscription', subscriptionName }));
  const body = renderToStaticMarkup(<ShadowrocketGuideDetails data={{ checklist }} checked={{}}
    onToggle={() => {}} onCopyLink={() => {}} canCopyLink={name => name === '机场'} />);
  expect(body.match(/复制链接/g)).toHaveLength(1);
  expect(body).toContain('名称须与项目一致');
  expect(body).not.toContain('自动获取');
});
