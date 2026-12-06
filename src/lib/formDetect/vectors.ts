/**
 * The lines and rectangles a page draws, in user space, read with the content-stream
 * interpreter of Edit Objects (form XObjects included, as flattened forms keep their
 * field boxes there).
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFStream, type PDFPage } from '@cantoo/pdf-lib';
import { interpret, type Resources } from '../content/objects';
import { IDENTITY, apply, maxScale, mul, type M } from '../content/matrix';
import { isName, parseContent, type Op } from '../content/syntax';
import { bytesOf, contentBytes } from '../content/page';
import type { Rect } from '../types';

/** A horizontal or vertical line: x0..x1 at y (horizontal) or y0..y1 at x (vertical). */
export interface Line {
  dir: 'h' | 'v';
  /** Start and end along the line. */
  a0: number;
  a1: number;
  /** Position across the line (y of a horizontal line, x of a vertical one). */
  at: number;
  thickness: number;
}

export interface Shape {
  rect: Rect;
  /** Drawn with an outline. */
  stroked: boolean;
  /** Filled with a colour other than white. */
  filled: boolean;
  /** A closed curve (a circle or rounded shape) rather than a rectangle. */
  round?: boolean;
}

export interface PageVectors {
  lines: Line[];
  shapes: Shape[];
  /** Boxes of other drawing (slanted lines): pictures rather than form elements. */
  other: Rect[];
  /** Area of the page covered by images, as a fraction (scans are mostly one image). */
  imageCover: number;
}

const STROKE = new Set(['S', 's', 'B', 'B*', 'b', 'b*']);
const FILL = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
/** Deeper nesting of form XObjects is not followed (and stops reference loops). */
const MAX_DEPTH = 6;

const num = (o: unknown): number => (o instanceof PDFNumber ? o.asNumber() : 0);

function resources(dict: PDFDict | undefined): Resources {
  const xobjs = dict?.lookup(PDFName.of('XObject'));
  return {
    font: () => undefined,
    xobject(key) {
      const x = xobjs instanceof PDFDict ? xobjs.lookup(PDFName.of(key)) : undefined;
      if (!(x instanceof PDFStream)) return undefined;
      const st = x.dict.lookup(PDFName.of('Subtype'))?.toString();
      const arr = (k: string) => {
        const a = x.dict.lookup(PDFName.of(k));
        return a instanceof PDFArray ? a.asArray().map((v) => num(x.dict.context.lookup(v))) : undefined;
      };
      return { subtype: st === '/Image' ? 'Image' : st === '/Form' ? 'Form' : 'Other', bbox: arr('BBox'), matrix: arr('Matrix') as M | undefined };
    },
    extGState: () => new Map(),
  };
}

/** Is the last colour operator white (or not a colour we can read: treated as not white)? */
function isWhite(ops: Op[]): boolean {
  const last = ops[ops.length - 1];
  if (!last) return false; // default black
  const v = last.args.filter((a): a is number => typeof a === 'number');
  if (last.op === 'g' || last.op === 'G') return v[0] >= 0.97;
  if (last.op === 'rg' || last.op === 'RG' || ((last.op === 'sc' || last.op === 'scn') && v.length === 3)) return v.length === 3 && v.every((c) => c >= 0.97);
  if (last.op === 'k' || last.op === 'K' || v.length === 4) return v.length === 4 && v.every((c) => c <= 0.03);
  if (v.length === 1) return v[0] >= 0.97;
  return false;
}

interface Sub {
  pts: { x: number; y: number }[];
  closed: boolean;
  curved: boolean;
}

/** Split a path into subpaths with user-space points. */
function subpaths(ops: Op[], ctm: M): Sub[] {
  const out: Sub[] = [];
  let cur: Sub | null = null;
  const p = (x: number, y: number) => apply(ctm, x, y);
  for (const o of ops) {
    const a = o.args.map((x) => (typeof x === 'number' ? x : 0));
    switch (o.op) {
      case 'm':
        cur = { pts: [p(a[0], a[1])], closed: false, curved: false };
        out.push(cur);
        break;
      case 'l':
        if (cur) cur.pts.push(p(a[0], a[1]));
        break;
      case 'c':
        if (cur) (cur.pts.push(p(a[0], a[1]), p(a[2], a[3]), p(a[4], a[5])), (cur.curved = true));
        break;
      case 'v': case 'y':
        if (cur) (cur.pts.push(p(a[0], a[1]), p(a[2], a[3])), (cur.curved = true));
        break;
      case 'h':
        if (cur) cur.closed = true;
        break;
      case 're': {
        const [x, y, w, h] = a;
        out.push({ pts: [p(x, y), p(x + w, y), p(x + w, y + h), p(x, y + h)], closed: true, curved: false });
        cur = null;
        break;
      }
    }
  }
  return out;
}

const bounds = (pts: { x: number; y: number }[]): Rect => {
  const xs = pts.map((q) => q.x);
  const ys = pts.map((q) => q.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
};

/** Four or five points (closing point repeated) on an axis-aligned rectangle. */
function isAxisRect(s: Sub): boolean {
  let pts = s.pts;
  if (pts.length === 5 && Math.abs(pts[0].x - pts[4].x) < 0.5 && Math.abs(pts[0].y - pts[4].y) < 0.5) pts = pts.slice(0, 4);
  if (pts.length !== 4 || !(s.closed || s.pts.length === 5)) return false;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    if (Math.abs(a.x - b.x) > 0.5 && Math.abs(a.y - b.y) > 0.5) return false;
  }
  return true;
}

