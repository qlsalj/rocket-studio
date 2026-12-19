// Shared UI coordination types across shell, center pane, and right pane.
import type { BuiltinExitName } from '@shared/model/types';

export type EditorMainTab = 'routes' | 'topology';

export type RightPaneTab =
  | 'inspector'
  | 'issues'
  | 'conflicts'
  | 'tester'
  | 'browser';

export type SelectedObject =
  | { kind: 'subscription'; id: string }
  | { kind: 'policy'; id: string }
  | { kind: 'chain'; id: string }
  | { kind: 'route'; id: string }
  | { kind: 'builtin'; name: BuiltinExitName }
  | null;

export type RuleSetBrowserTarget = {
  ruleSetId: string;
  routeId?: string;
  highlightLine?: number;
} | null;

/** Live conflict delta preview per route ID while dragging routes to reorder. */
export type DragRouteDelta = Record<string, { deltaShadowed: number }>;
