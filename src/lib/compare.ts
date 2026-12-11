/**
 * Compare two documents (Review › Compare): the words of both text layers are
 * diffed word by word, pages are paired by the text they share, and rendered pages
 * are compared pixel by pixel for changes the text does not show (pictures,
 * lines, colours). Everything here works on plain data, without pdf.js or the DOM.
 */
import type { Rect } from './types';

/** Which of the two documents: the older one and the newer one. */
export type Side = 'old' | 'new';

export interface Word {
  text: string;
  /** 0-based page index. */
  page: number;
  /** Boxes in user space; two for a word hyphenated over a line break. */
  rects: Rect[];
}

/** A text item as pdf.js's getTextContent gives it (only what is used here). */
export interface TextItemLike {
  str: string;
  /** [a, b, c, d, e, f]: the text's direction and size, and where it starts. */
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

const SPACE = /\s/;

function bbox(x0: number, y0: number, ux: number, uy: number, len: number, h: number): Rect {
  // A box along the text direction u, h high (with a little room under the baseline).
  const vx = -uy;
  const vy = ux;
  const pts = [
    [x0 - vx * h * 0.2, y0 - vy * h * 0.2],
    [x0 + ux * len - vx * h * 0.2, y0 + uy * len - vy * h * 0.2],
    [x0 + vx * h * 0.95, y0 + vy * h * 0.95],
    [x0 + ux * len + vx * h * 0.95, y0 + uy * len + vy * h * 0.95],
  ];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** Text is compared as the reader sees it: ligatures and full-width forms as plain letters, no soft hyphens. */
export const normalizeWord = (s: string) => s.normalize('NFKC').replace(/[­​-‍﻿]/g, '');

/**
 * The words of one page, with their boxes. A word split over several text items
 * (kerning, a change of font) is put back together, and a word hyphenated at the
 * end of a line is joined with its second half, so that text that only flows
 * differently compares as equal.
 */
export function pageWords(items: TextItemLike[], page: number): Word[] {
  const words: Word[] = [];
  // The word being read and where its text item ended, to join the next item to it.
  let open: { word: Word; endX: number; endY: number; ux: number; uy: number; h: number } | null = null;
  const close = () => {
    if (open) words.push(open.word);
    open = null;
  };
  for (const item of items) {
    const str = item.str ?? '';
    const [a, b, , , e, f] = item.transform;
    const size = Math.hypot(a, b) || item.height || 1;
    const ux = a / size || 1;
    const uy = b / size;
    const h = item.height || size;
    const per = str.length ? item.width / str.length : 0;
    if (!str.trim()) {
      close();
      if (item.hasEOL) close();
      continue;
    }
    // Does this item continue the word the previous one ended with?
    if (open && !SPACE.test(str[0])) {
      const o: NonNullable<typeof open> = open;
      const gap = (e - o.endX) * o.ux + (f - o.endY) * o.uy;
      const off = Math.abs(-(e - o.endX) * o.uy + (f - o.endY) * o.ux);
      if (!(gap > -h * 0.5 && gap < h * 0.25 && off < h * 0.5)) close();
    } else close();
    let i = 0;
    while (i < str.length) {
      if (SPACE.test(str[i])) {
        close();
        i++;
        continue;
      }
      let j = i;
      while (j < str.length && !SPACE.test(str[j])) j++;
      const text = normalizeWord(str.slice(i, j));
      const x0 = e + ux * per * i;
      const y0 = f + uy * per * i;
      const rect = bbox(x0, y0, ux, uy, per * (j - i), h);
      if (open) {
        const o: NonNullable<typeof open> = open;
        o.word.text += text;
        o.word.rects[o.word.rects.length - 1] = union(o.word.rects[o.word.rects.length - 1], rect);
      } else if (text) {
        open = { word: { text, page, rects: [rect] }, endX: 0, endY: 0, ux, uy, h };
      }
      if (open) {
        const o: NonNullable<typeof open> = open;
        o.endX = e + ux * per * j;
        o.endY = f + uy * per * j;
      }
      i = j;
    }
    // A word that ends the item can go on in the next one, unless the line ends here.
    if (SPACE.test(str[str.length - 1]) || item.hasEOL) close();
  }
  close();
  return joinHyphenated(words);
}

/** "Doku-" at the end of a line and "ment" at the start of the next become "Dokument". */
function joinHyphenated(words: Word[]): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const next = words[i + 1];
    const last = w.rects[w.rects.length - 1];
    if (
      next && /\p{L}-$/u.test(w.text) && /^\p{Ll}/u.test(next.text) &&
      // The next word starts a new line: below the hyphen and further left.
      next.rects[0].y + next.rects[0].h <= last.y + last.h * 0.5 && next.rects[0].x < last.x + last.w / 2
    ) {
      out.push({ text: w.text.slice(0, -1) + next.text, page: w.page, rects: [...w.rects, ...next.rects] });
      i++;
    } else out.push(w);
  }
  return out;
}

