import { expect, it } from 'vitest';
import { fillTables } from '../src/lib/office/tables';
import type { Table } from '../src/lib/ocr/types';

const table: Table = {
  box: { x0: 0, y0: 0, x1: 100, y1: 40 },
  rows: [0, 20, 40],
  cols: [0, 50, 100],
  cells: [],
};

it('fills the grid from lines mapped into image space, y flipped', () => {
  // scale 2, page height 300: image y = (300 - userY) * 2 → userY 285 lands in image row band [20, 40).
  const hit = fillTables(
    [
      { x: 20, y: 285, text: 'left cell' },
      { x: 30, y: 287, text: 'right cell' },
      { x: 20, y: 250, text: 'outside' },
    ],
    [table],
    2,
    300,
  );
  expect(hit).toHaveLength(1);
  expect(hit[0].rows).toEqual([['', ''], ['left cell', 'right cell']]);
  expect(hit[0].y).toBe(300);
});

it('drops tables no line falls into', () => {
  const second: Table = { box: { x0: 0, y0: 200, x1: 100, y1: 240 }, rows: [200, 240], cols: [0, 100], cells: [] };
  // userY 190 maps to image y (300-190)*2 = 220, inside the second table's band.
  const hit = fillTables([{ x: 20, y: 190, text: 'deep in second' }], [table, second], 2, 300);
  expect(hit).toHaveLength(1);
  expect(hit[0].rows).toEqual([['deep in second']]);
  expect(hit[0].y).toBe(200);
});

import { xlsxFromSheets } from '../src/lib/office/xlsxWrite';
import { xlsxSheets } from '../src/lib/office/xlsxRead';

it('round-trips sheets through our own writer and reader', async () => {
  const sheets = [
    { name: 'Prices', rows: [['Item', 'Price'], ['Hammer', '2.5'], ['Net 1,5', '1,5']] },
    { name: 'A very long sheet name that exceeds the limit of thirty one', rows: [['x']] },
  ];
  const read = await xlsxSheets(xlsxFromSheets(sheets));
  expect(read.map((s) => s.name)).toEqual(['Prices', 'A very long sheet name that exc']);
  expect(read[0].rows).toEqual(sheets[0].rows);
});

it('reports where each table sits on the page', () => {
  const t: Table = { box: { x0: 0, y0: 20, x1: 100, y1: 40 }, rows: [0, 20, 40], cols: [10, 60, 110], cells: [] };
  const hit = fillTables([{ x: 15, y: 285, text: 'left' }], [t], 2, 300);
  expect(hit[0].x).toBe(5);
  expect(hit[0].w).toBe(50);
  expect(hit[0].y).toBe(290);
});
