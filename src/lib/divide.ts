/**
 * Divide pages into parts: the halves of a scanned two-page spread, or a grid of columns
 * and rows. Done the way other editors do it, without touching the content: each part is
 * a copy of the page whose media and crop box are set to that part. Annotations and form
 * widgets go to the part that holds their centre; they are moved, not copied, so a form
 * field keeps its name and its single value.
 *
 * The copies share the original's content streams and resources (a scanned spread is not
 * stored twice).
 *
 * Loaded on demand (organize.ts imports it lazily, the Divide dialog directly).
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFPage, PDFRef, PDFStream, type PDFContext, type PDFObject } from '@cantoo/pdf-lib';
import { geomOf, load } from './pdfOps';
import { saveDoc } from './pdfSave';
import { viewRectToPdf, viewSize, type VRect } from './geometry';
import type { PageGeom, Pt, Rect } from './types';

const N = (k: string) => PDFName.of(k);

export type DivideMode = 'leftRight' | 'topBottom' | 'grid';

export interface DivideOptions {
  /** Left and right halves (two-page spreads), top and bottom halves, or a grid. */
  mode: DivideMode;
  /** Grid size (mode 'grid' only). */
  columns: number;
  rows: number;
  /** Parts of a row from right to left (books in Arabic, Hebrew, Japanese…). */
  rtl: boolean;
}

/** Smallest part, in points: anything smaller is a mistake in the grid size. */
const MIN_PART = 10;

/** Columns and rows of a division. */
export function gridOf(o: DivideOptions): { columns: number; rows: number } {
  if (o.mode === 'leftRight') return { columns: 2, rows: 1 };
  if (o.mode === 'topBottom') return { columns: 1, rows: 2 };
  const clamp = (n: number) => Math.min(20, Math.max(1, Math.round(n) || 1));
  return { columns: clamp(o.columns), rows: clamp(o.rows) };
}

/**
 * The parts of a page as displayed (width × height, origin top left), in reading order:
 * rows from the top, and in each row the columns from the left (right with `rtl`).
 * `gutter` places the cut of left/right halves, as a fraction of the width.
 */
export function partRects(width: number, height: number, o: DivideOptions, gutter?: number): VRect[] {
  const { columns, rows } = gridOf(o);
  const xs = Array.from({ length: columns + 1 }, (_, k) => (width * k) / columns);
  if (o.mode === 'leftRight' && gutter !== undefined && gutter > 0.05 && gutter < 0.95) xs[1] = width * gutter;
  const ys = Array.from({ length: rows + 1 }, (_, k) => (height * k) / rows);
  const out: VRect[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c0 = 0; c0 < columns; c0++) {
      const c = o.rtl ? columns - 1 - c0 : c0;
      out.push({ left: xs[c], top: ys[r], width: xs[c + 1] - xs[c], height: ys[r + 1] - ys[r] });
    }
  }
  return out;
}

/** The parts of a page in user space (what its copies' boxes become), in reading order. */
export function divideParts(g: PageGeom, o: DivideOptions, gutter?: number): Rect[] {
  const vs = viewSize(g);
  return partRects(vs.width, vs.height, o, gutter).map((v) => viewRectToPdf(g, v));
}

/** The part that holds a point; outside all of them, the nearest one. */
export function partIndexOf(parts: Rect[], p: Pt): number {
  let best = 0;
  let bestD = Infinity;
  parts.forEach((r, k) => {
    const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w));
    const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h));
    const d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  });
  return best;
}

/**
 * Where the gutter of a two-page spread is, as a fraction of the width: looked for near the
 * middle of a small rendering (RGBA, as displayed). Text and pictures change brightness
 * often from one pixel row to the next; the gutter (blank paper, or the smooth shadow of the
 * binding) hardly does. Returns null when nothing stands out (a blank middle: cut there).
 */