// ---------------------------------------------------------------- diff

export type Op = { kind: 'equal' | 'delete' | 'insert'; /** Index into the old list. */ a: number; /** Index into the new list. */ b: number };

/** Cells the exact (quadratic) diff may use for a stretch without unique anchors. */
const LCS_CELLS = 4_000_000;

/**
 * Word-level diff of two token lists (patience diff): words that occur exactly once
 * on both sides anchor the alignment, and the stretches between anchors are diffed
 * exactly when small enough. Returns one op per token, in order.
 */
export function diffTokens(a: string[], b: string[]): Op[] {
  const ops: Op[] = [];
  diffRange(a, b, 0, a.length, 0, b.length, ops);
  return ops;
}

function diffRange(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number, ops: Op[]): void {
  // Common start and end.
  let s = 0;
  while (a0 + s < a1 && b0 + s < b1 && a[a0 + s] === b[b0 + s]) s++;
  for (let k = 0; k < s; k++) ops.push({ kind: 'equal', a: a0 + k, b: b0 + k });
  a0 += s;
  b0 += s;
  let e = 0;
  while (a1 - e > a0 && b1 - e > b0 && a[a1 - e - 1] === b[b1 - e - 1]) e++;
  const tail: Op[] = [];
  for (let k = e; k > 0; k--) tail.push({ kind: 'equal', a: a1 - k, b: b1 - k });
  a1 -= e;
  b1 -= e;
  if (a0 === a1 || b0 === b1) {
    for (let i = a0; i < a1; i++) ops.push({ kind: 'delete', a: i, b: b0 });
    for (let j = b0; j < b1; j++) ops.push({ kind: 'insert', a: a1, b: j });
  } else {
    const anchors = uniqueAnchors(a, b, a0, a1, b0, b1);
    if (anchors.length) {
      let pa = a0;
      let pb = b0;
      for (const [i, j] of anchors) {
        diffRange(a, b, pa, i, pb, j, ops);
        ops.push({ kind: 'equal', a: i, b: j });
        pa = i + 1;
        pb = j + 1;
      }
      diffRange(a, b, pa, a1, pb, b1, ops);
    } else if ((a1 - a0) * (b1 - b0) <= LCS_CELLS) lcs(a, b, a0, a1, b0, b1, ops);
    else {
      // Too large to align exactly and nothing to anchor on: all of it changed.
      for (let i = a0; i < a1; i++) ops.push({ kind: 'delete', a: i, b: b0 });
      for (let j = b0; j < b1; j++) ops.push({ kind: 'insert', a: a1, b: j });
    }
  }
  for (const op of tail) ops.push(op);
}

/** Tokens unique on both sides, as pairs [i, j], reduced to their longest increasing run. */
function uniqueAnchors(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number): [number, number][] {
  const count = new Map<string, { na: number; nb: number; i: number; j: number }>();
  for (let i = a0; i < a1; i++) {
    const c = count.get(a[i]);
    if (c) c.na++;
    else count.set(a[i], { na: 1, nb: 0, i, j: -1 });
  }
  for (let j = b0; j < b1; j++) {
    const c = count.get(b[j]);
    if (c) {
      c.nb++;
      c.j = j;
    }
  }
  const pairs: [number, number][] = [];
  for (const c of count.values()) if (c.na === 1 && c.nb === 1) pairs.push([c.i, c.j]);
  pairs.sort((x, y) => x[0] - y[0]);
  // Longest increasing subsequence by j (patience sorting).
  const tails: number[] = [];
  const prev = new Array<number>(pairs.length);
  for (let k = 0; k < pairs.length; k++) {
    const j = pairs[k][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < j) lo = mid + 1;
      else hi = mid;
    }
    prev[k] = lo ? tails[lo - 1] : -1;
    tails[lo] = k;
  }
  const out: [number, number][] = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) out.push(pairs[k]);
  return out.reverse();
}

