import React from 'react';
import { ArrowRight } from 'lucide-react';
import { primaryPath } from '@shared/model/routing';
import { sameExitRef } from '@shared/analysis';
import type { ExitRef, Project } from '@shared/model/types';
import { displayLineName } from './displayLabels';

export function matchesPath(p: Project, name: string, target: ExitRef, search: string, filter: ExitRef | null) {
  const path = primaryPath(p, target);
  return (!filter || path.some(s => s.ref && sameExitRef(s.ref, filter))) &&
    [name, ...path.map(s => s.label)].some(s => s.toLowerCase().includes(search.trim().toLowerCase()));
}

// Expanded path cells are an optional tool in the normal three-column table.
export function PathCell({ project, target, filter, onFilter }: {
  project: Project;
  target: ExitRef;
  filter: ExitRef | null;
  onFilter: (ref: ExitRef | null) => void;
}) {
  return <div className="flex flex-wrap items-center gap-1 text-xs">
    {primaryPath(project, target).map((step, i) => {
      const ref = step.ref;
      const active = !!ref && !!filter && sameExitRef(filter, ref);
      return <React.Fragment key={i}>
        {i > 0 && <ArrowRight size={11} className="text-[var(--text-muted)]" />}
        <button className="rounded border border-[var(--border-subtle)] px-1.5 py-1 aria-pressed:text-[var(--accent)]"
          style={{ borderStyle: step.dynamic ? 'dashed' : 'solid' }}
          aria-pressed={active} disabled={!ref} onClick={e => {
            e.stopPropagation();
            if (ref) onFilter(active ? null : ref);
          }}>{ref ? displayLineName(project, ref) : step.label}</button>
      </React.Fragment>;
    })}
  </div>;
}
