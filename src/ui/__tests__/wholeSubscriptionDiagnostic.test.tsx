import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { diagnosticIssues } from '@shared/analysis/diagnostics';
import { createEmptyProject } from '@shared/model/defaults';
import { addPolicy, addSubscription } from '@shared/model/ops';
import { convertWholeSubscription } from '@shared/model/wholeSubscription';
import { refreshedCache } from '@shared/subscription/cache';
import { RightPanel } from '../RightPanel';

const noop = () => {};
const asyncNoop = async () => {};
const names = Array.from({ length: 62 }, (_, i) => '节点 ' + (i + 1));

function sample() {
  const sub = addSubscription(createEmptyProject(), {
    id: 'internal-sub', name: 'sub.airport.example', kind: 'airport', urlSecretRef: 'ref',
    cache: refreshedCache(['剩余流量：42 GB', ...names, '到期时间：2027-09-30'].map(name => ({ name, type: 'ss' }))),
  });
  return addPolicy(sub, {
    id: 'internal-policy', name: '海外', type: 'select',
    members: [{ kind: 'builtin', name: 'DIRECT' }, ...names.map(nodeName => ({
      kind: 'node' as const, node: { kind: 'sub' as const, subscriptionId: 'internal-sub', nodeName },
    }))],
  });
}

it('offers an actionable whole-subscription suggestion without raising a warning or exposing ids', () => {
  const project = sample();
  const issue = diagnosticIssues(project, 'shadowrocket').find(i => i.code === 'WHOLE_SUBSCRIPTION')!;
  expect(issue.severity).toBe('info');
  const html = renderToStaticMarkup(<RightPanel project={project} secrets={{}} previewTarget="shadowrocket"
    activeTab="issues" onTabChange={noop} selected={null} onSelect={noop} conflictRouteId={null}
    browserTarget={null} onOpenRuleSetBrowser={noop} modelIssues={[issue]} analysis={null} ruleSetCache={{}}
    onRefreshRuleSet={asyncNoop} onSetSecret={asyncNoop} onChangeProject={noop}
    onRequestDeleteChain={noop} onTesterQueryChange={noop} />);
  expect(html).toContain('「海外」包含订阅 sub.airport.example 的全部 62 个节点，可改为引用整个订阅');
  expect(html).toContain('一键转换');
  expect(html).not.toMatch(/WHOLE_SUBSCRIPTION|internal-|<details/);
  const fix = issue.fix!;
  if (fix.action !== 'REFERENCE_SUBSCRIPTION') throw new Error('Missing conversion action');
  const next = convertWholeSubscription(project, fix.targetId, fix.subscriptionId);
  expect(next.policies[0].members).toEqual([
    { kind: 'builtin', name: 'DIRECT' },
    { kind: 'filter', filter: { subscriptionIds: ['internal-sub'], keywordGroups: [], excludeKeywords: [] } },
  ]);
  expect(diagnosticIssues(next, 'shadowrocket').some(i => i.code === 'WHOLE_SUBSCRIPTION')).toBe(false);
});

it('never offers to expand a subset, and a stale conversion cannot restore removed members', () => {
  const p = sample();
  p.policies[0].members.pop();
  expect(diagnosticIssues(p, 'shadowrocket').some(i => i.code === 'WHOLE_SUBSCRIPTION')).toBe(false);
  expect(convertWholeSubscription(p, 'internal-policy', 'internal-sub')).toBe(p);
});
