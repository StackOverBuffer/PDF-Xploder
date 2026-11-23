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
