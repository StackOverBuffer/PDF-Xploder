import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, StandardFonts, decodePDFRawStream, degrees } from '@cantoo/pdf-lib';
import * as org from '../src/lib/organize';
import { apply } from '../src/lib/content/matrix';
import { pdfToView, viewToPdf } from '../src/lib/geometry';
import { geomOf } from '../src/lib/pdfOps';
import { normAngle, straightenAngle, turnedSize } from '../src/lib/turn';
import type { Annotation } from '../src/lib/types';

async function page(width = 200, height = 300, rotation = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([width, height]);
  p.drawText('Hello', { x: 20, y: 250, size: 12, font });
  if (rotation) p.setRotation(degrees(rotation));
  return doc.save();
}

async function content(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const p = doc.getPage(0);
  const c = p.node.Contents();
  const refs = c instanceof PDFArray ? c.asArray() : [p.node.get(PDFName.of('Contents'))];
  return refs.map((r) => {
    const s = doc.context.lookup(r as PDFRef);
    return s instanceof PDFRawStream ? new TextDecoder().decode(decodePDFRawStream(s).decode()) : '';
  }).join('\n');
}

const close = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

describe('turning page content by any angle', () => {
  it('turns clockwise about the centre of the page', () => {
    const { m, box } = org.turnTransform({ view: [0, 0, 200, 300], rotation: 0 }, 90, 'keep');
    // The centre stays put…
    const c = apply(m, 100, 150);
    close(c.x, 100);
    close(c.y, 150);
    // …and a point to its right moves below it (clockwise on screen, where y runs down).
    const p = apply(m, 150, 150);
    close(p.x, 100);
    close(p.y, 100);
    expect(box).toEqual({ x: 0, y: 0, w: 200, h: 300 });
  });

  it('turns clockwise as displayed on a page with a page rotation', () => {
    const g = { view: [0, 0, 200, 300] as [number, number, number, number], rotation: 90 };
    const { m } = org.turnTransform(g, 10, 'keep');
    // A point right of the centre on screen moves down on screen (and a little left).
    const centre = pdfToView(g, { x: 100, y: 150 });
    const right = viewToPdf(g, { x: centre.x + 50, y: centre.y });
    const moved = apply(m, right.x, right.y);
    const after = pdfToView(g, moved);
    close(after.x, centre.x + 50 * Math.cos(Math.PI / 18));
    close(after.y, centre.y + 50 * Math.sin(Math.PI / 18));
  });

  it('grows the page or shrinks the content to hold the turned page', () => {
    const g = { view: [0, 0, 200, 300] as [number, number, number, number], rotation: 0 };
    const grow = org.turnTransform(g, 30, 'grow');
    const s = turnedSize(200, 300, 30);
    close(grow.box.w, s.width);
    close(grow.box.h, s.height);
    close(grow.box.x + grow.box.w / 2, 100);
    close(grow.box.y + grow.box.h / 2, 150);
    const shrink = org.turnTransform(g, 30, 'shrink');
    expect(shrink.box).toEqual({ x: 0, y: 0, w: 200, h: 300 });
    // Every corner of the turned page lies within the page.
    for (const [x, y] of [[0, 0], [200, 0], [0, 300], [200, 300]]) {
      const p = apply(shrink.m, x, y);
      expect(p.x).toBeGreaterThanOrEqual(-1e-6);
      expect(p.x).toBeLessThanOrEqual(200 + 1e-6);
      expect(p.y).toBeGreaterThanOrEqual(-1e-6);
      expect(p.y).toBeLessThanOrEqual(300 + 1e-6);
    }
  });

  it('wraps the page content in the turn and keeps the page rotation', async () => {
    const res = await org.turnPages(await page(200, 300, 90), [0], 2.5, 'keep');
    const doc = await PDFDocument.load(res.bytes);
    const p = doc.getPage(0);
    expect(p.getRotation().angle).toBe(90);
    expect(p.getMediaBox()).toEqual({ x: 0, y: 0, width: 200, height: 300 });
    const text = await content(res.bytes);
    expect(text).toMatch(/^q\n[-\d. ]+ cm/);
    expect(text.trim().endsWith('Q')).toBe(true);
    expect(text).toMatch(/Tj/);
    expect(res.transforms[0]?.turned).toBe(true);
  });

  it('leaves the document alone for a full turn', async () => {
    const bytes = await page();
    const res = await org.turnPages(bytes, [0], 360, 'keep');
    expect(res.bytes).toBe(bytes);
    expect(res.transforms).toEqual([null]);
  });

  it('enlarges the page box when asked to', async () => {
    const res = await org.turnPages(await page(), [0], 45, 'grow');
    const doc = await PDFDocument.load(res.bytes);
    const g = geomOf(doc.getPage(0));
    const s = turnedSize(200, 300, 45);
    close(g.view[2] - g.view[0], s.width);
    close(g.view[3] - g.view[1], s.height);
  });

  it('moves comments and fields with the content and keeps their size', async () => {
    const doc = await PDFDocument.load(await page());
    const link = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [150, 140, 170, 160] });
    doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(link)]));
    const res = await org.turnPages(await doc.save(), [0], 90, 'keep');
    const out = await PDFDocument.load(res.bytes);
    const annots = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
    const rect = annots.lookup(0, PDFDict).lookup(PDFName.of('Rect'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    // Its centre (160, 150) turned a quarter clockwise about (100, 150): (100, 90); still 20 × 20.
    [90, 80, 110, 100].forEach((v, k) => close(rect[k], v));

    const note = { id: 'a', type: 'square', rect: { x: 150, y: 140, w: 40, h: 20 } } as unknown as Annotation;
    const moved = org.transformAnnotation(note, res.transforms[0]!) as unknown as { rect: { x: number; y: number; w: number; h: number } };
    close(moved.rect.w, 40);
    close(moved.rect.h, 20);
    close(moved.rect.x + 20, 100);
    close(moved.rect.y + 10, 80);

    // Ink turns point by point: its box grows to hold the turned points instead of only moving.
    const t = org.turnTransform(geomOf(out.getPage(0)), 30, 'keep');
    const ink = { id: 'b', type: 'ink', rect: { x: 50, y: 100, w: 100, h: 2 }, paths: [[{ x: 50, y: 101 }, { x: 150, y: 101 }]], width: 1 } as unknown as Annotation;
    const turned = org.transformAnnotation(ink, { m: t.m, rot: 0, turned: true }) as unknown as { rect: { x: number; y: number; w: number; h: number }; paths: { x: number; y: number }[][] };
    for (const p of turned.paths[0]) {
      expect(p.x).toBeGreaterThanOrEqual(turned.rect.x - 1e-6);
      expect(p.x).toBeLessThanOrEqual(turned.rect.x + turned.rect.w + 1e-6);
      expect(p.y).toBeGreaterThanOrEqual(turned.rect.y - 1e-6);
      expect(p.y).toBeLessThanOrEqual(turned.rect.y + turned.rect.h + 1e-6);
    }
  });
});

