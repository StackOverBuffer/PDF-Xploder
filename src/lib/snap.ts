/**
 * Rulers, guides, grid and snapping: the arithmetic, free of the interface.
 *
 * Everything here is in view space at zoom 1 (PDF points, measured from the top-left corner
 * of the page as it is shown, rotation included), the space AnnotationLayer, WidgetLayer and
 * ContentLayer work in.
 */
import type { VRect } from './geometry';
import type { Pt } from './types';

export type RulerUnit = 'mm' | 'cm' | 'in' | 'pt';
export const RULER_UNITS: RulerUnit[] = ['mm', 'cm', 'in', 'pt'];

/** PDF points per unit. */
export const POINTS_PER: Record<RulerUnit, number> = { mm: 72 / 25.4, cm: 720 / 25.4, in: 72, pt: 1 };

/** Grid spacings offered for each unit, in that unit; the first is the default. */
export const GRID_STEPS: Record<RulerUnit, number[]> = {
  mm: [5, 1, 2, 10],
  cm: [0.5, 0.25, 1, 2],
  in: [0.25, 0.125, 0.5, 1],
  pt: [12, 6, 18, 36, 72],
};

/** The unit people there measure paper in: inches in the US (and a few others), millimetres elsewhere. */
export function defaultUnit(locale: string | undefined): RulerUnit {
  const region = (locale ?? '').split(/[-_]/)[1]?.toUpperCase();
  return region && ['US', 'LR', 'MM', 'PR'].includes(region) ? 'in' : 'mm';
}

/**
 * Where to put the marks of a ruler: every `minor` points a short tick, every `major` points a
 * long one with a label (in units). Chosen so labels are at least `minLabelPx` screen pixels
 * apart and ticks at least 4.
 */
export function rulerSteps(unit: RulerUnit, scale: number, minLabelPx = 48): { major: number; minor: number; labelStep: number } {
  const per = POINTS_PER[unit];
  // Label steps in units: 1, 2, 5, 10, 20, 50… (inches: also halves and quarters when zoomed in).
  const candidates = unit === 'in' ? [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100] : [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
  const labelStep = candidates.find((c) => c * per * scale >= minLabelPx) ?? candidates[candidates.length - 1];
  const major = labelStep * per;
  // As many subdivisions as fit, from 10 down.
  const divisions = (unit === 'in' ? [8, 4, 2] : [10, 5, 2]).find((d) => (major / d) * scale >= 4) ?? 1;
  return { major, minor: major / divisions, labelStep };
}

/** A ruler label: the number of units, without needless decimals. */
export function rulerLabel(units: number, lang: string): string {
  const v = Math.round(units * 1000) / 1000;
  return v.toLocaleString(lang === 'de' ? 'de-DE' : 'en-US', { maximumFractionDigits: 3 });
}

/** What can be snapped to on one page. */
export interface SnapTargets {
  /** Vertical lines (x positions) that an object's left edge, centre or right edge can snap to. */
  xs: number[];
  /** Horizontal lines (y positions). */
  ys: number[];
  /** Grid spacing in points, or 0 for no grid. Only edges snap to the grid, not centres. */
  grid: number;
}

/** A snap that happened: how far the object was moved to it, and the lines it lines up with now. */
export interface Snapped {
  dx: number;
  dy: number;
  /** The vertical line it lines up with, to show while dragging. */
  x?: number;
  /** The horizontal line. */
  y?: number;
}

/** The nearest of `values` to one of `edges` (which may snap to the grid), within `tol`. */
function nearest(edges: { at: number; grid: boolean }[], values: number[], grid: number, tol: number): { delta: number; line: number } | null {
  let best: { delta: number; line: number } | null = null;
  const consider = (from: number, to: number) => {
    const delta = to - from;
    if (Math.abs(delta) <= tol && (!best || Math.abs(delta) < Math.abs(best.delta) - 1e-9)) best = { delta, line: to };
  };
  // Lines first: on a tie a guide or another object wins over the grid.
  for (const e of edges) for (const v of values) consider(e.at, v);
  if (grid > 0) for (const e of edges) if (e.grid) consider(e.at, Math.round(e.at / grid) * grid);
  return best;
}

/**
 * Move a box (being dragged) so that its left edge, centre or right edge, and its top edge,
 * middle or bottom edge, line up with a target nearby (within `tol` points).
 */
export function snapBox(box: VRect, t: SnapTargets, tol: number): Snapped {
  const h = nearest([{ at: box.left, grid: true }, { at: box.left + box.width / 2, grid: false }, { at: box.left + box.width, grid: true }], t.xs, t.grid, tol);
  const v = nearest([{ at: box.top, grid: true }, { at: box.top + box.height / 2, grid: false }, { at: box.top + box.height, grid: true }], t.ys, t.grid, tol);
  return { dx: h?.delta ?? 0, dy: v?.delta ?? 0, x: h?.line, y: v?.line };
}

/** Move a point (a corner being drawn or resized) onto a target line or grid line nearby. */
export function snapPoint(p: Pt, t: SnapTargets, tol: number): Snapped {
  const h = nearest([{ at: p.x, grid: true }], t.xs, t.grid, tol);
  const v = nearest([{ at: p.y, grid: true }], t.ys, t.grid, tol);
  return { dx: h?.delta ?? 0, dy: v?.delta ?? 0, x: h?.line, y: v?.line };
}

/** The lines of some boxes (other objects): their edges and centres. */
export function boxLines(boxes: VRect[]): { xs: number[]; ys: number[] } {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const b of boxes) {
    if (!(b.width >= 0 && b.height >= 0)) continue;
    xs.push(b.left, b.left + b.width / 2, b.left + b.width);
    ys.push(b.top, b.top + b.height / 2, b.top + b.height);
  }
  return { xs, ys };
}
