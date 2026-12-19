import { describeRuleSets, ruleSetNames } from '../model/routeNames';
import type { CompileTarget, ModelIssue, Project } from '../model/types';
import { wholeSubscriptionMatches } from '../model/wholeSubscription';
import { validateProject } from '../model/validate';

/** UI and MCP count each issue once. Accepted overlaps remain available as details. */
export function distinctIssues<T extends Pick<ModelIssue, 'code' | 'ref' | 'message'>>(issues: T[]): T[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const key = JSON.stringify([i.code, i.ref.kind, i.ref.id, i.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function diagnosticIssues(project: Project, target: CompileTarget, secrets?: Record<string, string>) {
  const issues = validateProject(project, secrets).filter((i) => !i.target || i.target === target);
  for (const policy of project.policies) {
    for (const { subscriptionId, nodeCount } of wholeSubscriptionMatches(project, policy)) {
      const subscription = project.subscriptions.find(s => s.id === subscriptionId)!;
      issues.push({
        code: 'WHOLE_SUBSCRIPTION', severity: 'info',
        message: `「${policy.name}」包含订阅 ${subscription.name} 的全部 ${nodeCount} 个节点，可改为引用整个订阅`,
        ref: { kind: 'policy', id: policy.id },
        fix: { action: 'REFERENCE_SUBSCRIPTION', targetId: policy.id, subscriptionId, label: '一键转换' },
      });
    }
  }
  const names = ruleSetNames(project.settings.ruleSets);
  for (const route of project.routes) {
    const group = describeRuleSets(route.matches, names, route.name);
    if (!group?.mismatch) continue;
    issues.push({
      code: 'ROUTE_NAME_MISMATCH', severity: 'warning',
      message: `「${route.name}」名称可能与内容不符`,
      ref: { kind: 'route', id: route.id },
      members: group.members, suggestedName: group.suggestedName,
    });
  }
  for (const sub of project.subscriptions) {
    if (!sub.cache?.error) continue;
    issues.push({
      code: 'SUB_FETCH_ERROR', severity: 'warning',
      message: `订阅「${sub.name}」上次刷新失败，请检查订阅状态。`,
      ref: { kind: 'subscription', id: sub.id },
    });
  }
  return distinctIssues(issues);
}
