/** Where a drop in the viewer lands, and where dropped images go on a page. */
import type { VRect } from './geometry';
import { GAP, type Layout } from './viewLayout';

export type ViewerDropTarget = { kind: 'page'; page: number; vx: number; vy: number } | { kind: 'gap'; at: number };

/** How far into a page the "insert between pages" zone reaches, in screen pixels. */
const EDGE = 6;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * The target at (`x`, `y`) in the viewer's page area: `x` from its centre line, `y` from its
 * top, in screen pixels. Near a row's top or bottom edge (the gap, plus a few pixels into the
 * pages) the drop inserts pages there; anywhere else it goes onto the nearest page of the row,
 * at view coordinates (scale 1) clamped to the page.
 */
export function viewerDropTarget(L: Layout, x: number, y: number): ViewerDropTarget {
  const rows = L.rows;
  if (!rows.length) return { kind: 'gap', at: 0 };
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (y < first.top + EDGE) return { kind: 'gap', at: first.pages[0] };
  if (y > last.top + last.height - EDGE) return { kind: 'gap', at: last.pages[last.pages.length - 1] + 1 };
  let r = 0;
  while (r + 1 < rows.length && rows[r + 1].top - GAP - EDGE <= y) r++;
  const row = rows[r];
  // Between this row and the next one.
  if (y > row.top + row.height - EDGE && r + 1 < rows.length) return { kind: 'gap', at: rows[r + 1].pages[0] };
  // At the top edge of a row (just below the gap).
  if (r > 0 && y < row.top + EDGE) return { kind: 'gap', at: row.pages[0] };
  let page = row.pages[0];
  let best = Infinity;
  for (const p of row.pages) {
    const left = L.lefts[p];
    const d = x < left ? left - x : x > left + L.widths[p] ? x - left - L.widths[p] : 0;
    if (d < best) [best, page] = [d, p];
  }
  const s = L.scale;
  return {
    kind: 'page',
    page,
    vx: clamp(x - L.lefts[page], 0, L.widths[page]) / s,
    vy: clamp(y - L.tops[page], 0, L.heights[page]) / s,
  };
}

/** Offset between images dropped together onto a page (points). */
export const CASCADE = 16;

/**
 * Rectangles (view space, scale 1) for images placed around `point`: each at its natural size
 * (pixels × 0.75), at most 60% of the page, centred on the point and moved 16 pt down and
 * right per image, kept inside the page.
 */
export function placedRects(page: { width: number; height: number }, sizes: { width: number; height: number }[], point: { x: number; y: number }): VRect[] {
  return sizes.map(({ width, height }, i) => {
    const k = Math.min((page.width * 0.6) / width, (page.height * 0.6) / height, 0.75);
    const w = width * k;
    const h = height * k;
    const left = clamp(point.x - w / 2 + i * CASCADE, 0, page.width - w);
    const top = clamp(point.y - h / 2 + i * CASCADE, 0, page.height - h);
    return { left, top, width: w, height: h };
  });
}
