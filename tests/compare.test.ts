import { describe, expect, it } from 'vitest';
import { diffWords, wordsOf, type Word } from '../src/lib/compare';
import type { TextRun } from '../src/lib/pdfjs';

const run = (str: string, x = 0): TextRun => ({ str, rect: { x, y: 700, w: str.length * 5, h: 12 } });
const word = (text: string): Word => ({ text, rect: { x: 0, y: 0, w: 1, h: 1 } });

it('splits runs into words with boxes beside each other', () => {
  const ws = wordsOf([run('Hello wide world', 10)]);
  expect(ws.map((w) => w.text)).toEqual(['Hello', 'wide', 'world']);
  expect(ws[1].rect.x).toBeCloseTo(ws[0].rect.x + ws[0].rect.w, 5);
  expect(ws[0].rect.y).toBe(700);
});

it('keeps a single-word run box and drops whitespace-only runs', () => {
  expect(wordsOf([run('alone', 3)]).map((w) => w.rect)).toEqual([{ x: 3, y: 700, w: 25, h: 12 }]);
  expect(wordsOf([run('   ')])).toEqual([]);
});

it('finds everything equal when the words match', () => {
  const w = wordsOf([run('a b c')]);
  expect(diffWords(w, [...w]).ops.every((o) => o.type === 'equal')).toBe(true);
});

it('orders equal, insert and equal for an added word', () => {
  const { ops } = diffWords(wordsOf([run('a b')]), wordsOf([run('a x b')]));
  expect(ops.map((o) => o.type)).toEqual(['equal', 'insert', 'equal']);
  expect(ops[1].words.map((w) => w.text)).toEqual(['x']);
});

it('reports a removed word from the left side', () => {
  const { ops } = diffWords(wordsOf([run('a b c')]), wordsOf([run('a c')]));
  expect(ops.map((o) => o.type)).toEqual(['equal', 'delete', 'equal']);
  expect(ops[1].words.map((w) => w.text)).toEqual(['b']);
});

it('treats case and punctuation as part of the word', () => {
  expect(diffWords(wordsOf([run('Net')]), wordsOf([run('net')])).ops.some((o) => o.type !== 'equal')).toBe(true);
  expect(diffWords(wordsOf([run('end.')]), wordsOf([run('end')])).ops.some((o) => o.type !== 'equal')).toBe(true);
});

import { textChanges } from '../src/lib/compare';

it('returns no changes for identical or whitespace-only-different text', () => {
  expect(textChanges([run('a b c')], [run('a  b   c')])).toEqual([]);
});

it('returns no changes when both pages have no text', () => {
  expect(textChanges([], [])).toEqual([]);
});

it('merges neighbouring edits into one replace and keeps context', () => {
  const cs = textChanges([run('The price is net 30 days EUR.')], [run('The price is net 45 days EUR.')]);
  expect(cs).toHaveLength(1);
  expect(cs[0].kind).toBe('replace');
  expect(cs[0].left.map((w) => w.text)).toEqual(['30']);
  expect(cs[0].right.map((w) => w.text)).toEqual(['45']);
  expect(cs[0].context).toContain('price');
  expect(cs[0].context).toContain('days');
});

it('reports an insert when the left page has no text', () => {
  const cs = textChanges([], [run('only here')]);
  expect(cs.map((c) => c.kind)).toEqual(['insert']);
  expect(cs[0].left).toEqual([]);
});

it('falls back to one whole-page replace beyond the token cap', () => {
  // 1501 two-word runs per side = 3002 tokens, past MAX_TOKENS = 3000.
  const left: TextRun[] = Array.from({ length: 1501 }, (_, i) => run(`a${i} b${i}`));
  const right: TextRun[] = Array.from({ length: 1501 }, (_, i) => run(`c${i} d${i}`));
  const changed = textChanges(left, right);
  expect(changed).toHaveLength(1);
  expect(changed[0].kind).toBe('replace');
  expect(changed[0].left).toHaveLength(3002);
  expect(changed[0].right).toHaveLength(3002);
});

import { changedCells, cellRects, luminanceGrid, userRect, type GridSize } from '../src/lib/compare';

const bitmap = (w: number, h: number, grey: (x: number, y: number) => number): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = grey(x, y), i = (y * w + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  return data;
};

it('finds no changed cells for identical bitmaps', () => {
  const d = bitmap(16, 16, () => 200);
  expect(changedCells(luminanceGrid(d, 16, 16, 8), luminanceGrid(d, 16, 16, 8), 8).some(Boolean)).toBe(false);
});

it('flags every cell when one side is uniformly darker', () => {
  const ga = luminanceGrid(bitmap(16, 16, () => 200), 16, 16, 8);
  const gb = luminanceGrid(bitmap(16, 16, () => 100), 16, 16, 8);
  expect(changedCells(ga, gb, 8).every(Boolean)).toBe(true);
});

it('flags only the cells of the changed corner', () => {
  const ga = luminanceGrid(bitmap(16, 16, () => 200), 16, 16, 8);
  const gb = luminanceGrid(bitmap(16, 16, (x, y) => (x < 8 && y < 8 ? 0 : 200)), 16, 16, 8);
  const flags = changedCells(ga, gb, 8);
  expect(flags.filter(Boolean)).toHaveLength(1);
  expect(cellRects(flags, { cols: 2, rows: 2 })).toEqual([{ col: 0, row: 0, cols: 1, rows: 1 }]);
});

it('merges runs of changed cells into one rectangle', () => {
  const g: GridSize = { cols: 3, rows: 2 };
  const flags = [false, true, true, false, true, true];
  expect(cellRects(flags, g)).toEqual([{ col: 1, row: 0, cols: 2, rows: 2 }]);
});

it('maps a cell rectangle to user space with y flipped', () => {
  expect(userRect({ col: 0, row: 0, cols: 1, rows: 1 }, 8, 2, 300)).toEqual({ x: 0, y: 296, w: 4, h: 4 });
});