function lcs(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number, ops: Op[]): void {
  const n = a1 - a0;
  const m = b1 - b0;
  // Lengths of the common subsequence of the suffixes, row by row.
  const L = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * (m + 1) + j] = a[a0 + i] === b[b0 + j] ? L[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(L[(i + 1) * (m + 1) + j], L[i * (m + 1) + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) {
      ops.push({ kind: 'equal', a: a0 + i++, b: b0 + j++ });
    } else if (L[(i + 1) * (m + 1) + j] >= L[i * (m + 1) + j + 1]) ops.push({ kind: 'delete', a: a0 + i++, b: b0 + j });
    else ops.push({ kind: 'insert', a: a0 + i, b: b0 + j++ });
  }
  for (; i < n; i++) ops.push({ kind: 'delete', a: a0 + i, b: b1 });
  for (; j < m; j++) ops.push({ kind: 'insert', a: a1, b: b0 + j });
}

// ---------------------------------------------------------------- changes

export type ChangeKind = 'replace' | 'delete' | 'insert' | 'appearance' | 'pageRemoved' | 'pageAdded';

export interface Change {
  id: number;
  kind: ChangeKind;
  /** Page of the change in the old and the new document (where a deletion or insertion would sit, for the other side). */
  pageOld: number | null;
  pageNew: number | null;
  /** The words, for text changes. */
  oldWords: Word[];
  newWords: Word[];
  /** Where the change is, for changes found in the pictures: fractions (0–1) of the page as displayed. */
  area?: Rect;
}

/** Text compared, with case and punctuation as they are. */
const key = (w: Word) => w.text;

/**
 * Word diff of two documents, with each run of only deleted or only inserted words
 * moved to where it fits the pages best. Text that repeats on every page (a letterhead,
 * a footer) lets the diff place a removed page's words anywhere along the repeat: from
 * the footer of the page before to just before the letterhead of the page after. Such a
 * run is slid along the repeat to cover as few pages as it can, and to start a page.
 */
export function wordDiff(oldWords: Word[], newWords: Word[]): Op[] {
  const ops = diffTokens(oldWords.map(key), newWords.map(key));
  let k0 = 0;
  while (k0 < ops.length) {
    if (ops[k0].kind === 'equal') {
      k0++;
      continue;
    }
    let k1 = k0;
    while (k1 < ops.length && ops[k1].kind !== 'equal') k1++;
    const kind = ops[k0].kind;
    if (ops.slice(k0, k1).every((o) => o.kind === kind)) slideRun(ops, k0, k1, kind === 'delete' ? oldWords : newWords, kind === 'delete' ? 'a' : 'b');
    k0 = k1;
  }
  return ops;
}

/** Slide the run ops[k0..k1) (all deletions or all insertions of `words`, index field `side`) in place. */
function slideRun(ops: Op[], k0: number, k1: number, words: Word[], side: 'a' | 'b'): void {
  const other = side === 'a' ? 'b' : 'a';
  const s = ops[k0][side];
  const e = ops[k1 - 1][side] + 1;
  // How far the run can move: the equal word that leaves one end must repeat the
  // word that joins at the other.
  let left = 0;
  while (k0 - left - 1 >= 0 && ops[k0 - left - 1].kind === 'equal' && key(words[s - left - 1]) === key(words[e - left - 1])) left++;
  let right = 0;
  while (k1 + right < ops.length && ops[k1 + right].kind === 'equal' && key(words[s + right]) === key(words[e + right])) right++;
  if (!left && !right) return;
  const score = (d: number) => {
    const first = s + d;
    const last = e - 1 + d;
    const span = words[last].page - words[first].page;
    const startsPage = first === 0 || words[first - 1].page !== words[first].page ? 0 : 1;
    return [span, startsPage, Math.abs(d)];
  };
  let best = 0;
  let bestScore = score(0);
  for (let d = -left; d <= right; d++) {
    const sc = score(d);
    if (sc[0] < bestScore[0] || (sc[0] === bestScore[0] && (sc[1] < bestScore[1] || (sc[1] === bestScore[1] && sc[2] < bestScore[2])))) [best, bestScore] = [d, sc];
  }
  if (!best) return;
  // Rebuild the stretch: equal words, the run, equal words. The equal words take the
  // other side's indices in order; the run sits at the other side's next index.
  const from = k0 - left;
  const to = k1 + right;
  const len = e - s;
  let o = ops[from][other];
  const out: Op[] = [];
  for (let i = s - left; i < s + best; i++) out.push(side === 'a' ? { kind: 'equal', a: i, b: o++ } : { kind: 'equal', a: o++, b: i });
  for (let i = s + best; i < s + best + len; i++) out.push(side === 'a' ? { kind: 'delete', a: i, b: o } : { kind: 'insert', a: o, b: i });
  for (let i = s + best + len; i < e + right; i++) out.push(side === 'a' ? { kind: 'equal', a: i, b: o++ } : { kind: 'equal', a: o++, b: i });
  ops.splice(from, to - from, ...out);
}

