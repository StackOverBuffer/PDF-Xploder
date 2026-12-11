/**
 * The eraser for pencil drawings: the parts of ink strokes under a round eraser are cut
 * out, and a stroke the eraser crosses falls into two. Works in user space on the
 * stroke's centre line; the caller adds half the stroke width to the eraser's radius, so
 * touching the visible line is enough.
 */
import type { Pt } from './types';

const lerp = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** The part of the segment a–b (as 0…1 along it) inside the circle, or null when none is. */
function insideSpan(a: Pt, b: Pt, c: Pt, r: number): [number, number] | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const fx = a.x - c.x;
  const fy = a.y - c.y;
  const qa = dx * dx + dy * dy;
  const qc = fx * fx + fy * fy - r * r;
  if (qa < 1e-12) return qc < 0 ? [0, 1] : null;
  const qb = 2 * (fx * dx + fy * dy);
  const disc = qb * qb - 4 * qa * qc;
  if (disc <= 0) return null;
  const s = Math.sqrt(disc);
  const t0 = Math.max(0, (-qb - s) / (2 * qa));
  const t1 = Math.min(1, (-qb + s) / (2 * qa));
  return t0 < t1 ? [t0, t1] : null;
}

const length = (p: Pt[]) => p.slice(1).reduce((n, q, i) => n + Math.hypot(q.x - p[i].x, q.y - p[i].y), 0);

/**
 * The strokes with what lies within `r` of `c` cut out, or null when the eraser touches
 * none of them. Pieces shorter than `minLength` (crumbs at the eraser's edge) are dropped.
 */
export function eraseFromPaths(paths: Pt[][], c: Pt, r: number, minLength = 0.5): Pt[][] | null {
  let changed = false;
  const out: Pt[][] = [];
  const keep = (p: Pt[] | null) => {
    if (p && p.length > 1 && length(p) >= minLength) out.push(p);
    else if (p) changed = true;
  };
  for (const path of paths) {
    if (path.length === 1) {
      // A dot: there or gone.
      if (Math.hypot(path[0].x - c.x, path[0].y - c.y) <= r) changed = true;
      else out.push(path);
      continue;
    }
    let cur: Pt[] | null = null;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1];
      const b = path[i];
      const cut = insideSpan(a, b, c, r);
      if (cut) changed = true;
      // The pieces of this segment outside the eraser.
      const spans: [number, number][] = !cut ? [[0, 1]] : [[0, cut[0]], [cut[1], 1]].filter(([s, e]) => e - s > 1e-9) as [number, number][];
      for (const [s, e] of spans) {
        if (!cur || s > 0) {
          keep(cur);
          cur = [lerp(a, b, s)];
        }
        cur.push(e === 1 ? b : lerp(a, b, e));
        if (e < 1) {
          keep(cur);
          cur = null;
        }
      }
    }
    keep(cur);
  }
  return changed ? out : null;
}

/**
 * The eraser's positions from `from` to `to`, close enough together that a quick stroke
 * leaves no gaps (pointer events come further apart than the eraser is wide).
 */
export function eraserSteps(from: Pt, to: Pt, r: number): Pt[] {
  const d = Math.hypot(to.x - from.x, to.y - from.y);
  const n = Math.max(1, Math.ceil(d / Math.max(0.5, r / 2)));
  return Array.from({ length: n }, (_, i) => lerp(from, to, (i + 1) / n));
}