export function findGutter(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, band = 0.15): number | null {
  if (width < 16 || height < 16) return null;
  const x0 = Math.max(1, Math.floor(width * (0.5 - band)));
  const x1 = Math.min(width - 2, Math.ceil(width * (0.5 + band)));
  const y0 = Math.max(1, Math.floor(height * 0.04));
  const y1 = Math.min(height, Math.ceil(height * 0.96));
  const lum = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
  };
  const raw: number[] = [];
  for (let x = x0 - 1; x <= x1 + 1; x++) {
    let s = 0;
    for (let y = y0; y < y1; y++) s += Math.abs(lum(x, y) - lum(x, y - 1));
    raw.push(s / (y1 - y0));
  }
  // Smoothed over three columns, for the band x0..x1.
  const score = Array.from({ length: x1 - x0 + 1 }, (_, k) => (raw[k] + raw[k + 1] + raw[k + 2]) / 3);
  const sorted = [...score].sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  const min = sorted[0];
  // A blank middle, or nothing clearly quieter than the rest.
  if (median < 1 || min > median * 0.35) return null;
  // The quiet runs of columns; the widest wins (the gaps between words are narrow), the nearer the middle the better.
  const limit = min + (median - min) * 0.1;
  const mid = width / 2 - x0;
  let best: [number, number] | null = null;
  let bestScore = -Infinity;
  for (let k = 0; k < score.length; k++) {
    if (score[k] > limit) continue;
    let e = k;
    while (e + 1 < score.length && score[e + 1] <= limit) e++;
    const value = e - k + 1 - 0.1 * Math.abs((k + e) / 2 - mid);
    if (value > bestScore) {
      bestScore = value;
      best = [k, e];
    }
    k = e;
  }
  const [a, b] = best!;
  return (x0 + (a + b) / 2 + 0.5) / width;
}

// ---------------------------------------------------------------- the document

export interface DivideResult {
  bytes: Uint8Array;
  /** Per page of the original document: the user-space boxes of its parts in order, or null if it was not divided. */
  parts: (Rect[] | null)[];
}

const box = (r: Rect) => [r.x, r.y, r.x + r.w, r.y + r.h];

function nums(page: PDFPage, a: PDFObject | undefined): number[] {
  const arr = a instanceof PDFRef ? page.doc.context.lookup(a) : a;
  if (!(arr instanceof PDFArray)) return [];
  return arr.asArray().map((v) => {
    const n = page.doc.context.lookup(v);
    return n instanceof PDFNumber ? n.asNumber() : NaN;
  });
}

