/**
 * Callout text boxes: a text box with a line and an arrow pointing at something on the
 * page (a /FreeText annotation with /IT /FreeTextCallout). The model keeps the box and the
 * arrow's tip; the line is drawn from the tip, with a short bend, to the middle of the
 * box's side that faces the tip, so it follows when the box or the tip is moved.
 */
import type { Pt, Rect } from './types';

/** How far the bend sits out from the box (user space, points). */
const KNEE = 14;

/**
 * The callout line in user space: [tip, bend, point on the box], or [] when the tip is
 * inside the box. Leaves the box sideways when the tip is beside it, else up or down.
 */
export function calloutLine(box: Rect, tip: Pt): Pt[] {
  const { x, y, w, h } = box;
  const cx = x + w / 2;
  const cy = y + h / 2;
  if (tip.x < x || tip.x > x + w) {
    const left = tip.x < x;
    const edge = left ? x : x + w;
    const knee = Math.min(KNEE, Math.abs(tip.x - edge) / 2);
    return [tip, { x: left ? edge - knee : edge + knee, y: cy }, { x: edge, y: cy }];
  }
  if (tip.y < y || tip.y > y + h) {
    const below = tip.y < y;
    const edge = below ? y : y + h;
    const knee = Math.min(KNEE, Math.abs(tip.y - edge) / 2);
    return [tip, { x: cx, y: below ? edge - knee : edge + knee }, { x: cx, y: edge }];
  }
  return [];
}

/** The two ends of the open arrowhead at `tip`, for a line arriving from `from`. */
export function calloutArrow(from: Pt, tip: Pt, width: number): [Pt, Pt] {
  const ang = Math.atan2(tip.y - from.y, tip.x - from.x);
  const len = Math.max(7, width * 4);
  const end = (s: number): Pt => {
    const t = ang + Math.PI + s * (Math.PI / 7);
    return { x: tip.x + Math.cos(t) * len, y: tip.y + Math.sin(t) * len };
  };
  return [end(-1), end(1)];
}

/** The line width of callout lines: as the box's border. */
export const CALLOUT_WIDTH = 1;
