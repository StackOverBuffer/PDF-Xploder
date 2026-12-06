/**
 * Form field recognition: proposes text fields, check boxes, radio buttons and
 * signature fields from what a page draws (lines, boxes, table cells), its text
 * (underscore runs, box glyphs) and the labels next to them.
 *
 * Everything is in PDF user space (y up). Pure functions: the inputs come from
 * vectors.ts (or the raster rulings of a scan) and the page's text layer.
 */
import type { Rect } from '../types';
import { detectTables } from '../ocr/tables';
import type { RulingLine } from '../ocr/types';
import type { Line, Shape } from './vectors';

/** A text item of the text layer: a horizontal run of text from its baseline. */
export interface TextItemIn {
  str: string;
  /** Left end of the baseline. */
  x: number;
  y: number;
  /** Advance width. */
  w: number;
  /** Font size in user space. */
  size: number;
}

export type ProposalKind = 'text' | 'date' | 'checkbox' | 'radio' | 'signature';

export type ProposalSource = 'underscores' | 'glyph' | 'line' | 'lines' | 'box' | 'cell' | 'comb' | 'square' | 'circle';

export interface Candidate {
  page: number;
  rect: Rect;
  kind: ProposalKind;
  /** The label text it was named from ('' when none was found). */
  label: string;
  source: ProposalSource;
  multiline?: boolean;
  /** Number of character boxes of a comb field. */
  comb?: number;
  /** Radio buttons: the label of the group (the option's own label is `label`). */
  group?: string;
}

export interface DetectInput {
  page: number;
  /** The page's media box. */
  box: Rect;
  text: TextItemIn[];
  lines: Line[];
  shapes: Shape[];
  /** Widget rectangles already on the page. */
  existing: Rect[];
  /** Boxes of other drawing (slanted lines of pictures). */
  other?: Rect[];
}

// ---------------------------------------------------------------- text

/** Words and phrases of the text layer, with their boxes. */
export interface Phrase {
  text: string;
  x0: number;
  x1: number;
  /** Baseline. */
  base: number;
  size: number;
}
interface Mark {
  kind: 'underscores' | 'glyph';
  x0: number;
  x1: number;
  base: number;
  size: number;
}

const BOX_GLYPHS = '☐□❏❑❒▢◻⬜';
const SPLIT = new RegExp(`_{3,}|[${BOX_GLYPHS}]|\\s{3,}`, 'g');

