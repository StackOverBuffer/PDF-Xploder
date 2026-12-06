import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, StandardFonts, degrees } from '@cantoo/pdf-lib';
import * as ops from '../src/lib/pdfOps';
import * as org from '../src/lib/organize';
import { divideParts, findGutter, partIndexOf, partRects, type DivideOptions } from '../src/lib/divide';
import { viewSize } from '../src/lib/geometry';

const HALVES: DivideOptions = { mode: 'leftRight', columns: 2, rows: 1, rtl: false };
const N = PDFName.of;

const boxOf = (doc: PDFDocument, i: number, key: string) => {
  const arr = doc.getPage(i).node.lookup(N(key)) as PDFArray | undefined;
  return arr?.asArray().map((v) => Math.round((v as PDFNumber).asNumber() * 100) / 100);
};

/** A landscape spread: "LEFT" on the left half, "RIGHT" on the right half. */
async function spread(o: { rotate?: number; origin?: [number, number]; annots?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const [ox, oy] = o.origin ?? [0, 0];
  const page = doc.addPage([800, 500]);
  page.setMediaBox(ox, oy, 800, 500);
  page.drawText('LEFT', { x: ox + 100, y: oy + 250, size: 20, font });
  page.drawText('RIGHT', { x: ox + 500, y: oy + 250, size: 20, font });
  if (o.rotate) page.setRotation(degrees(o.rotate));
  if (o.annots) {
    const form = doc.getForm();
    const field = form.createTextField('name');
    field.addToPage(page, { x: ox + 600, y: oy + 100, width: 100, height: 20 });
    const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [ox + 50, oy + 50, ox + 150, oy + 70], P: page.ref }));
    page.node.Annots()!.push(link);
  }
  doc.addPage([300, 300]);
  return doc.save();
}

describe('part geometry', () => {
  it('cuts halves, grids and right-to-left order in view space', () => {
    expect(partRects(800, 500, HALVES)).toEqual([
      { left: 0, top: 0, width: 400, height: 500 },
      { left: 400, top: 0, width: 400, height: 500 },
    ]);
    expect(partRects(800, 500, { ...HALVES, rtl: true }).map((r) => r.left)).toEqual([400, 0]);
    expect(partRects(800, 500, { ...HALVES, mode: 'topBottom' }).map((r) => [r.top, r.height])).toEqual([[0, 250], [250, 250]]);
    const grid = partRects(300, 200, { mode: 'grid', columns: 3, rows: 2, rtl: false });
    expect(grid).toHaveLength(6);
    expect(grid.map((r) => [r.left, r.top])).toEqual([[0, 0], [100, 0], [200, 0], [0, 100], [100, 100], [200, 100]]);
    expect(partRects(800, 500, HALVES, 0.45)[0].width).toBeCloseTo(360);
    // A "gutter" at the very edge is not believed.
    expect(partRects(800, 500, HALVES, 0.01)[0].width).toBe(400);
  });

  it('maps parts to user space for rotated pages and offset media boxes', () => {
    // Upright, origin (100, 50): the left half as displayed is the left half in user space.
    expect(divideParts({ view: [100, 50, 900, 550], rotation: 0 }, HALVES)).toEqual([
      { x: 100, y: 50, w: 400, h: 500 },
      { x: 500, y: 50, w: 400, h: 500 },
    ]);
    // /Rotate 90: a 500 × 800 media box shows as 800 × 500; the left half as displayed is
    // the bottom of user space (y from 0 to 400 is x from 0 to 400 on screen).
    const g = { view: [0, 0, 500, 800] as [number, number, number, number], rotation: 90 };
    expect(viewSize(g)).toEqual({ width: 800, height: 500 });
    expect(divideParts(g, HALVES)).toEqual([
      { x: 0, y: 0, w: 500, h: 400 },
      { x: 0, y: 400, w: 500, h: 400 },
    ]);
  });

  it('finds the part of a point, or the nearest one', () => {
    const parts = [{ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 100, h: 100 }];
    expect(partIndexOf(parts, { x: 150, y: 50 })).toBe(1);
    expect(partIndexOf(parts, { x: 20, y: 50 })).toBe(0);
    expect(partIndexOf(parts, { x: 400, y: -30 })).toBe(1);
  });
});

describe('gutter detection', () => {
  /** A grey raster with "text lines" (alternating dark and light rows) in the given column ranges. */
  function raster(width: number, height: number, text: [number, number][], shade?: [number, number], words = false) {
    const px = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let v = 250;
        if (text.some(([a, b]) => x >= a && x < b) && y % 6 < 2 && y > 10 && y < height - 10 && (!words || x % 12 < 9)) v = 30;
        if (shade && x >= shade[0] && x < shade[1]) v = 120;
        px.set([v, v, v, 255], (y * width + x) * 4);
      }
    }
    return px;
  }

  it('finds a blank gutter off the middle', () => {
    const f = findGutter(raster(400, 300, [[20, 170], [200, 380]]), 400, 300);
    expect(f).not.toBeNull();
    expect(f! * 400).toBeGreaterThan(178);
    expect(f! * 400).toBeLessThan(192);
  });

  it('finds the smooth shadow of a binding', () => {
    const f = findGutter(raster(400, 300, [[20, 220], [230, 380]], [220, 230]), 400, 300);
    expect(f! * 400).toBeGreaterThan(220);
    expect(f! * 400).toBeLessThan(231);
  });

  it('is not fooled by the gaps between words lined up in columns', () => {
    const f = findGutter(raster(400, 300, [[20, 168], [204, 380]], undefined, true), 400, 300);
    expect(f! * 400).toBeGreaterThan(170);
    expect(f! * 400).toBeLessThan(200);
  });

  it('gives up on a blank page or text running across the middle', () => {
    expect(findGutter(raster(400, 300, []), 400, 300)).toBeNull();
    expect(findGutter(raster(400, 300, [[20, 380]]), 400, 300)).toBeNull();
  });
});

