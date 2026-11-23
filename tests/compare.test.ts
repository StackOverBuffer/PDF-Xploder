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