/** Rough Helvetica-like advance widths (em), only to place parts of a text item. */
function charWidth(c: string): number {
  if (c === '_') return 0.556;
  if (c === ' ') return 0.278;
  if (BOX_GLYPHS.includes(c)) return 0.8;
  if (/[iljtf.,:;!|'I]/.test(c)) return 0.28;
  if (/[mwMW]/.test(c)) return 0.85;
  if (/[A-Z]/.test(c)) return 0.67;
  return 0.54;
}

const bottomOf = (p: { base: number; size: number }) => p.base - 0.22 * p.size;
const topOf = (p: { base: number; size: number }) => p.base + 0.75 * p.size;
export const phraseRect = (p: Phrase): Rect => ({ x: p.x0, y: bottomOf(p), w: p.x1 - p.x0, h: topOf(p) - bottomOf(p) });

/** Cut text items into label phrases and field marks (underscore runs, box glyphs). */
export function tokenize(items: TextItemIn[]): { phrases: Phrase[]; marks: Mark[] } {
  const pieces: Phrase[] = [];
  const marks: Mark[] = [];
  for (const it of items) {
    const chars = Array.from(it.str);
    if (!chars.length || it.size <= 0) continue;
    const est = chars.map(charWidth);
    const total = est.reduce((a, b) => a + b, 0) || 1;
    const k = it.w > 0 ? it.w / total : it.size;
    const xs = [it.x];
    for (const e of est) xs.push(xs[xs.length - 1] + e * k);
    // Character offsets of the string's code units → index in chars.
    const at = (unit: number) => Array.from(it.str.slice(0, unit)).length;
    let last = 0;
    const pushText = (from: number, to: number) => {
      const s = chars.slice(from, to).join('');
      const lead = s.length - s.trimStart().length;
      const t = s.trim();
      if (!t) return;
      const a = from + Array.from(s.slice(0, lead)).length;
      const b = a + Array.from(t).length;
      pieces.push({ text: t, x0: xs[a], x1: xs[b], base: it.y, size: it.size });
    };
    for (const m of it.str.matchAll(SPLIT)) {
      const a = at(m.index!);
      const b = at(m.index! + m[0].length);
      pushText(last, a);
      if (m[0][0] === '_') marks.push({ kind: 'underscores', x0: xs[a], x1: xs[b], base: it.y, size: it.size });
      else if (!/\s/.test(m[0])) marks.push({ kind: 'glyph', x0: xs[a], x1: xs[b], base: it.y, size: it.size });
      last = b;
    }
    pushText(last, chars.length);
  }
  // Join pieces of one phrase (text layers split words by font or position).
  pieces.sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const phrases: Phrase[] = [];
  for (const p of pieces) {
    const prev = phrases.find((q) => Math.abs(q.base - p.base) < 0.3 * Math.max(q.size, p.size) && p.x0 >= q.x1 - 0.5 * p.size && p.x0 - q.x1 < 0.8 * Math.max(q.size, p.size)
      && !marks.some((m) => Math.abs(m.base - p.base) < 0.5 * p.size && m.x0 >= q.x1 - 1 && m.x1 <= p.x0 + 1));
    if (prev) {
      prev.text += (p.x0 - prev.x1 > 0.15 * p.size ? ' ' : '') + p.text;
      prev.x1 = Math.max(prev.x1, p.x1);
      prev.size = Math.max(prev.size, p.size);
    } else phrases.push({ ...p });
  }
  // Underscore runs split over several items.
  marks.sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const merged: Mark[] = [];
  for (const m of marks) {
    const prev = merged[merged.length - 1];
    if (prev && m.kind === 'underscores' && prev.kind === 'underscores' && Math.abs(prev.base - m.base) < 0.3 * m.size && m.x0 - prev.x1 < 0.6 * m.size) prev.x1 = Math.max(prev.x1, m.x1);
    else merged.push({ ...m });
  }
  return { phrases, marks: merged };
}

// ---------------------------------------------------------------- geometry

const overlapArea = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const area = (r: Rect) => Math.max(0, r.w) * Math.max(0, r.h);
const inset = (r: Rect, d: number): Rect => ({ x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d });
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------- labels

const SIGNATURE = /\b(signature|signed|sign here|sign|unterschrift|unterschriften|unterzeichnet|unterzeichnen|signatur|zeichnung)\b/i;
const DATE = /\b(date|datum|dated|geburtsdatum|date of birth)\b|datum\b/i;

/** The kind a text-like field gets from its label. */
export function kindFromLabel(label: string): ProposalKind {
  if (SIGNATURE.test(label)) return 'signature';
  if (DATE.test(label)) return 'date';
  return 'text';
}

class Page {
  phrases: Phrase[];
  /** Phrases that can be labels: not headings in large type. */
  labels: Phrase[];
  marks: Mark[];
  constructor(readonly input: DetectInput) {
    const t = tokenize(input.text);
    this.phrases = t.phrases.filter((p) => p.text.length > 0);
    const sizes = this.phrases.map((p) => p.size).sort((a, b) => a - b);
    const median = sizes[Math.floor(sizes.length / 2)] ?? 10;
    this.labels = this.phrases.filter((p) => p.size <= Math.max(14, 1.6 * median) && /\p{L}/u.test(p.text));
    this.marks = t.marks;
  }

  get width() {
    return this.input.box.w;
  }

  /** Phrases mostly inside `r`. */
  textIn(r: Rect, min = 0.4): Phrase[] {
    return this.phrases.filter((p) => {
      const pr = phraseRect(p);
      return overlapArea(pr, r) > min * Math.max(1, area(pr));
    });
  }

  /** Is `p` one line of a paragraph or block (another line of text right above or below it, aligned left)? */
  inParagraph(p: Phrase): boolean {
    return this.phrases.some((q) => q !== p && near(q.x0, p.x0, 2) && Math.abs(q.base - p.base) > 0.5 * p.size && Math.abs(q.base - p.base) <= 1.35 * Math.max(p.size, q.size));
  }

  /** The nearest phrase ending left of `r` on its height. */
  left(r: Rect, maxGap = Math.min(220, this.width * 0.4)): Phrase | undefined {
    let best: Phrase | undefined;
    for (const p of this.labels) {
      const mid = (bottomOf(p) + topOf(p)) / 2;
      if (mid < r.y - 3 || mid > r.y + r.h + 3) continue;
      if (p.x1 > r.x + 3 || r.x - p.x1 > maxGap) continue;
      if (!best || p.x1 > best.x1) best = p;
    }
    return best;
  }

  /** The nearest phrase starting right of `r` on its height. */
  right(r: Rect, maxGap: number): Phrase | undefined {
    let best: Phrase | undefined;
    for (const p of this.labels) {
      const mid = (bottomOf(p) + topOf(p)) / 2;
      if (mid < r.y - 3 || mid > r.y + r.h + 3) continue;
      if (p.x0 < r.x + r.w - 3 || p.x0 - (r.x + r.w) > maxGap) continue;
      if (!best || p.x0 < best.x0) best = p;
    }
    return best;
  }

  /** The nearest phrase above `r`, starting over its left part. */
  above(r: Rect, maxGap: number, minGap = -2): Phrase | undefined {
    let best: Phrase | undefined;
    const top = r.y + r.h;
    for (const p of this.labels) {
      const gap = bottomOf(p) - top;
      if (gap < minGap || gap > maxGap) continue;
      if (p.x0 < r.x - 8 || p.x0 > r.x + Math.max(12, r.w * 0.6)) continue;
      if (!best || bottomOf(p) < bottomOf(best)) best = p;
    }
    return best;
  }

  /** The nearest phrase below `y`, starting over the left part of [x0, x1]. */
  below(x0: number, x1: number, y: number, maxGap: number): Phrase | undefined {
    let best: Phrase | undefined;
    for (const p of this.labels) {
      const gap = y - topOf(p);
      if (gap < -2 || gap > maxGap) continue;
      if (p.x0 < x0 - 8 || p.x0 > x0 + Math.max(12, (x1 - x0) * 0.7)) continue;
      if (!best || topOf(p) > topOf(best)) best = p;
    }
    return best;
  }
}

// ---------------------------------------------------------------- detection

/** Typical height of a single-line text field. */
const LINE_H = 16;

function checkKinds(c: Candidate): Candidate {
  if (c.kind === 'text') {
    const k = kindFromLabel(c.label);
    if (k === 'signature' && (c.comb || c.multiline)) return c;
    return { ...c, kind: k };
  }
  return c;
}

const isSmallSquare = (r: Rect) => r.w >= 5 && r.h >= 5 && r.w <= 22 && r.h <= 22 && r.w / r.h > 0.75 && r.w / r.h < 1.33;

/** Proposals for one page. */
export function detectPage(input: DetectInput): Candidate[] {
  const pg = new Page(input);
  const out: Candidate[] = [];
  const page = input.page;
  const add = (c: Omit<Candidate, 'page'>) => out.push(checkKinds({ page, ...c, label: c.label.trim() }));

  // --- check boxes and radio buttons from shapes
  // Marks inside a box (a check or a radio dot) are not boxes of their own.
  const within = (a: Rect, b: Rect) => a !== b && a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.w <= b.x + b.w + 0.5 && a.y + a.h <= b.y + b.h + 0.5 && area(a) < area(b);
  const small = input.shapes.filter((s) => isSmallSquare(s.rect) && !input.shapes.some((o) => isSmallSquare(o.rect) && within(s.rect, o.rect)));
  const squares = small.filter((s) => !s.round).map((s) => s.rect);
  // Circles that touch other drawing (a wheel of a bicycle logo) are not radio buttons.
  const grown = (r: Rect, d: number) => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });
  const lineRect = (l: Line): Rect => (l.dir === 'h' ? { x: l.a0, y: l.at - 0.5, w: l.a1 - l.a0, h: 1 } : { x: l.at - 0.5, y: l.a0, w: 1, h: l.a1 - l.a0 });
  const circles = small
    .filter((s) => s.round)
    .map((s) => s.rect)
    .filter((c) => !input.shapes.some((o) => o.rect !== c && !within(o.rect, c) && !within(c, o.rect) && overlapArea(grown(c, 1), o.rect) > 0) && !input.lines.some((l) => overlapArea(grown(c, 1), lineRect(l)) > 0) && !(input.other ?? []).some((o) => overlapArea(grown(c, 1), grown(o, 0.5)) > 0));

  // --- tables and boxes from rulings
  const big = input.shapes.filter((s) => !s.round && !isSmallSquare(s.rect) && s.rect.w >= 12 && s.rect.h >= 6);
  const rulings: RulingLine[] = [];
  const ruling = (dir: 'h' | 'v', a0: number, a1: number, at: number, thickness: number): RulingLine =>
    dir === 'h' ? { dir, x0: a0, x1: a1, y0: at, y1: at, thickness, color: [0, 0, 0] } : { dir, x0: at, x1: at, y0: a0, y1: a1, thickness, color: [0, 0, 0] };
  const lines = input.lines.filter((l) => l.thickness <= 4 && l.a1 - l.a0 >= 5);
  for (const l of lines) rulings.push(ruling(l.dir, l.a0, l.a1, l.at, l.thickness));
  for (const s of big) {
    if (!s.stroked && !s.filled) continue;
    const r = s.rect;
    rulings.push(ruling('h', r.x, r.x + r.w, r.y, 0.5), ruling('h', r.x, r.x + r.w, r.y + r.h, 0.5), ruling('v', r.y, r.y + r.h, r.x, 0.5), ruling('v', r.y, r.y + r.h, r.x + r.w, 0.5));
  }
  const tables = detectTables(rulings, 72);
  // Lines that touch a perpendicular line belong to a table or box, not a free-standing rule.
  const vs = input.lines.filter((l) => l.dir === 'v');
  const boxEdgesV = input.shapes.filter((s) => !s.round).flatMap((s) => [{ at: s.rect.x, a0: s.rect.y, a1: s.rect.y + s.rect.h }, { at: s.rect.x + s.rect.w, a0: s.rect.y, a1: s.rect.y + s.rect.h }]);
  const touches = (h: Line) => [...vs, ...boxEdgesV].some((v) => v.at >= h.a0 - 3 && v.at <= h.a1 + 3 && h.at >= v.a0 - 3 && h.at <= v.a1 + 3);

  const pageW = input.box.w;
  for (const t of tables) {
    const cells = t.cells.map((c) => ({ x: c.x0, y: c.y0, w: c.x1 - c.x0, h: c.y1 - c.y0 }));
    const multi = cells.length > 1;
    // Small equal cells in a row: a comb (one character per box).
    const smallCells = cells.filter(isSmallSquare);
    if (multi && smallCells.length === cells.length && t.rows.length === 2 && cells.length >= 3) {
      const r = { x: t.box.x0, y: t.box.y0, w: t.box.x1 - t.box.x0, h: t.box.y1 - t.box.y0 };
      const label = pg.left(r) ?? pg.above(r, 14);
      if (label) add({ rect: inset(r, 0.5), kind: 'text', label: label.text, source: 'comb', comb: cells.length });
      continue;
    }
    const full = cells.map((c) => pg.textIn(inset(c, 1)).length > 0);
    const filledShare = full.filter(Boolean).length / cells.length;
    // A data table with a few gaps is not a form.
    const dataTable = multi && cells.length >= 6 && filledShare > 0.6;
    cells.forEach((c, i) => {
      if (dataTable) return;
      if (isSmallSquare(c)) {
        if (!multi || cells.length <= 2) squares.push(c);
        return;
      }
      if (c.w < 30 || c.h < 10 || c.h > 260 || (c.w > pageW * 0.9 && c.h > 120)) return;
      // Too narrow for writing in (single-line boxes are wider than tall).
      if (c.h < 2.2 * LINE_H && c.w < 1.2 * c.h) return;
      const inner = inset(c, 1.5);
      // A box around other drawing (a group of check boxes, a picture) is not a field.
      if (input.shapes.some((o) => o.rect !== c && o.rect.w * o.rect.h > 9 && within(o.rect, inner))) return;
      const texts = pg.textIn(inner);
      const multiline = inner.h >= 2.2 * LINE_H;
      if (!texts.length) {
        let label = pg.left(inner, multi ? 260 : undefined)?.text;
        if (!label && multi) {
          // The column header: the top cell of the column with text in it.
          const head = cells
            .map((h, j) => ({ h, j }))
            .filter(({ h, j }) => j !== i && near(h.x, c.x, 3) && near(h.w, c.w, 3) && h.y > c.y && full[j])
            .sort((a, b) => b.h.y - a.h.y)[0];
          if (head) label = pg.textIn(inset(head.h, 1)).map((p) => p.text).join(' ');
        }
        label ??= pg.above(inner, 18)?.text ?? pg.below(inner.x, inner.x + inner.w, inner.y, 14)?.text;
        if (label) add({ rect: inner, kind: 'text', label, source: multi ? 'cell' : 'box', multiline });
        return;
      }
      const oneLine = texts.every((p) => near(p.base, texts[0].base, 2));
      // A box with text inside and its label outside: a flattened, filled-in field.
      const outside = !multi ? pg.left(inner, 120) : undefined;
      const textStart = Math.min(...texts.map((p) => p.x0));
      const textEnd = Math.max(...texts.map((p) => p.x1));
      // Filled-in values start at the left and leave room; centred captions and stamps do not.
      if (outside && !texts.includes(outside) && (oneLine || multiline) && textStart - inner.x < Math.max(12, 0.25 * inner.w) && textEnd - textStart < 0.85 * inner.w) {
        add({ rect: inner, kind: 'text', label: outside.text, source: 'box', multiline });
        return;
      }
      const top = Math.min(...texts.map(bottomOf));
      const rightEdge = Math.max(...texts.map((p) => p.x1));
      // Column headers (centred, or over empty cells) are not captions.
      const header = multi && (textStart - inner.x > 8 || cells.some((o, j) => j !== i && !full[j] && near(o.x, c.x, 3) && o.y < c.y));
      if (!header && top - inner.y >= 12 && texts.every((p) => topOf(p) <= inner.y + inner.h + 2) && inner.y + inner.h - top < 0.5 * inner.h) {
        // A caption at the top of the box, room to write below it.
        const caption = [...texts].sort((a, b) => b.base - a.base || a.x0 - b.x0);
        const r = { x: inner.x, y: inner.y, w: inner.w, h: top - inner.y - 1 };
        add({ rect: r, kind: 'text', label: caption.map((p) => p.text).join(' '), source: multi ? 'cell' : 'box', multiline: r.h >= 2.2 * LINE_H });
      } else if (oneLine && rightEdge < inner.x + inner.w * 0.45 && inner.x + inner.w - rightEdge >= 30 && (!multi || /:\s*$/.test(texts[texts.length - 1].text))) {
        // A label at the left of the box, room to write after it.
        const r = { x: rightEdge + 3, y: inner.y, w: inner.x + inner.w - rightEdge - 3, h: inner.h };
        add({ rect: r, kind: 'text', label: texts.map((p) => p.text).join(' '), source: multi ? 'cell' : 'box', multiline });
      } else if (!multi && inner.h <= 3 * LINE_H) {
        const label = pg.above(inner, 14);
        if (label && !texts.includes(label)) add({ rect: inner, kind: 'text', label: label.text, source: 'box', multiline });
      }
    });
  }

  // --- combs drawn as separate small boxes, then check boxes
  const usedSquares = new Set<Rect>();
  const rows = [...squares].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const s of rows) {
    if (usedSquares.has(s)) continue;
    const run = [s];
    for (;;) {
      const last = run[run.length - 1];
      const next = rows.find((o) => !usedSquares.has(o) && !run.includes(o) && near(o.y, last.y, 1.5) && near(o.h, last.h, 1.5) && o.x >= last.x + last.w - 1.5 && o.x - (last.x + last.w) <= 3);
      if (!next) break;
      run.push(next);
    }
    if (run.length >= 4) {
      run.forEach((r) => usedSquares.add(r));
      const r = { x: run[0].x, y: Math.min(...run.map((q) => q.y)), w: run[run.length - 1].x + run[run.length - 1].w - run[0].x, h: Math.max(...run.map((q) => q.h)) };
      const label = pg.left(r) ?? pg.above(r, 14);
      if (label) add({ rect: inset(r, 0.5), kind: 'text', label: label.text, source: 'comb', comb: run.length });
    }
  }
  for (const s of squares) {
    if (usedSquares.has(s)) continue;
    usedSquares.add(s);
    const label = pg.right(s, 36) ?? pg.left(s, 12);
    if (label) add({ rect: s, kind: 'checkbox', label: label.text, source: 'square' });
  }

  // --- radio buttons: small circles, grouped in rows or columns
  const groups: Rect[][] = [];
  for (const c of [...circles].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const g = groups.find((gr) => gr.some((o) => (near(o.x, c.x, 3) && Math.abs(o.y - c.y) <= 40) || (near(o.y, c.y, 3) && Math.abs(o.x - c.x) <= 250)));
    if (g) g.push(c);
    else groups.push([c]);
  }
  for (const g of groups) {
    const groupLabel = g.map((c) => pg.left(c, 260)).find((p) => p && !g.some((o) => o !== undefined && p.x0 > o.x)) ?? pg.above(g[0], 16);
    for (const c of g) {
      const label = pg.right(c, 36);
      if (!label && !groupLabel) continue;
      if (g.length === 1 && !groupLabel) {
        // A lone circle: a check box.
        add({ rect: c, kind: 'checkbox', label: label!.text, source: 'circle' });
        continue;
      }
      add({ rect: c, kind: 'radio', label: label?.text ?? '', group: groupLabel?.text ?? label!.text, source: 'circle' });
    }
  }

  // --- box glyphs in the text (☐ Yes)
  for (const m of pg.marks.filter((x) => x.kind === 'glyph')) {
    const side = Math.min(m.x1 - m.x0, 0.75 * m.size);
    const r = { x: m.x0 + (m.x1 - m.x0 - side) / 2, y: m.base - 0.02 * m.size, w: side, h: side };
    const label = pg.right(r, 2.5 * m.size) ?? pg.left(r, 2.5 * m.size);
    add({ rect: r, kind: 'checkbox', label: label?.text ?? '', source: 'glyph' });
  }

  // --- underscore runs (Name: ________)
  for (const m of pg.marks.filter((x) => x.kind === 'underscores')) {
    if (m.x1 - m.x0 < 15) continue;
    const r = { x: m.x0, y: m.base - 0.12 * m.size, w: m.x1 - m.x0, h: Math.max(12, m.size * 1.25) };
    const label =
      pg.phrases
        .filter((p) => near(p.base, m.base, 0.4 * m.size) && p.x1 <= m.x0 + 2 && m.x0 - p.x1 < pageW * 0.5)
        .sort((a, b) => b.x1 - a.x1)[0] ?? pg.below(m.x0, m.x1, bottomOf(m), 1.6 * m.size + 2) ?? pg.above(r, m.size);
    // Signatures need more height than a line of text, where the space above is free.
    const tall = { ...r, h: Math.max(r.h, 24) };
    const rect = label && SIGNATURE.test(label.text) && !pg.textIn(tall, 0.1).length ? tall : r;
    add({ rect, kind: 'text', label: label?.text ?? '', source: 'underscores' });
  }

  // --- free-standing horizontal rules (Signature ____________)
  const free = lines.filter((l) => l.dir === 'h' && l.thickness <= 1.6 && l.a1 - l.a0 >= 36 && l.a1 - l.a0 <= pageW * 0.95 && !touches(l));
  const hs = lines.filter((l) => l.dir === 'h');
  const used = new Set<Line>();
  // Writing lines below one label (several empty rules of the same length): one multi-line field.
  const sorted = [...free].sort((a, b) => b.at - a.at);
  for (const l of sorted) {
    if (used.has(l)) continue;
    const len = l.a1 - l.a0;
    // How far up the writing area may reach: the nearest text or rule above.
    const ceiling = (x0: number, x1: number, y: number) => {
      let c = y + 40;
      for (const p of pg.phrases) if (p.x1 > x0 + 2 && p.x0 < x1 - 2 && bottomOf(p) > y + 0.5) c = Math.min(c, bottomOf(p));
      for (const o of hs) if (o !== l && o.a1 > x0 + 2 && o.a0 < x1 - 2 && o.at > y + 0.5) c = Math.min(c, o.at);
      return c;
    };
    const on = pg.phrases.filter((p) => p.x1 > l.a0 + 2 && p.x0 < l.a1 - 2 && p.x0 >= l.a0 - 4 && bottomOf(p) >= l.at - 3 && bottomOf(p) <= l.at + 0.9 * p.size);
    // Text on the rule: underlined text, a table row or a total, not a line to write on.
    if (on.length) continue;
    const room = ceiling(l.a0, l.a1, l.at) - l.at;
    const writeH = Math.max(8, Math.min(22, room - 1));
    const area0 = { x: l.a0, y: l.at + l.thickness / 2 + 0.5, w: len, h: writeH };
    // A label before the rule, on its baseline, not a line of a paragraph or address.
    const left = pg.labels
      .filter((p) => p.x1 <= l.a0 + 1 && l.a0 - p.x1 <= 150 && p.base >= l.at - 0.3 * p.size && p.base - l.at <= Math.max(4, 0.6 * p.size) && !pg.inParagraph(p))
      .sort((a, b) => b.x1 - a.x1)[0];
    // Text right below the rule, within its length: a rule between rows of a table or list.
    const rowBelow = pg.phrases.some((p) => p.x0 >= l.a0 - 2 && p.x1 <= l.a1 + 2 && topOf(p) <= l.at + 1 && l.at - topOf(p) <= 1.2 * p.size + 2);
    if (left && rowBelow) continue;
    // Double rules (window sills, borders) are drawing, not lines to write on.
    if (input.lines.some((o) => o !== l && o.dir === 'h' && near(o.a0, l.a0, 2) && near(o.a1, l.a1, 2) && Math.abs(o.at - l.at) >= 1 && Math.abs(o.at - l.at) <= 9)) continue;
    // A stack of empty rules of the same length below one label.
    const stack = [l];
    for (;;) {
      const last = stack[stack.length - 1];
      const next = sorted.find((o) => !used.has(o) && !stack.includes(o) && near(o.a0, l.a0, 4) && near(o.a1, l.a1, 4) && last.at - o.at >= 10 && last.at - o.at <= 40);
      if (!next) break;
      const busy = pg.phrases.some((p) => p.x1 > next.a0 && p.x0 < next.a1 && bottomOf(p) >= next.at - 3 && bottomOf(p) < last.at - 2);
      if (busy || pg.left({ x: next.a0, y: next.at - 2, w: len, h: 16 }, 200)) break;
      stack.push(next);
    }
    const short = len <= pageW * 0.6;
    let label: Phrase | undefined = left;
    let rect = area0;
    // A caption below or above needs room to write above the rule.
    if (!label && short && room >= 14) {
      const below = pg.below(l.a0, l.a1, l.at - l.thickness / 2, 18);
      const above = room >= 8 && room <= 34 ? pg.above({ ...area0, h: room - 1 }, 1, -1) : undefined;
      const usable = (p?: Phrase) => (p && !pg.inParagraph(p) && p.text.split(/\s+/).length <= 8 ? p : undefined);
      label = usable(below) ?? usable(above);
      if (label && SIGNATURE.test(label.text)) rect = { ...area0, h: Math.max(writeH, Math.min(32, room - 1)) };
    }
    if (!label && stack.length < 2) continue;
    if (!label) label = pg.above({ ...area0, h: room - 1 }, 24, -1);
    if (!label) continue;
    stack.forEach((s) => used.add(s));
    if (stack.length >= 2) {
      const bottom = stack[stack.length - 1];
      const y = bottom.at + bottom.thickness / 2 + 0.5;
      add({ rect: { x: l.a0, y, w: len, h: l.at + Math.min(22, room - 1) - y }, kind: 'text', label: label.text, source: 'lines', multiline: true });
    } else add({ rect, kind: 'text', label: label.text, source: 'line' });
  }

  return finish(out, input);
}

