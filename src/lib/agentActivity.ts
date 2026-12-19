// Agent edits, announced to whatever shows the project, so the canvas can point at what just changed
// (DESIGN §19.4). Only agent edits are announced: the user's own edits happen where they are looking.

import type { Project } from '@shared/model/types';

export interface AgentEdit {
  before: Project;
  after: Project;
}

type Listener = (edit: AgentEdit) => void;
const listeners = new Set<Listener>();

export function announceAgentEdit(edit: AgentEdit): void {
  for (const fn of listeners) fn(edit);
}

export function onAgentEdit(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
