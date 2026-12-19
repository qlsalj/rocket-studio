// Which 图层 the topology overview shows, per project (DESIGN §13.13). Kept out of the project and its
// undo history: switching layers is looking, not editing. Remembered across restarts.

import { useCallback, useSyncExternalStore } from 'react';
import { adoptNewCards } from '@shared/analysis/overviewChanges';
import { findBoard } from '@shared/model/layout';
import type { Project } from '@shared/model/types';

const keyOf = (projectId: string) => `rocket-studio.board.${projectId}`;
const memory = new Map<string, string | null>();
const listeners = new Set<() => void>();

export function getActiveBoardId(projectId: string | null | undefined): string | null {
  if (!projectId) return null;
  if (!memory.has(projectId)) {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(keyOf(projectId));
    } catch {
      // preference only
    }
    memory.set(projectId, stored);
  }
  return memory.get(projectId) ?? null;
}

export function setActiveBoardId(projectId: string, boardId: string | null): void {
  if (getActiveBoardId(projectId) === boardId) return;
  memory.set(projectId, boardId);
  try {
    if (boardId) localStorage.setItem(keyOf(projectId), boardId);
    else localStorage.removeItem(keyOf(projectId));
  } catch {
    // preference only
  }
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The layer being shown: null is 「全部」, also when the remembered layer is gone (deleted, undone). */
export function useActiveBoard(project: Project): [string | null, (id: string | null) => void] {
  const stored = useSyncExternalStore(subscribe, () => getActiveBoardId(project.id));
  const id = findBoard(project, stored) ? stored : null;
  const set = useCallback((next: string | null) => setActiveBoardId(project.id, next), [project.id]);
  return [id, set];
}

/** New cards from an edit join the layer being shown (see adoptNewCards). */
export function adoptIntoActiveBoard(before: Project, after: Project): Project {
  return adoptNewCards(before, after, getActiveBoardId(after.id));
}