function collect(ops: Op[], res: Resources, resDict: PDFDict | undefined, base: M, box: Rect, out: PageVectors & { imageArea: number }, depth: number) {
  const { objects } = interpret(ops, res, box);
  for (const o of objects) {
    const ctm = mul(o.state.ctm, base);
    if (o.kind === 'image') {
      const b = bounds([apply(base, o.bbox.x, o.bbox.y), apply(base, o.bbox.x + o.bbox.w, o.bbox.y + o.bbox.h)]);
      out.imageArea += b.w * b.h;
      continue;
    }
    if (o.kind === 'form' && depth < MAX_DEPTH) {
      const op = o.ops[0];
      const xobjs = resDict?.lookup(PDFName.of('XObject'));
      const x = op?.op === 'Do' && isName(op.args[0]) && xobjs instanceof PDFDict ? xobjs.lookup(PDFName.of(op.args[0].v)) : undefined;
      if (!(x instanceof PDFStream)) continue;
      const m = res.xobject((op.args[0] as { v: string }).v)?.matrix ?? IDENTITY;
      const sub = x.dict.lookup(PDFName.of('Resources'));
      const subDict = sub instanceof PDFDict ? sub : resDict;
      try {
        collect(parseContent(bytesOf(x)), resources(subDict), subDict, mul(m, ctm), box, out, depth + 1);
      } catch {
        // A broken form XObject: skip it.
      }
      continue;
    }
    if (o.kind !== 'path') continue;
    const paint = o.ops[o.ops.length - 1]?.op ?? 'n';
    const stroked = STROKE.has(paint) && !isWhite(o.state.stroke);
    const filled = FILL.has(paint) && !isWhite(o.state.fill);
    if (!stroked && !filled) continue;
    const lw = Math.max(0.1, o.state.lineWidth * maxScale(ctm));
    for (const s of subpaths(o.ops.slice(0, -1), ctm)) {
      if (s.pts.length < 2) continue;
      const r = bounds(s.pts);
      if (s.curved) {
        if (s.closed || s.pts.length > 4) out.shapes.push({ rect: r, stroked, filled, round: true });
        continue;
      }
      if (isAxisRect(s)) {
        const thin = Math.min(r.w, r.h);
        if (filled && !stroked && thin <= 2.5) {
          // A thin filled rectangle draws a rule.
          if (r.w >= r.h) out.lines.push({ dir: 'h', a0: r.x, a1: r.x + r.w, at: r.y + r.h / 2, thickness: Math.max(thin, 0.1) });
          else out.lines.push({ dir: 'v', a0: r.y, a1: r.y + r.h, at: r.x + r.w / 2, thickness: Math.max(thin, 0.1) });
        } else if (thin > 0.5) out.shapes.push({ rect: r, stroked, filled });
        continue;
      }
      if (!stroked) continue;
      // Open polylines: their axis-aligned segments.
      const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) >= 1) out.lines.push({ dir: 'h', a0: Math.min(a.x, b.x), a1: Math.max(a.x, b.x), at: (a.y + b.y) / 2, thickness: lw });
        else if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) >= 1) out.lines.push({ dir: 'v', a0: Math.min(a.y, b.y), a1: Math.max(a.y, b.y), at: (a.x + b.x) / 2, thickness: lw });
        else if (Math.abs(a.x - b.x) >= 0.5 && Math.abs(a.y - b.y) >= 0.5) out.other.push(bounds([a, b]));
      }
    }
  }
}

/** Join pieces of one line (rules drawn cell by cell, dashed or in segments). */
export function mergeLines(lines: Line[]): Line[] {
  const out: Line[] = [];
  for (const dir of ['h', 'v'] as const) {
    const ls = lines.filter((l) => l.dir === dir).sort((a, b) => a.at - b.at || a.a0 - b.a0);
    const done: Line[] = [];
    for (const l of ls) {
      const m = done.find((d) => Math.abs(d.at - l.at) <= 0.75 && l.a0 <= d.a1 + 1.5 && l.a1 >= d.a0 - 1.5);
      if (m) {
        m.a0 = Math.min(m.a0, l.a0);
        m.a1 = Math.max(m.a1, l.a1);
        m.thickness = Math.max(m.thickness, l.thickness);
      } else done.push({ ...l });
    }
    out.push(...done);
  }
  return out;
}

/** Lines, rectangles and image coverage of a page. */
export function pageVectors(page: PDFPage): PageVectors {
  const mb = page.getMediaBox();
  const box = { x: mb.x, y: mb.y, w: mb.width, h: mb.height };
  const resDict = page.node.Resources() ?? (page.node.getInheritableAttribute(PDFName.of('Resources')) as PDFDict | undefined);
  const out = { lines: [] as Line[], shapes: [] as Shape[], other: [] as Rect[], imageCover: 0, imageArea: 0 };
  collect(parseContent(contentBytes(page)), resources(resDict), resDict, IDENTITY, box, out, 0);
  return { lines: mergeLines(out.lines), shapes: out.shapes, other: out.other, imageCover: Math.min(1, out.imageArea / Math.max(1, box.w * box.h)) };
}
