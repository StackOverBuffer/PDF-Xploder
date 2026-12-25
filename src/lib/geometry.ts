import type { PageGeom, Pt, Rect } from './types';

/** Normalised rotation in {0, 90, 180, 270}. */
export function normRot(r: number): number {
  return (((Math.round(r / 90) * 90) % 360) + 360) % 360;
}

/** The page's own rotation (/Rotate), without any view rotation. */
export function pageRot(g: PageGeom): number {
  return g.pageRotation ?? g.rotation;
}

/** The geometry of the page itself, as other renderers and the file see it. */
export function pageGeom(g: PageGeom): PageGeom {
  return g.pageRotation === undefined ? g : { view: g.view, rotation: g.pageRotation };
}

/** Apply a display-only rotation on top of each page's own rotation. */
export function withViewRotation(geoms: PageGeom[], viewRotation: number): PageGeom[] {
  return geoms.map((g) => {
    const own = pageRot(g);
    return viewRotation ? { view: g.view, rotation: normRot(own + viewRotation), pageRotation: own } : { view: g.view, rotation: own };
  });
}

/** Size of the page as displayed (after rotation) at scale 1. */
export function viewSize(g: PageGeom): { width: number; height: number } {
  const w = g.view[2] - g.view[0];
  const h = g.view[3] - g.view[1];
  return normRot(g.rotation) % 180 === 0 ? { width: w, height: h } : { width: h, height: w };
}

/**
 * Map a point from PDF user space to view space (origin top-left, y down, scale 1).
 * The page rotation is applied clockwise, as viewers display /Rotate.
 */
export function pdfToView(g: PageGeom, p: Pt): Pt {
  const [x0, y0, x1, y1] = g.view;
  switch (normRot(g.rotation)) {
    case 90:
      return { x: p.y - y0, y: p.x - x0 };
    case 180:
      return { x: x1 - p.x, y: p.y - y0 };
    case 270:
      return { x: y1 - p.y, y: x1 - p.x };
    default:
      return { x: p.x - x0, y: y1 - p.y };
  }
}

/** Inverse of {@link pdfToView}. */
export function viewToPdf(g: PageGeom, v: Pt): Pt {
  const [x0, y0, x1, y1] = g.view;
  switch (normRot(g.rotation)) {
    case 90:
      return { x: v.y + x0, y: v.x + y0 };
    case 180:
      return { x: x1 - v.x, y: v.y + y0 };
    case 270:
      return { x: x1 - v.y, y: y1 - v.x };
    default:
      return { x: v.x + x0, y: y1 - v.y };
  }
}

/** A rectangle in view space: left/top/width/height. */
export interface VRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The smallest rectangle around the points. A loop, not Math.min(...xs): spreading a pen
 * drawing of a few hundred thousand points into one call overflows the stack.
 */
export function boundsOfPoints(points: Pt[]): Rect {
  if (!points.length) return { x: NaN, y: NaN, w: NaN, h: NaN };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function rectFromPoints(a: Pt, b: Pt): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

export function pdfRectToView(g: PageGeom, r: Rect): VRect {
  const a = pdfToView(g, { x: r.x, y: r.y });
  const b = pdfToView(g, { x: r.x + r.w, y: r.y + r.h });
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

export function viewRectToPdf(g: PageGeom, v: VRect): Rect {
  const a = viewToPdf(g, { x: v.left, y: v.top });
  const b = viewToPdf(g, { x: v.left + v.width, y: v.top + v.height });
  return rectFromPoints(a, b);
}

export function translateRect(r: Rect, dx: number, dy: number): Rect {
  return { ...r, x: r.x + dx, y: r.y + dy };
}

export function rectContains(r: Rect, p: Pt): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

/** Geometry of the page as it was oriented when an annotation was created. */
export function frameGeom(g: PageGeom, rot: number | undefined): PageGeom {
  return rot === undefined ? pageGeom(g) : { view: g.view, rotation: normRot(rot) };
}

/**
 * SVG/canvas matrix [a, b, c, d, e, f] mapping view coordinates of `frame`
 * (scale 1) to view coordinates of `g` at the given scale.
 */
export function frameMatrix(g: PageGeom, frame: PageGeom, scale: number): [number, number, number, number, number, number] {
  const map = (x: number, y: number) => pdfToView(g, viewToPdf(frame, { x, y }));
  const o = map(0, 0);
  const px = map(1, 0);
  const py = map(0, 1);
  return [(px.x - o.x) * scale, (px.y - o.y) * scale, (py.x - o.x) * scale, (py.y - o.y) * scale, o.x * scale, o.y * scale];
}

/** The box on the page of a box given in a run's own upright frame (see TextRun.rect in pdfjs.ts). */
export function runRect(run: { turn?: { angle: number; x: number; y: number } }, r: Rect): Rect {
  if (!run.turn) return r;
  const { angle, x, y } = run.turn;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const pts = [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].map(([px, py]) => [x + (px - x) * cos - (py - y) * sin, y + (px - x) * sin + (py - y) * cos]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}
