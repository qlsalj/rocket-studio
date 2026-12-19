// Canvas arrangement of the topology overview (cards the user dragged, extra copies of a card).
// Pure helpers: layout never changes what is compiled, only where cards sit.

import type { CanvasPoint, LayerDraft, OverviewAlias, OverviewBoard, OverviewLayout, Project } from './types';

function overviewOf(p: Project): OverviewLayout {
  return p.layout?.overview ?? {};
}

function withOverview(p: Project, next: OverviewLayout): Project {
  return { ...p, layout: { ...p.layout, overview: next } };
}

const round = (pt: CanvasPoint): CanvasPoint => ({ x: Math.round(pt.x), y: Math.round(pt.y), ...(pt.flow && { flow: true }) });

export function setOverviewPosition(p: Project, key: string, pos: CanvasPoint): Project {
  const ov = overviewOf(p);
  return withOverview(p, { ...ov, positions: { ...ov.positions, [key]: round(pos) } });
}

/**
 * 自动排版: forget dragged positions and a frozen exit order. Copies keep theirs — they only exist
 * where the user put them.
 */
export function clearOverviewPositions(p: Project): Project {
  const ov = overviewOf(p);
  const hasPositions = !!ov.positions && Object.keys(ov.positions).length > 0;
  if (!hasPositions && !ov.exitOrder) return p;
  const { positions: _dropped, exitOrder: _order, ...rest } = ov;
  return withOverview(p, rest);
}

/** Pin the exit column to the given order (see OverviewLayout.exitOrder). */
export function setOverviewExitOrder(p: Project, order: string[]): Project {
  return withOverview(p, { ...overviewOf(p), exitOrder: order });
}

export function addOverviewAlias(p: Project, of: string, pos: CanvasPoint, id: string): Project {
  const ov = overviewOf(p);
  const alias: OverviewAlias = { id, of, ...round(pos) };
  return withOverview(p, { ...ov, aliases: [...(ov.aliases ?? []), alias] });
}

export function moveOverviewAlias(p: Project, id: string, pos: CanvasPoint): Project {
  const ov = overviewOf(p);
  return withOverview(p, {
    ...ov,
    aliases: (ov.aliases ?? []).map((a) => (a.id === id ? { ...a, ...round(pos) } : a)),
  });
}

export function removeOverviewAlias(p: Project, id: string): Project {
  const ov = overviewOf(p);
  return withOverview(p, { ...ov, aliases: (ov.aliases ?? []).filter((a) => a.id !== id) });
}

export const ALIAS_KEY_PREFIX = 'alias:';
export const aliasKey = (id: string) => `${ALIAS_KEY_PREFIX}${id}`;