const PRIORITY: Record<ProposalSource, number> = { square: 0, circle: 0, glyph: 1, comb: 2, cell: 3, box: 3, lines: 4, underscores: 5, line: 6 };

/** Drop proposals over existing fields, outside the page or on top of a better one. */
function finish(cands: Candidate[], input: DetectInput): Candidate[] {
  const b = input.box;
  const kept: Candidate[] = [];
  for (const c of [...cands].sort((x, y) => PRIORITY[x.source] - PRIORITY[y.source])) {
    const r = c.rect;
    if (r.w < 4 || r.h < 4 || r.x < b.x - 1 || r.y < b.y - 1 || r.x + r.w > b.x + b.w + 1 || r.y + r.h > b.y + b.h + 1) continue;
    const clash = (o: Rect) => overlapArea(o, r) > 0.3 * Math.min(area(o), area(r));
    if (input.existing.some(clash) || kept.some((k) => clash(k.rect))) continue;
    kept.push(c);
  }
  // Reading order: top to bottom, left to right.
  return kept.sort((x, y) => (Math.abs(x.rect.y + x.rect.h - (y.rect.y + y.rect.h)) > 4 ? y.rect.y + y.rect.h - (x.rect.y + x.rect.h) : x.rect.x - y.rect.x));
}

// ---------------------------------------------------------------- names