function rectOf(v: number[]): Rect | undefined {
  if (v.length !== 4 || v.some((n) => !Number.isFinite(n))) return undefined;
  return { x: Math.min(v[0], v[2]), y: Math.min(v[1], v[3]), w: Math.abs(v[2] - v[0]), h: Math.abs(v[3] - v[1]) };
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** Give a page the boxes of one part: media and crop box, and trim, bleed and art box cut to it. */
function setPartBoxes(page: PDFPage, part: Rect) {
  const ctx = page.doc.context;
  page.node.set(N('MediaBox'), ctx.obj(box(part)));
  page.node.set(N('CropBox'), ctx.obj(box(part)));
  for (const key of ['TrimBox', 'BleedBox', 'ArtBox']) {
    const r = rectOf(nums(page, page.node.get(N(key))));
    if (!r) continue;
    const cut = intersect(r, part);
    if (cut) page.node.set(N(key), ctx.obj(box(cut)));
    else page.node.delete(N(key));
  }
}

/** Hand out a page's annotations to its parts by their centre; popups go with their parent. */
function distributeAnnots(page: PDFPage, annots: PDFObject[], parts: Rect[]): PDFObject[][] {
  const ctx = page.doc.context;
  const out: PDFObject[][] = parts.map(() => []);
  const partOfDict = new Map<PDFDict, number>();
  const popups: [PDFObject, PDFDict][] = [];
  for (const entry of annots) {
    const d = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
    if (!(d instanceof PDFDict)) continue;
    if (d.get(N('Subtype'))?.toString() === '/Popup' && d.lookup(N('Parent')) instanceof PDFDict) {
      popups.push([entry, d]);
      continue;
    }
    const r = rectOf(nums(page, d.get(N('Rect'))));
    const k = r ? partIndexOf(parts, { x: r.x + r.w / 2, y: r.y + r.h / 2 }) : 0;
    partOfDict.set(d, k);
    out[k].push(entry);
  }
  for (const [entry, d] of popups) {
    const parent = d.lookup(N('Parent')) as PDFDict;
    const r = rectOf(nums(page, d.get(N('Rect'))));
    const k = partOfDict.get(parent) ?? (r ? partIndexOf(parts, { x: r.x + r.w / 2, y: r.y + r.h / 2 }) : 0);
    out[k].push(entry);
  }
  return out;
}

/**
 * Divide the given pages into parts. Each divided page is followed by copies of itself,
 * one per further part; `gutters` (page index → fraction of the width) places the cut of
 * left/right halves where it was found.
 */
export async function dividePages(bytes: Uint8Array, indices: number[], o: DivideOptions, gutters: Record<number, number> = {}): Promise<DivideResult> {
  const doc = await load(bytes);
  const pages = doc.getPages();
  const sel = [...new Set(indices)].filter((i) => i >= 0 && i < pages.length).sort((a, b) => a - b);
  const { columns, rows } = gridOf(o);
  if (!sel.length) throw new Error('No pages match.');
  if (columns * rows < 2) throw new Error('Choose at least two parts.');
  const parts: (Rect[] | null)[] = pages.map(() => null);
  for (const i of sel) {
    const p = divideParts(geomOf(pages[i]), o, gutters[i]);
    if (p.some((r) => r.w < MIN_PART || r.h < MIN_PART)) throw new Error('The parts would be too small.');
    parts[i] = p;
  }
  // The annotations are handed out afterwards: copies start without any (nothing exists twice).
  const annots = new Map<number, PDFObject[]>();
  for (const i of sel) {
    const a = pages[i].node.Annots();
    if (a?.size()) annots.set(i, a.asArray());
    pages[i].node.delete(N('Annots'));
  }
  const ctx = doc.context;
  for (let s = sel.length - 1; s >= 0; s--) {
    const i = sel[s];
    const own = parts[i]!;
    const node = pages[i].node;
    // What the page inherits from the page tree, on the page itself: its copies sit elsewhere in the tree.
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
      const v = node.getInheritableAttribute(N(key));
      if (v && !node.get(N(key))) node.set(N(key), v);
    }
    const extra = own.slice(1).map(() => {
      const copy = node.clone();
      // Article beads belong to the original page alone.
      copy.delete(N('B'));
      // Its own content streams: edits that rewrite a page's streams in place (removing a
      // watermark, editing text) must not reach the other parts. Resources stay shared.
      const contents = ownContents(ctx, node.get(N('Contents')));
      if (contents) copy.set(N('Contents'), contents);
      return PDFPage.of(copy, ctx.register(copy), doc);
    });
    const targets = [pages[i], ...extra];
    extra.forEach((p, k) => doc.insertPage(i + 1 + k, p));
    const handed = distributeAnnots(pages[i], annots.get(i) ?? [], own);
    targets.forEach((page, k) => {
      setPartBoxes(page, own[k]);
      if (!handed[k].length) return page.node.delete(N('Annots'));
      page.node.set(N('Annots'), ctx.obj(handed[k]));
      for (const entry of handed[k]) {
        const d = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
        if (d instanceof PDFDict && d.has(N('P'))) d.set(N('P'), page.ref);
      }
    });
  }
  return { bytes: await saveDoc(doc), parts };
}

/** Copies of a page's content streams (a stream or an array of them), registered anew. */
function ownContents(ctx: PDFContext, contents: PDFObject | undefined): PDFObject | undefined {
  const copy = (o: PDFObject): PDFObject => {
    const target = o instanceof PDFRef ? ctx.lookup(o) : o;
    return target instanceof PDFStream ? ctx.register(target.clone(ctx)) : o;
  };
  if (!contents) return undefined;
  const target = contents instanceof PDFRef ? ctx.lookup(contents) : contents;
  if (target instanceof PDFArray) return ctx.obj(target.asArray().map(copy));
  return copy(contents);
}