/**
 * Group the word diff into changes: a run of deleted and inserted words between equal
 * words is one change. Runs separated by a single short word ("a", "of") are joined,
 * so a rewritten phrase reads as one change rather than several.
 */
export function textChanges(oldWords: Word[], newWords: Word[]): Change[] {
  const ops = wordDiff(oldWords, newWords);
  const groups: { del: number[]; ins: number[]; at: { a: number; b: number } }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastEqual: Op | null = null;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op.kind === 'equal') {
      // A single short word between two changes joins them.
      const next = ops[k + 1];
      if (cur && next && next.kind !== 'equal' && oldWords[op.a].text.length <= 3 && (cur.del.length + cur.ins.length) > 0) {
        cur.del.push(op.a);
        cur.ins.push(op.b);
        continue;
      }
      if (cur) groups.push(cur);
      cur = null;
      lastEqual = op;
      continue;
    }
    cur ??= { del: [], ins: [], at: { a: lastEqual?.a ?? -1, b: lastEqual?.b ?? -1 } };
    if (op.kind === 'delete') cur.del.push(op.a);
    else cur.ins.push(op.b);
  }
  if (cur) groups.push(cur);

  const nearestPage = (list: Word[], i: number) => (list.length ? list[Math.min(Math.max(i, 0), list.length - 1)].page : 0);
  return groups.map((g, id) => {
    const ow = g.del.map((i) => oldWords[i]);
    const nw = g.ins.map((j) => newWords[j]);
    // Words joined over a short equal word appear on both sides: such a change is a replacement.
    const kind: ChangeKind = ow.length && nw.length ? 'replace' : ow.length ? 'delete' : 'insert';
    return {
      id,
      kind,
      pageOld: ow.length ? ow[0].page : nearestPage(oldWords, g.at.a),
      pageNew: nw.length ? nw[0].page : nearestPage(newWords, g.at.b),
      oldWords: ow,
      newWords: nw,
    };
  });
}

/** Short text of the words of a change, for the change list. */
export function excerpt(words: Word[], max = 60): string {
  const s = words.map((w) => w.text).join(' ');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---------------------------------------------------------------- page pairs

/** Pages shown side by side: an old page and a new page, or a page only one document has. */
export interface PagePair {
  old: number | null;
  new: number | null;
}

/**
 * Pair the pages of the two documents by the words they share, so that a page
 * inserted at the start does not make every later page compare against the
 * wrong one. Pages without shared words (scans, rewritten pages) are paired by
 * their position next to paired neighbours.
 */
export function pairPages(oldWords: Word[], newWords: Word[], oldCount: number, newCount: number): PagePair[] {
  const ops = wordDiff(oldWords, newWords);
  const votes = Array.from({ length: oldCount }, () => new Map<number, number>());
  for (const op of ops) {
    if (op.kind !== 'equal') continue;
    const m = votes[oldWords[op.a].page];
    const p = newWords[op.b].page;
    m.set(p, (m.get(p) ?? 0) + 1);
  }
  const match: (number | null)[] = votes.map((m) => {
    let best: number | null = null;
    let n = 0;
    for (const [p, c] of m) if (c > n || (c === n && best !== null && p < best)) [best, n] = [p, c];
    return best;
  });
  // A new page pairs with one old page only: the one that shares the most words with it.
  const owner = new Map<number, number>();
  for (let i = 0; i < oldCount; i++) {
    const p = match[i];
    if (p === null) continue;
    const j = owner.get(p);
    if (j === undefined) owner.set(p, i);
    else if (votes[i].get(p)! > votes[j].get(p)!) {
      match[j] = null;
      owner.set(p, i);
    } else match[i] = null;
  }
  const used = new Set(match.filter((p): p is number => p !== null));
  // Pages without a vote take the free page after their predecessor's partner, if it
  // comes before the partner of the next paired page.
  for (let i = 0; i < oldCount; i++) {
    if (match[i] !== null) continue;
    let k = i + 1;
    while (k < oldCount && match[k] === null) k++;
    const limit = k < oldCount ? match[k]! : newCount;
    const prev = i ? match[i - 1] : -1;
    const next = prev === null ? null : prev + 1;
    if (next !== null && next < limit && next < newCount && !used.has(next)) {
      match[i] = next;
      used.add(next);
    }
  }
  const pairs: PagePair[] = [];
  let lastNew = -1;
  for (let i = 0; i < oldCount; i++) {
    const p = match[i];
    if (p !== null) {
      for (let j = lastNew + 1; j < p; j++) if (!used.has(j)) pairs.push({ old: null, new: j });
      lastNew = Math.max(lastNew, p);
    }
    pairs.push({ old: i, new: p });
  }
  for (let j = lastNew + 1; j < newCount; j++) if (!used.has(j)) pairs.push({ old: null, new: j });
  return pairs;
}

// ---------------------------------------------------------------- pictures

export interface RasterDiff {
  /** Grid of cells, `cell` pixels square: 1 where the pictures differ. */
  cols: number;
  rows: number;
  cell: number;
  cells: Uint8Array;
  /** Areas that differ, as fractions (0–1) of the picture. */
  areas: Rect[];
}

/**
 * Compare two renderings of the same size (RGBA, on white) and find the areas that
 * differ. Single stray pixels (anti-aliasing) are ignored; nearby differences are
 * joined into one area.
 */
export function rasterDiff(a: Uint8ClampedArray | Uint8Array, b: Uint8ClampedArray | Uint8Array, width: number, height: number, opts: { cell?: number; threshold?: number; join?: number } = {}): RasterDiff {
  const cell = opts.cell ?? 4;
  const threshold = opts.threshold ?? 64;
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const counts = new Uint16Array(cols * rows);
  for (let y = 0; y < height; y++) {
    const row = (y / cell) | 0;
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const d = Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2]));
      if (d > threshold) counts[row * cols + ((x / cell) | 0)]++;
    }
  }
  const cells = new Uint8Array(cols * rows);
  for (let k = 0; k < cells.length; k++) cells[k] = counts[k] >= 2 ? 1 : 0;
  return { cols, rows, cell, cells, areas: cellAreas(cells, cols, rows, opts.join ?? 3) };
}