const FALLBACK: Record<ProposalKind, string> = { text: 'Text', date: 'Date', checkbox: 'Check Box', radio: 'Group', signature: 'Signature' };

/** A field name from label text: no dots, no trailing colons or blanks, at most 40 characters. */
export function nameFromLabel(label: string, kind: ProposalKind): string {
  let s = label.replace(/[.…_*]+/g, ' ').replace(/[\s ]+/g, ' ').trim();
  s = s.replace(/^[\s,;:()\-–—/]+|[\s,;:(\-–—/]+$/g, '').replace(/^\(([^)]*)\)$/, '$1').trim();
  if (s.length > 40) s = s.slice(0, 40).replace(/\s+\S*$/, '').trim() || s.slice(0, 40);
  if (!s) s = FALLBACK[kind];
  if (kind === 'date' && !/date/i.test(s)) s += '_date';
  return s;
}

/** Unique names for a list of proposals (radio buttons of one group share theirs). */
export function assignNames<T extends Candidate>(cands: T[], taken: Iterable<string>): (T & { name: string })[] {
  const used = new Set(taken);
  const groupNames = new Map<string, string>();
  const unique = (base: string) => {
    let n = base;
    for (let i = 2; used.has(n); i++) n = `${base}_${i}`;
    used.add(n);
    return n;
  };
  return cands.map((c) => {
    if (c.kind === 'radio') {
      const key = `${c.page}:${c.group ?? ''}`;
      let name = groupNames.get(key);
      if (!name) groupNames.set(key, (name = unique(nameFromLabel(c.group ?? '', 'radio'))));
      return { ...c, name };
    }
    return { ...c, name: unique(nameFromLabel(c.label, c.kind)) };
  });
}
