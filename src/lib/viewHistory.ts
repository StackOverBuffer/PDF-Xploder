/**
 * View history for Back / Forward (Alt+← / Alt+→), as in a web browser: every jump
 * (a link, a bookmark, Go to page, a search hit…) remembers where the view was, page
 * turns and scrolling do not. A place is kept by page id, so it follows the page when
 * pages are moved and is skipped once its page is deleted.
 */

/** A place in the document: a page and how far down it the view's reading line is (0 = top, 1 = bottom). */
export interface ViewPlace {
  pageId: string;
  frac: number;
}

export interface ViewHistory {
  back: ViewPlace[];
  forward: ViewPlace[];
}

export const EMPTY_HISTORY: ViewHistory = { back: [], forward: [] };

/** Places kept in each direction. */
export const HISTORY_LIMIT = 100;

/** Two places closer than this (a fraction of a page) count as one. */
const SAME = 0.05;

export const samePlace = (a: ViewPlace | undefined, b: ViewPlace | undefined): boolean =>
  !!a && !!b && a.pageId === b.pageId && Math.abs(a.frac - b.frac) < SAME;

/** Remember `from` before a jump: a new branch of history, so Forward is cleared. */
export function recordJump(h: ViewHistory, from: ViewPlace): ViewHistory {
  if (samePlace(h.back[h.back.length - 1], from)) return h.forward.length ? { back: h.back, forward: [] } : h;
  return { back: [...h.back, from].slice(-HISTORY_LIMIT), forward: [] };
}

/**
 * One step back (dir -1) or forward (dir 1) from `here`: the place to go to and the new
 * history, or null when there is nowhere to go. Places on deleted pages and places where
 * the view already is are passed over.
 */
export function stepHistory(h: ViewHistory, dir: -1 | 1, here: ViewPlace | null, exists: (pageId: string) => boolean): { to: ViewPlace; history: ViewHistory } | null {
  const from = [...(dir < 0 ? h.back : h.forward)];
  const other = [...(dir < 0 ? h.forward : h.back)];
  let to: ViewPlace | undefined;
  while (from.length) {
    const p = from.pop()!;
    if (exists(p.pageId) && !samePlace(p, here ?? undefined)) {
      to = p;
      break;
    }
  }
  if (!to) return null;
  if (here && !samePlace(other[other.length - 1], here)) other.push(here);
  const kept = other.slice(-HISTORY_LIMIT);
  return { to, history: dir < 0 ? { back: from, forward: kept } : { back: kept, forward: from } };
}

/** Whether a step in `dir` would go anywhere. */
export function canStep(h: ViewHistory, dir: -1 | 1, exists: (pageId: string) => boolean): boolean {
  return (dir < 0 ? h.back : h.forward).some((p) => exists(p.pageId));
}

// ------------------------------------------------------------ the viewer's position

/** Where the active viewer shows: page index and fraction down it (set by each Viewer pane). */
export type PlaceProbe = () => { page: number; frac: number } | null;

const probes = new Set<PlaceProbe>();

/** A viewer pane reports its position through `probe` (returning null while inactive). */
export function registerPlaceProbe(probe: PlaceProbe): () => void {
  probes.add(probe);
  return () => void probes.delete(probe);
}

/** The active viewer's position now, or null when no viewer shows the document. */
export function viewerPlace(): { page: number; frac: number } | null {
  for (const p of probes) {
    const r = p();
    if (r) return r;
  }
  return null;
}
