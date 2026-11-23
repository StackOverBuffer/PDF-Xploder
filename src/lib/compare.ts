/**
 * Compare: the pure core behind "Compare documents" (docs/superpowers/specs/2026-11-23-compare-documents-design.md).
 * Word-level text diff over positioned runs, and a luminance-grid raster diff over pixel
 * buffers. DOM-free on purpose: the dialog feeds already-extracted data in and gets plain
 * results back, so everything here unit-tests without pdf.js or a canvas.
 */
import type { TextRun } from './pdfjs';
import type { Rect } from './types';

export interface Word {
  text: string;
  rect: Rect;
}

export type DiffOp = { type: 'equal' | 'insert' | 'delete'; words: Word[] };

/** Split runs into words; a multi-word run's box is divided across its words by character count. */
export function wordsOf(runs: TextRun[]): Word[] {
  const out: Word[] = [];
  for (const run of runs) {
    const parts = run.str.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (parts.length === 1) {
      out.push({ text: parts[0], rect: { ...run.rect } });
      continue;
    }
    const chars = parts.reduce((n, p) => n + p.length, 0);
    let x = run.rect.x;
    for (const p of parts) {
      const w = run.rect.w * (p.length / chars);
      out.push({ text: p, rect: { x, y: run.rect.y, w, h: run.rect.h } });
      x += w;
    }
  }
  return out;
}

/**
 * Longest-common-subsequence diff over words, order preserved. Consecutive words of the
 * same kind merge into one op. Case and punctuation take part: "Net" differs from "net".
 */
export function diffWords(a: Word[], b: Word[]): { ops: DiffOp[] } {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = length of the common subsequence of a[i..] and b[j..]
  const dp: Int32Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const next = dp[i + 1];
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i].text === b[j].text ? next[j + 1] + 1 : Math.max(next[j], row[j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  const add = (type: DiffOp['type'], w: Word) => {
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.words.push(w);
    else ops.push({ type, words: [w] });
  };
  while (i < n && j < m) {
    if (a[i].text === b[j].text) {
      add('equal', a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      add('delete', a[i]);
      i++;
    } else {
      add('insert', b[j]);
      j++;
    }
  }
  while (i < n) add('delete', a[i++]);
  while (j < m) add('insert', b[j++]);
  return { ops };
}

export interface TextChange {
  kind: 'insert' | 'delete' | 'replace';
  /** Words of the left page (delete/replace). */
  left: Word[];
  /** Words of the right page (insert/replace). */
  right: Word[];
  /** Up to ~60 characters of neighbouring equal text, when there is any. */
  context: string;
}

/** A pathological page would make the LCS table enormous; such a page reports as one replace. */
const MAX_TOKENS = 3000;

/** Word-level changes between two pages' runs, merged, with a little context each. */
export function textChanges(left: TextRun[], right: TextRun[]): TextChange[] {
  const lw = wordsOf(left);
  const rw = wordsOf(right);
  if (lw.length > MAX_TOKENS || rw.length > MAX_TOKENS) {
    return [{ kind: 'replace', left: lw, right: rw, context: '' }];
  }
  // Merge the op stream into blocks of equal text and edits, then describe each edit.
  type Block = { type: 'equal'; words: Word[] } | { type: 'edit'; left: Word[]; right: Word[] };
  const blocks: Block[] = [];
  for (const op of diffWords(lw, rw).ops) {
    const last = blocks[blocks.length - 1];
    if (op.type === 'equal') {
      if (last?.type === 'equal') last.words.push(...op.words);
      else blocks.push({ type: 'equal', words: [...op.words] });
    } else if (last?.type === 'edit') {
      (op.type === 'delete' ? last.left : last.right).push(...op.words);
    } else {
      blocks.push({ type: 'edit', left: op.type === 'delete' ? [...op.words] : [], right: op.type === 'insert' ? [...op.words] : [] });
    }
  }
  const changes: TextChange[] = [];
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    if (b.type === 'equal') continue;
    const around = (i: number, slice: (w: Word[]) => Word[]) =>
      blocks[i]?.type === 'equal' ? slice((blocks[i] as { words: Word[] }).words) : [];
    const context = [...around(k - 1, (w) => w.slice(-6)), ...around(k + 1, (w) => w.slice(0, 6))]
      .map((w) => w.text)
      .join(' ')
      .slice(0, 60);
    changes.push({
      kind: b.left.length && b.right.length ? 'replace' : b.left.length ? 'delete' : 'insert',
      left: b.left,
      right: b.right,
      context,
    });
  }
  return changes;
}

// ---------------------------------------------------------------- raster differences

export interface GridSize {
  cols: number;
  rows: number;
}

/** Mean luminance (0-255) per cell of a cell×cell grid over an RGBA bitmap; edge cells cover the rest. */
export function luminanceGrid(data: Uint8ClampedArray | Uint8Array, width: number, height: number, cell: number): Float32Array {
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const sums = new Float64Array(cols * rows);
  const counts = new Int32Array(cols * rows);
  for (let y = 0; y < height; y++) {
    const r = Math.floor(y / cell);
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const k = r * cols + Math.floor(x / cell);
      sums[k] += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      counts[k]++;
    }
  }
  const out = new Float32Array(cols * rows);
  for (let k = 0; k < out.length; k++) out[k] = counts[k] ? sums[k] / counts[k] : 0;
  return out;
}

/** Cells whose mean luminance differs by more than `threshold` (0-255). */
export function changedCells(ga: Float32Array, gb: Float32Array, threshold: number): boolean[] {
  const out: boolean[] = [];
  for (let k = 0; k < ga.length; k++) out.push(Math.abs(ga[k] - (gb[k] ?? 0)) > threshold);
  return out;
}

/** Merge flagged cells into rectangles in cell units: runs per row, then rows with the same run stacked. */
export function cellRects(flags: boolean[], g: GridSize): { col: number; row: number; cols: number; rows: number }[] {
  const runs: { col: number; row: number; cols: number }[] = [];
  for (let row = 0; row < g.rows; row++) {
    let col = -1;
    for (let c = 0; c <= g.cols; c++) {
      const on = c < g.cols && flags[row * g.cols + c];
      if (on && col < 0) col = c;
      else if (!on && col >= 0) {
        runs.push({ col, row, cols: c - col });
        col = -1;
      }
    }
  }
  const out: { col: number; row: number; cols: number; rows: number }[] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && last.col === r.col && last.cols === r.cols && last.row + last.rows === r.row) last.rows++;
    else out.push({ col: r.col, row: r.row, cols: r.cols, rows: 1 });
  }
  return out;
}

/** A cell rectangle in canvas pixels back to user space (the canvas's y grows downwards). */
export function userRect(r: { col: number; row: number; cols: number; rows: number }, cell: number, scale: number, pageHeight: number): Rect {
  return {
    x: (r.col * cell) / scale,
    y: pageHeight - ((r.row + r.rows) * cell) / scale,
    w: (r.cols * cell) / scale,
    h: (r.rows * cell) / scale,
  };
}
