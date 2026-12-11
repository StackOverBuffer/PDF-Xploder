/**
 * Rubbing out pencil drawings (Comment › Eraser). One stroke of the eraser is one undo
 * step, however many drawings it touches; a drawing rubbed out completely is deleted.
 * Loaded when the eraser is first picked, to keep it out of the start-up bundle.
 */
import { eraseFromPaths, eraserSteps } from '../lib/eraser';
import { viewToPdf } from '../lib/geometry';
import type { Annotation, PageGeom, Pt } from '../lib/types';
import { useStore } from './store';

/**
 * Move the eraser from `from` to `to` (view space at scale 1, where units are points),
 * erasing everything it passes over; `from` null for where the stroke starts.
 */
export function eraseAlong(pageId: string, g: PageGeom, from: Pt | null, to: Pt, radius: number, stroke: { changed: boolean }) {
  for (const q of from ? eraserSteps(from, to, radius) : [to]) eraseAt(pageId, viewToPdf(g, q), radius, stroke);
}

/**
 * Erase what lies within `radius` of `at` (user space) from the page's pencil drawings.
 * `stroke.changed` says whether this stroke changed anything yet: the first change takes
 * the undo point. Returns whether anything was erased.
 */
export function eraseAt(pageId: string, at: Pt, radius: number, stroke: { changed: boolean }): boolean {
  const s = useStore.getState();
  const list = s.annotations[pageId] ?? [];
  let touched = false;
  const next: Annotation[] = [];
  for (const a of list) {
    if (a.type !== 'ink') {
      next.push(a);
      continue;
    }
    // Touching the drawn line is enough, not only its middle.
    const paths = eraseFromPaths(a.paths, at, radius + a.width / 2);
    if (!paths) {
      next.push(a);
      continue;
    }
    touched = true;
    if (paths.length) next.push({ ...a, paths });
  }
  if (!touched) return false;
  if (!stroke.changed) {
    s.checkpoint();
    stroke.changed = true;
  }
  const sel = useStore.getState().selected;
  useStore.setState({
    annotations: { ...useStore.getState().annotations, [pageId]: next },
    dirty: true,
    ...(sel?.pageId === pageId && !next.some((a) => a.id === sel.id) ? { selected: null } : {}),
  });
  return true;
}