export interface CardBox {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Which copy of a card a line should end at: the one closest to where the line starts.
 * Lines run left to right, so a copy that sits behind the source counts double.
 */
export function nearestCopy(source: CardBox, copies: CardBox[]): CardBox {
  const sx = source.x + source.w;
  const sy = source.y + source.h / 2;
  let best = copies[0];
  let bestCost = Number.POSITIVE_INFINITY;
  for (const c of copies) {
    const dx = c.x - sx;
    const dy = c.y + c.h / 2 - sy;
    const cost = Math.hypot(dx < 0 ? dx * 2 : dx, dy);
    if (cost < bestCost) {
      bestCost = cost;
      best = c;
    }
  }
  return best;
}

// ---------- 图层 ----------

export function boardsOf(p: Project): OverviewBoard[] {
  return overviewOf(p).boards ?? [];
}

export function findBoard(p: Project, id: string | null | undefined): OverviewBoard | null {
  return id ? (boardsOf(p).find((b) => b.id === id) ?? null) : null;
}

function mapBoard(p: Project, id: string, fn: (b: OverviewBoard) => OverviewBoard): Project {
  const ov = overviewOf(p);
  const boards = ov.boards ?? [];
  if (!boards.some((b) => b.id === id)) return p;
  return withOverview(p, { ...ov, boards: boards.map((b) => (b.id === id ? fn(b) : b)) });
}

/** A name not taken yet: 图层 1, 图层 2 … */
export function nextBoardName(p: Project, base = '图层'): string {
  const taken = new Set(boardsOf(p).map((b) => b.name));
  for (let i = 1; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
}

export function addBoard(p: Project, board: { id: string; name: string; cards?: string[] }): Project {
  const ov = overviewOf(p);
  return withOverview(p, {
    ...ov,
    boards: [...(ov.boards ?? []), { id: board.id, name: board.name, cards: [...new Set(board.cards ?? [])] }],
  });
}

export function addSandboxBoard(
  p: Project,
  board: {
    id: string;
    name: string;
    cards?: string[];
    draft?: LayerDraft;
    localEntryTargets?: string[];
  },
): Project {
  const ov = overviewOf(p);
  const draft: LayerDraft = board.draft ?? {
    policies: [],
    chains: [],
    routes: [],
    ruleSets: [],
  };
  const nextBoard: OverviewBoard = {
    id: board.id,
    name: board.name,
    cards: [...new Set(board.cards ?? [])],
    mode: 'sandbox',
    localEntryTargets: [...new Set(board.localEntryTargets ?? [])],
    draft,
  };
  return withOverview(p, {
    ...ov,
    boards: [...(ov.boards ?? []), nextBoard],
  });
}

export function setBoardLocalEntryTargets(p: Project, id: string, targets: string[]): Project {
  const unique = [...new Set(targets)];
  return mapBoard(p, id, (b) => ({
    ...b,
    localEntryTargets: unique,
  }));
}

export function updateBoardDraft(
  p: Project,
  id: string,
  updater: LayerDraft | ((draft: LayerDraft) => LayerDraft),
): Project {
  return mapBoard(p, id, (b) => {
    const current: LayerDraft = b.draft ?? {
      policies: [],
      chains: [],
      routes: [],
      ruleSets: [],
    };
    const nextDraft = typeof updater === 'function' ? updater(current) : updater;
    return { ...b, draft: nextDraft };
  });
}

export function renameBoard(p: Project, id: string, name: string): Project {
  const clean = name.trim();
  return clean ? mapBoard(p, id, (b) => ({ ...b, name: clean })) : p;
}

/** Removes the layer only: cards, rules and the 「全部」 layout stay. */
export function removeBoard(p: Project, id: string): Project {
  const ov = overviewOf(p);
  if (!(ov.boards ?? []).some((b) => b.id === id)) return p;
  const boards = (ov.boards ?? []).filter((b) => b.id !== id);
  const { boards: _old, ...rest } = ov;
  return withOverview(p, boards.length ? { ...rest, boards } : rest);
}

/** Expanding a route changes only its presentation, never its target or rule order. */
export function setRouteExpanded(p: Project, boardId: string | null, routeId: string, expanded: boolean): Project {
  const overview = overviewOf(p);
  const current = boardId ? findBoard(p, boardId) : overview;
  if (!current) return p;
  const ids = new Set(current.expandedRoutes);
  if (ids.has(routeId) === expanded) return p;
  if (expanded) ids.add(routeId);
  else ids.delete(routeId);
  const expandedRoutes = ids.size ? [...ids] : undefined;
  return boardId
    ? mapBoard(p, boardId, board => ({ ...board, expandedRoutes }))
    : withOverview(p, { ...overview, expandedRoutes });
}

export function addCardsToBoard(p: Project, id: string, keys: string[], at?: CanvasPoint): Project {
  const b = findBoard(p, id);
  if (!b) return p;
  const fresh = [...new Set(keys)].filter((k) => !b.cards.includes(k));
  if (fresh.length === 0) return p;
  return mapBoard(p, id, (cur) => ({
    ...cur,
    cards: [...cur.cards, ...fresh],
    ...(at && fresh.length === 1 ? { positions: { ...cur.positions, [fresh[0]]: round(at) } } : {}),
  }));
}

export function removeCardFromBoard(p: Project, id: string, key: string): Project {
  const b = findBoard(p, id);
  if (!b || !b.cards.includes(key)) return p;
  return mapBoard(p, id, (cur) => {
    const { [key]: _gone, ...positions } = cur.positions ?? {};
    const next: OverviewBoard = { ...cur, cards: cur.cards.filter((k) => k !== key), positions };
    if (cur.localEntryTargets?.includes(key)) {
      next.localEntryTargets = cur.localEntryTargets.filter((t) => t !== key);
    }
    if (cur.draft) {
      let nextDraft = cur.draft;
      let draftChanged = false;
      if (nextDraft.sourceCardKeys?.includes(key)) {
        nextDraft = {
          ...nextDraft,
          sourceCardKeys: nextDraft.sourceCardKeys.filter((k) => k !== key),
        };
        draftChanged = true;
      }
      const takeover = nextDraft.proxyTakeoverExit;
      if (
        takeover &&
        ((takeover.kind === 'policy' && key === `policy:${takeover.policyId}`) ||
          (takeover.kind === 'chain' && key === `chain:${takeover.chainId}`))
      ) {
        const { proxyTakeoverExit: _dropped, ...restDraft } = nextDraft;
        nextDraft = restDraft;
        draftChanged = true;
      }
      if (draftChanged) {
        next.draft = nextDraft;
      }
    }
    return next;
  });
}

/** Where a card sits: on a layer when `boardId` is set, otherwise on 「全部」. */
export function setCardPosition(p: Project, boardId: string | null, key: string, pos: CanvasPoint): Project {
  if (!boardId) return setOverviewPosition(p, key, pos);
  return mapBoard(p, boardId, (b) => ({ ...b, positions: { ...b.positions, [key]: round(pos) } }));
}

/** 自动排版 for one layer (or 「全部」 when `boardId` is null). */
export function clearCardPositions(p: Project, boardId: string | null): Project {
  if (!boardId) return clearOverviewPositions(p);
  const b = findBoard(p, boardId);
  if (!b?.positions || Object.keys(b.positions).length === 0) return p;
  return mapBoard(p, boardId, ({ positions: _dropped, ...rest }) => rest);
}

/** Puts a removed layer back where it was (undo of removeBoard), unless it is there already. */
export function restoreBoard(p: Project, board: OverviewBoard, index: number): Project {
  const ov = overviewOf(p);
  const boards = ov.boards ?? [];
  if (boards.some((b) => b.id === board.id)) return p;
  const at = Math.max(0, Math.min(index, boards.length));
  return withOverview(p, { ...ov, boards: [...boards.slice(0, at), board, ...boards.slice(at)] });
}