describe('dividing pages', () => {
  it('turns a spread into two pages showing its halves, leaving other pages alone', async () => {
    const res = await org.dividePages(await spread(), [0], HALVES);
    const doc = await PDFDocument.load(res.bytes);
    expect(doc.getPageCount()).toBe(3);
    expect(boxOf(doc, 0, 'CropBox')).toEqual([0, 0, 400, 500]);
    expect(boxOf(doc, 0, 'MediaBox')).toEqual([0, 0, 400, 500]);
    expect(boxOf(doc, 1, 'CropBox')).toEqual([400, 0, 800, 500]);
    expect(doc.getPage(2).getWidth()).toBe(300);
    expect(res.parts[0]).toHaveLength(2);
    expect(res.parts[1]).toBeNull();
    // The parts share the page's resources (images and fonts are not stored twice), but
    // each has content streams of its own, so an edit to one part stays on that part.
    expect(String(doc.getPage(0).node.get(N('Resources')))).toBe(String(doc.getPage(1).node.get(N('Resources'))));
    expect(String(doc.getPage(0).node.get(N('Contents')))).not.toBe(String(doc.getPage(1).node.get(N('Contents'))));
  });

  it('keeps an edit to one part off the other parts', async () => {
    const marked = await org.addWatermarkMark(await spread(), { text: 'DRAFT', fontSize: 40, color: '#ff0000', opacity: 0.3, angle: 45, pages: 'all' });
    const divided = (await org.dividePages(marked, [0], HALVES)).bytes;
    const left = await org.removePageMarks(divided, ['Watermark'], [0]);
    expect(left.removed).toBe(1);
    // The right part still has its watermark.
    expect((await org.removePageMarks(left.bytes, ['Watermark'], [1])).removed).toBe(1);
  });

  it('places the cut at a detected gutter and orders right to left', async () => {
    const res = await org.dividePages(await spread(), [0], { ...HALVES, rtl: true }, { 0: 0.6 });
    const doc = await PDFDocument.load(res.bytes);
    expect(boxOf(doc, 0, 'CropBox')).toEqual([480, 0, 800, 500]);
    expect(boxOf(doc, 1, 'CropBox')).toEqual([0, 0, 480, 500]);
  });

  it('respects /Rotate 90 and keeps the rotation on every part', async () => {
    const res = await org.dividePages(await spread({ rotate: 90 }), [0], HALVES);
    const doc = await PDFDocument.load(res.bytes);
    // Shown as 500 × 800, the displayed left half is the bottom of user space (y 0..250).
    for (const i of [0, 1]) expect(doc.getPage(i).getRotation().angle).toBe(90);
    expect(boxOf(doc, 0, 'CropBox')).toEqual([0, 0, 800, 250]);
    expect(boxOf(doc, 1, 'CropBox')).toEqual([0, 250, 800, 500]);
    expect(viewSize(ops.geomOf(doc.getPage(0)))).toEqual({ width: 250, height: 800 });
  });

  it('respects a media box that does not start at the origin', async () => {
    const res = await org.dividePages(await spread({ origin: [100, 40] }), [0], { mode: 'grid', columns: 2, rows: 2, rtl: false });
    const doc = await PDFDocument.load(res.bytes);
    expect(doc.getPageCount()).toBe(5);
    expect([0, 1, 2, 3].map((i) => boxOf(doc, i, 'CropBox'))).toEqual([
      [100, 290, 500, 540], [500, 290, 900, 540], [100, 40, 500, 290], [500, 40, 900, 290],
    ]);
  });

  it('moves annotations and form widgets to the part holding their centre', async () => {
    const res = await org.dividePages(await spread({ annots: true }), [0], HALVES);
    const doc = await PDFDocument.load(res.bytes);
    const kinds = (i: number) => (doc.getPage(i).node.Annots()?.asArray() ?? []).map((r) => {
      const d = doc.context.lookup(r) as PDFDict;
      expect(d.get(N('P'))).toBe(doc.getPage(i).ref);
      return d.get(N('Subtype'))!.toString();
    });
    expect(kinds(0)).toEqual(['/Link']);
    expect(kinds(1)).toEqual(['/Widget']);
    // Moved, not copied: still one field, with its name.
    const fields = doc.getForm().getFields();
    expect(fields.map((f) => f.getName())).toEqual(['name']);
    expect(fields[0].acroField.getWidgets()).toHaveLength(1);
  });

  it('refuses nonsense', async () => {
    const bytes = await spread();
    await expect(org.dividePages(bytes, [0], { mode: 'grid', columns: 1, rows: 1, rtl: false })).rejects.toThrow('at least two');
    const small = await PDFDocument.create();
    small.addPage([150, 150]);
    await expect(org.dividePages(await small.save(), [0], { mode: 'grid', columns: 20, rows: 2, rtl: false })).rejects.toThrow('too small');
  });
});
