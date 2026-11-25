import { expect, it } from 'vitest';
import { classifyPath, pathPointsOf, vmlPath, decorateLines } from '../src/lib/office/art';
import type { PositionedLine } from '../src/lib/textLines';

const line = (text: string, size = 11, page = 0, y = 700, x = 20, w = 100): PositionedLine => ({ text, size, page, y, x, w });

it('turns raw path operators into user-space segments', () => {
  // A 100x50 rectangle drawn at (10, 20) with a 2x scale ctm [2,0,0,2,10,10].
  const segs = pathPointsOf([
    { op: 're', args: [5, 5, 50, 25] },
    { op: 'f', args: [] },
  ], [2, 0, 0, 2, 10, 10]);
  expect(segs).toEqual([{ kind: 'rect', x: 20, y: 20, w: 100, h: 50, pts: [] }]);
});

it('classifies paths as rect, line or poly', () => {
  expect(classifyPath([{ kind: 'rect', x: 0, y: 0, w: 30, h: 10, pts: [] }])).toBe('rect');
  expect(classifyPath([{ kind: 'M', pts: [{ x: 0, y: 0 }] }, { kind: 'L', pts: [{ x: 30, y: 0 }] }])).toBe('line');
  expect(classifyPath([
    { kind: 'M', pts: [{ x: 0, y: 0 }] },
    { kind: 'L', pts: [{ x: 30, y: 0 }] },
    { kind: 'L', pts: [{ x: 30, y: 10 }] },
    { kind: 'Z', pts: [] },
  ])).toBe('poly');
});

it('builds a VML path string for polylines', () => {
  const p = vmlPath([
    { kind: 'M', pts: [{ x: 0, y: 10 }] },
    { kind: 'L', pts: [{ x: 30, y: 10 }] },
    { kind: 'Z', pts: [] },
  ], { x: 0, y: 0, w: 30, h: 10 });
  expect(p).toBe('m0,0l30,0xe');
});

it('decorates lines with color and weight from the content objects they sit in', () => {
  const decorated = decorateLines(
    [line('Title in colour', 20, 0, 700, 40, 300), line('grey body', 11, 0, 640, 40, 480)],
    [
      { id: 0, kind: 'text', bbox: { x: 40, y: 690, w: 300, h: 24 }, text: 'Title in colour', fill: '#1a3c6e', fontName: 'ABCDEF+NotoSans-Bold' },
      { id: 1, kind: 'text', bbox: { x: 40, y: 630, w: 480, h: 14 }, text: 'grey body', fill: '#555555', fontName: 'NotoSans' },
    ] as never[],
  );
  expect(decorated[0]).toMatchObject({ color: '#1a3c6e', bold: true });
  expect(decorated[1]).toMatchObject({ color: '#555555', bold: false });
});

import { artFromPage } from '../src/lib/office/art';
import { PDFDocument, rgb } from '@cantoo/pdf-lib';
import * as content from '../src/lib/content/page';

it('keeps reliable shapes only: rectangles and lines, no freeform curves', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  page.drawRectangle({ x: 20, y: 100, width: 200, height: 40, color: rgb(0.2, 0.4, 0.3) });
  page.drawLine({ start: { x: 20, y: 60 }, end: { x: 200, y: 60 }, thickness: 1, color: rgb(0, 0, 0) });
  page.drawSvgPath('M 20 20 L 100 60 C 140 80 180 30 220 50', { borderColor: rgb(0, 0, 0), borderWidth: 1 });
  const pc = content.readPage(page);
  const art = await artFromPage(pc, page);
  expect(art.shapes.map((s) => s.kind)).toEqual(['rect', 'line']);
});

import { pngFromRgba } from '../src/lib/office/art';

it('encodes rendered page pixels as a PNG (4-channel input)', async () => {
  const w = 4;
  const h = 2;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (i * 37) % 256;
    rgba[i * 4 + 1] = 80;
    rgba[i * 4 + 2] = 160;
    rgba[i * 4 + 3] = 255;
  }
  const png = await pngFromRgba(rgba, w, h);
  expect(png.subarray(0, 8)).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  // colour type 6 (RGBA), width/height in the IHDR
  const view = new DataView(png.buffer, png.byteOffset);
  expect(view.getUint32(16)).toBe(w);
  expect(view.getUint32(20)).toBe(h);
  expect(png[25]).toBe(6);
});

it('leaves page-filling shapes out (hollow walls reconstruct as solid blocks)', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  // The plan's wall: a huge dark rectangle over most of the page.
  page.drawRectangle({ x: 10, y: 20, width: 280, height: 170, color: rgb(0.17, 0.35, 0.26) });
  // A small filled badge, which must survive.
  page.drawRectangle({ x: 20, y: 20, width: 12, height: 12, color: rgb(0.17, 0.35, 0.26) });
  const pc = content.readPage(page);
  const art = await artFromPage(pc, page);
  expect(art.shapes.map((s) => Math.round(s.rect.w * s.rect.h))).toEqual([144]);
});

import { drawingLike } from '../src/lib/office/art';

it('calls a page drawing-like when big shapes or many shapes dominate', () => {
  const pageArea = 595.28 * 841.89;
  const base = { clipped: false };
  const big = { ...base, id: 0, kind: 'path' as const, bbox: { x: 0, y: 0, w: 400, h: 300 } };
  const rule = { ...base, id: 0, kind: 'path' as const, bbox: { x: 40, y: 300, w: 480, h: 0.5 } };
  const text = { ...base, id: 0, kind: 'text' as const, bbox: { x: 40, y: 500, w: 200, h: 12 } };
  expect(drawingLike([big, rule, text, text, text], pageArea)).toBe(true);
  expect(drawingLike([rule, text, text, text, text, text], pageArea)).toBe(false);
});
