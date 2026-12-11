/**
 * Comments follow a paragraph edit: a highlight (underline, strikeout) on the edited
 * paragraph moves to where its characters went, and comments on the text pushed down
 * below it move down with it.
 */
import type { Annotation, Pt, Rect } from '../types';
import type { EditReport } from './page';

const centre = (r: Rect): Pt => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const inside = (p: Pt, r: Rect, slack = 0) => p.x >= r.x - slack && p.x <= r.x + r.w + slack && p.y >= r.y - slack && p.y <= r.y + r.h + slack;
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function bounds(pts: Pt[]): Rect {
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Bounds of an annotation's geometry (user space). */
function annotBounds(a: Annotation): Rect {
  const corners = (r: Rect): Pt[] => [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y + r.h }];
  switch (a.type) {
    case 'highlight': case 'underline': case 'strikeout': return bounds(a.rects.flatMap(corners));
    case 'ink': return bounds(a.paths.flat());
    case 'line': case 'arrow': return bounds([a.p1, a.p2]);
    case 'polygon': case 'polyline': case 'cloud': return bounds(a.vertices);
    case 'note': return { x: a.at.x, y: a.at.y, w: 0, h: 0 };
    default: return a.rect;
  }
}

function shifted(a: Annotation, dy: number): Annotation {
  const mv = (p: Pt) => ({ x: p.x, y: p.y + dy });
  const mr = (r: Rect) => ({ ...r, y: r.y + dy });
  switch (a.type) {
    case 'highlight': case 'underline': case 'strikeout': return { ...a, rects: a.rects.map(mr) };
    case 'ink': return { ...a, paths: a.paths.map((p) => p.map(mv)) };
    case 'line': case 'arrow': return { ...a, p1: mv(a.p1), p2: mv(a.p2) };
    case 'polygon': case 'polyline': case 'cloud': return { ...a, vertices: a.vertices.map(mv) };
    case 'note': return { ...a, at: mv(a.at) };
    case 'text': return a.callout ? { ...a, rect: mr(a.rect), callout: mv(a.callout) } : { ...a, rect: mr(a.rect) };
    default: return { ...a, rect: mr(a.rect) } as Annotation;
  }
}

/** One rect per line for the boxes of the characters a markup now covers. */
function lineRects(boxes: Rect[]): Rect[] {
  const lines: Rect[][] = [];
  for (const b of [...boxes].sort((p, q) => q.y - p.y || p.x - q.x)) {
    const line = lines.find((l) => Math.abs(centre(l[0]).y - centre(b).y) < Math.max(l[0].h, b.h) / 2);
    if (line) line.push(b);
    else lines.push([b]);
  }
  return lines.map((l) => bounds(l.flatMap((r) => [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y + r.h }])));
}

/** The page's annotations after a content edit reported as `r`, or null when none moves. */
export function followEdit(annots: Annotation[], r: EditReport): Annotation[] | null {
  if (!r.paragraph) return null;
  let changed = false;
  const out = annots.map((a) => {
    if ((a.type === 'highlight' || a.type === 'underline' || a.type === 'strikeout') && r.chars && a.rects.some((q) => overlaps(q, r.paragraph!))) {
      const marked = r.chars.filter((c) => a.rects.some((q) => inside(centre(c.from), q)));
      const to = marked.map((c) => c.to).filter((b): b is Rect => !!b && b.w > 0);
      if (!marked.length || !to.length) return a;
      changed = true;
      return { ...a, rects: lineRects(to) };
    }
    if (r.moved && r.moved.rects.some((m) => inside(centre(annotBounds(a)), m, 1))) {
      changed = true;
      return shifted(a, r.moved.dy);
    }
    return a;
  });
  return changed ? out : null;
}