/** Bounding boxes of groups of set cells that lie within `join` cells of each other, as fractions. */
function cellAreas(cells: Uint8Array, cols: number, rows: number, join: number): Rect[] {
  const seen = new Uint8Array(cells.length);
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let start = 0; start < cells.length; start++) {
    if (!cells[start] || seen[start]) continue;
    const box = { x0: cols, y0: rows, x1: -1, y1: -1 };
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const k = stack.pop()!;
      const x = k % cols;
      const y = (k / cols) | 0;
      box.x0 = Math.min(box.x0, x);
      box.y0 = Math.min(box.y0, y);
      box.x1 = Math.max(box.x1, x);
      box.y1 = Math.max(box.y1, y);
      for (let yy = Math.max(0, y - join); yy <= Math.min(rows - 1, y + join); yy++) {
        for (let xx = Math.max(0, x - join); xx <= Math.min(cols - 1, x + join); xx++) {
          const n = yy * cols + xx;
          if (cells[n] && !seen[n]) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
    }
    boxes.push(box);
  }
  return boxes.map((b) => ({ x: b.x0 / cols, y: b.y0 / rows, w: (b.x1 + 1 - b.x0) / cols, h: (b.y1 + 1 - b.y0) / rows }));
}

/** A word's box as fractions of the page as displayed (see `toFraction`). */
export interface PlacedWord {
  text: string;
  box: Rect;
}

const touches = (r: Rect, area: Rect) => r.x < area.x + area.w && r.x + r.w > area.x && r.y < area.y + area.h && r.y + r.h > area.y;

/**
 * Whether a differing area shows a change the text diff does not already list: the
 * words in it are the same on both pages, so what changed is a picture, a line, a
 * colour or the look of the text. Where the words differ (changed or reflowed
 * text) the text changes cover it.
 */
export function appearanceOnly(area: Rect, oldWords: PlacedWord[], newWords: PlacedWord[]): boolean {
  // Words the area touches: a changed digit can differ in a few pixels only, off the word's centre.
  const inOld = oldWords.filter((w) => touches(w.box, area)).map((w) => w.text);
  const inNew = newWords.filter((w) => touches(w.box, area)).map((w) => w.text);
  return inOld.length === inNew.length && inOld.every((t, i) => t === inNew[i]);
}

/**
 * The two pages laid over each other: what only the old page has in red, what only
 * the new page has in blue, and what both have in black.
 */
export function overlayPixels(a: Uint8ClampedArray | Uint8Array, b: Uint8ClampedArray | Uint8Array, out: Uint8ClampedArray): void {
  for (let p = 0; p < out.length; p += 4) {
    const la = (a[p] * 3 + a[p + 1] * 6 + a[p + 2]) / 10;
    const lb = (b[p] * 3 + b[p + 1] * 6 + b[p + 2]) / 10;
    out[p] = lb;
    out[p + 1] = Math.min(la, lb);
    out[p + 2] = la;
    out[p + 3] = 255;
  }
}