describe('links on turned pages', () => {
  it('turn their area with the text they lie over', async () => {
    const doc = await PDFDocument.load(await page());
    const link = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 245, 120, 262] });
    doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(link)]));
    const res = await org.turnPages(await doc.save(), [0], 10, 'keep');
    const out = await PDFDocument.load(res.bytes);
    const d = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).lookup(0, PDFDict);
    const nums = (k: string) => d.lookup(PDFName.of(k), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    const m = res.transforms[0]!.m;
    const corners = [[20, 262], [120, 262], [20, 245], [120, 245]].map(([x, y]) => apply(m, x, y));
    const q = nums('QuadPoints');
    corners.forEach((c, k) => {
      close(q[2 * k], c.x);
      close(q[2 * k + 1], c.y);
    });
    // The box holds the turned corners, so readers without quadrilaterals still cover the text.
    const [x0, y0, x1, y1] = nums('Rect');
    for (const c of corners) {
      expect(c.x).toBeGreaterThanOrEqual(x0 - 1e-6);
      expect(c.x).toBeLessThanOrEqual(x1 + 1e-6);
      expect(c.y).toBeGreaterThanOrEqual(y0 - 1e-6);
      expect(c.y).toBeLessThanOrEqual(y1 + 1e-6);
    }
  });
});

describe('angle helpers', () => {
  it('normalises angles', () => {
    expect(normAngle(370)).toBe(10);
    expect(normAngle(-190)).toBe(170);
    expect(normAngle(180)).toBe(180);
    expect(normAngle(-180)).toBe(180);
    expect(normAngle(1.23456)).toBe(1.23);
  });

  it('straightens a drawn line to the nearest axis', () => {
    // Running down to the right by 5°: turn 5° counter-clockwise.
    const r = (d: number) => (d * Math.PI) / 180;
    expect(straightenAngle({ x: 0, y: 0 }, { x: 100 * Math.cos(r(5)), y: 100 * Math.sin(r(5)) })).toBeCloseTo(-5, 6);
    // Drawn right to left, the same line.
    expect(straightenAngle({ x: 100 * Math.cos(r(5)), y: 100 * Math.sin(r(5)) }, { x: 0, y: 0 })).toBeCloseTo(-5, 6);
    // Nearly upright, leaning right at the top by 3°: turn 3° counter-clockwise.
    expect(straightenAngle({ x: 0, y: 100 }, { x: 100 * Math.sin(r(3)), y: 100 - 100 * Math.cos(r(3)) })).toBeCloseTo(-3, 6);
    expect(straightenAngle({ x: 0, y: 0 }, { x: 3, y: 3 })).toBeNull();
    expect(straightenAngle({ x: 0, y: 0 }, { x: 100, y: 0 })).toBe(0);
  });
});
