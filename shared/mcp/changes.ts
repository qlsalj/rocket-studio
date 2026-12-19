import { sameExitRef } from '../model/defaultExit';
import { safeNote } from '../model/note';
import type { NoteFields, Project } from '../model/types';
import { ToolInputError } from './resolve';

export interface ChangeControl {
  begin(title: string, intent: string): void;
  end(): number;
  current(): string | undefined;
}

export const intentSchema = {
  type: 'string', minLength: 1, maxLength: 40,
  description: '用一句话说明用户会得到什么效果、为什么要改。不要复述操作，不要包含链接、凭据或内部标识。',
};

export function userText(value: unknown, label: string) {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > 40 ||
      /[\r\n\u0000-\u001f]/.test(value)) {
    throw new ToolInputError(label + '请用一句话填写，最多 40 个字');
  }
  const text = value.trim();
  if (safeNote(text) !== text) throw new ToolInputError(label + '请勿包含链接或凭据');
  return text;
}

export interface NoteSubject {
  kind: 'policy' | 'chain' | 'route' | 'exception' | 'shadow';
  id: string;
  /** update_route with only route and an explicit intent edits the note itself. */
  noteOnly?: boolean;
}

// A subject identifies the object returned by the tool. It does not mean its
// routing changed. Compare the effective layer before reattaching the draft.
export function annotateChanges(
  before: Project, after: Project, intent?: string, subject?: NoteSubject, source: 'group' | 'agent' = 'agent',
) {
  // Batch reassignment has no note subject. Its purpose belongs in history,
  // never on each route or policy that happens to reference the old exit.
  if (!intent || !subject) return { project: after, kept: false };
  const targetKind = subject.kind === 'exception' || subject.kind === 'shadow' ? 'route' : subject.kind;
  const { id: target, noteOnly } = subject;
  let kept = false;
  function annotate<T extends NoteFields & { id: string }>(
    old: T[], next: T[], kind: 'policy' | 'chain' | 'route', rerouted: (a: T, b: T) => boolean,
  ) {
    if (kind !== targetKind) return next;
    const was = old.find(item => item.id === target);
    return next.map(item => {
      if (item.id !== target) return item;
      const shouldWrite = !was || noteOnly || (was !== item && rerouted(was, item));
      if (was?.noteSource === 'user') {
        kept = true;
        return item;
      }
      if (!shouldWrite) return item;
      // A group purpose fills gaps. Editing other fields later in that group
      // should not replace the more specific explanation for this object.
      if (source === 'group' && was?.noteSource === 'agent' && was.note) return item;
      return { ...item, note: intent, noteSource: source };
    });
  }
  const project = {
    ...after,
    policies: annotate(before.policies, after.policies, 'policy', (a, b) =>
      a.type !== b.type || JSON.stringify(a.members) !== JSON.stringify(b.members)),
    chains: annotate(before.chains, after.chains, 'chain', (a, b) =>
      !sameExitRef(a.via, b.via) || !sameExitRef({ kind: 'node', node: a.landing }, { kind: 'node', node: b.landing })),
    routes: annotate(before.routes, after.routes, 'route', (a, b) =>
      !sameExitRef(a.target, b.target) ||
      a.enabled !== b.enabled || JSON.stringify(a.matches) !== JSON.stringify(b.matches)),
  };
  return { project, kept };
}

const words: Record<string, string> = {
  select: '手动选择', fallback: '故障转移', 'url-test': '自动测速', 'load-balance': '负载均衡',
  random: '随机选择', DIRECT: '直连', REJECT: '拦截', PROXY: '客户端当前节点',
};
export function displayStep(text: string) {
  const safe = safeNote(text);
  return safe.replace(/\s*[|｜]+\s*/g, '、').replace(/\b(select|fallback|url-test|load-balance|random|DIRECT|REJECT|PROXY)\b/g, m => words[m])
    .replace(/\b[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\b/gi, '项目内容')
    .replaceAll('策略组', '线路').replaceAll('兜底出口', '默认线路') || '更新配置';
}
