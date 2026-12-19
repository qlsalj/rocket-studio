import type { Project } from '@shared/model/types';
import { displayStep, type ChangeControl } from '@shared/mcp/changes';
import { ToolInputError } from '@shared/mcp/resolve';
import { announceAgentEdit, type AgentEdit } from './agentActivity';
import { planGroupUndo } from './agentUndo';

export interface AgentGroup {
  id: number;
  projectId: string;
  title: string;
  intent?: string;
  steps: (AgentEdit & { summary: string; details?: string[] })[];
  explicit: boolean;
  open: boolean;
  undone?: boolean;
  // After an undo, redo must restore the actual overwritten version (including confirmed changes).
  inverse?: AgentEdit;
}
export interface ChangeState {
  groups: AgentGroup[];
  active?: AgentGroup;
  locate: number;
}
type ActionResult = { warnings?: string[]; expected?: Project; error?: string };

export class AgentChanges implements ChangeControl {
  private state: ChangeState = { groups: [], locate: 0 };
  private listeners = new Set<() => void>();
  private serial = 0;
  private lastEdit = 0;
  constructor(
    private read: () => Project | null,
    private apply: (base: Project, next: Project) => Project | null,
  ) {}

  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private publish(groups: AgentGroup[], active?: AgentGroup, locate = 0) {
    this.state = { groups, active, locate };
    this.listeners.forEach(fn => fn());
  }
  resetIfChanged(id: string | undefined) {
    if (this.state.groups.length && this.state.groups[0].projectId !== id) this.publish([]);
  }
  private latest() {
    this.resetIfChanged(this.read()?.id);
    return this.state.groups[0] as AgentGroup | undefined;
  }
  private replace(group: AgentGroup) {
    this.publish([group, ...this.state.groups.filter(g => g.id !== group.id)].slice(0, 5), group);
  }
  current() {
    const head = this.latest();
    return head?.open ? head.intent : undefined;
  }
  begin(title: string, intent: string) {
    if (this.current()) throw new ToolInputError('请先完成上一组改动');
    const projectId = this.read()?.id;
    if (!projectId) throw new ToolInputError('请先打开项目');
    this.replace({ id: ++this.serial, projectId, title: displayStep(title), intent, explicit: true, open: true, steps: [] });
  }
  end() {
    const head = this.latest();
    if (!head?.open) throw new ToolInputError('当前没有进行中的改动组');
    if (head.steps.length) this.replace({ ...head, open: false });
    else this.publish(this.state.groups.slice(1));
    return head.steps.length;
  }
  record(before: Project, after: Project, text: string, intent?: string, details?: string[]) {
    const summary = displayStep(text);
    const prev = this.latest();
    const join = prev && (prev.open || (!prev.explicit && !prev.inverse && prev.intent === intent &&
      prev.steps.at(-1)?.after === before && (intent || Date.now() - this.lastEdit < 8000)));
    const group: AgentGroup = join && prev ? prev : {
      id: ++this.serial, projectId: before.id, intent, title: summary, steps: [], explicit: false, open: false,
    };
    this.lastEdit = Date.now();
    this.replace({ ...group, steps: [...group.steps, { before, after, summary, ...(details?.length && { details: details.map(displayStep) }) }] });
    announceAgentEdit({ before, after });
  }
  select(group?: AgentGroup, locate = false) {
    const active = this.state.groups.find(g => g.id === group?.id);
    this.publish(this.state.groups, active, locate ? ++this.serial : 0);
  }
  reverse(group: AgentGroup, confirmed?: Project): ActionResult {
    const project = this.read();
    if (!project || project.id !== group.projectId || !this.state.groups.includes(group)) {
      return { error: '项目已变动，请重新查看改动' };
    }
    if (group.open || !group.steps.length) return { error: '请先完成这组改动' };
    const plan = planGroupUndo(project, group.inverse ? [group.inverse] : group.steps);
    if (plan.broken) return { error: '后续改动依赖这组配置，请先处理相关引用' };
    if (!plan.changed) return { error: '这些改动已回退' };
    if (plan.warnings.length && confirmed !== project) return { expected: project, warnings: plan.warnings };
    const after = this.apply(project, plan.next);
    if (!after) return { error: '项目已变动，请重新查看改动' };
    const updated = { ...group, undone: !group.undone, inverse: { before: project, after } };
    this.publish(this.state.groups.map(g => g === group ? updated : g), updated);
    announceAgentEdit({ before: project, after });
    return {};
  }
}
