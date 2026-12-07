/**
 * Copy text from an area: the pure helpers, and in node a scanned page drawn
 * with pdf.js (only the area under the box) and recognised by tesseract.js.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PDFDocument, degrees } from '@cantoo/pdf-lib';
import { draw, encodePng, hasCanvas } from './ocrHelpers';
import { createEngine, type OcrEngine } from '../src/lib/ocr/engine';
import { areaLangs, areaPixels, areaScale, areaSelection, padArea, renderArea, type AreaCanvas } from '../src/lib/ocr/areaText';
import type { OcrPage } from '../src/lib/ocr/types';

describe('area OCR helpers', () => {
  it('draws at 300 dpi, but caps the size of large areas', () => {
    expect(areaScale({ left: 0, top: 0, width: 200, height: 40 })).toBeCloseTo(300 / 72);
    const k = areaScale({ left: 0, top: 0, width: 2000, height: 2000 });
    const px = areaPixels({ left: 0, top: 0, width: 2000, height: 2000 }, k);
    expect(Math.max(px.width, px.height)).toBeLessThanOrEqual(5000);
    expect(px.width * px.height).toBeLessThanOrEqual(16e6 + 1e4);
  });

  it('maps recognised lines back to the page, drops unsure words and clips to the box', () => {
    const word = (text: string, conf: number, x0: number, y0: number, x1: number, y1: number) => ({ text, conf, box: { x0, y0, x1, y1 }, symbols: [] });
    const ocr: OcrPage = {
      width: 400,
      height: 100,
      confidence: 80,
      lines: [
        { box: { x0: 0, y0: 0, x1: 0, y1: 0 }, baseline: { x0: 0, y0: 0, x1: 0, y1: 0 }, rowHeight: 0, words: [word('Hello', 95, 10, 10, 100, 40), word('world', 90, 120, 12, 220, 40), word('~', 5, 300, 10, 310, 40)] },
        { box: { x0: 0, y0: 0, x1: 0, y1: 0 }, baseline: { x0: 0, y0: 0, x1: 0, y1: 0 }, rowHeight: 0, words: [word('|', 10, 0, 50, 4, 100)] },
        { box: { x0: 0, y0: 0, x1: 0, y1: 0 }, baseline: { x0: 0, y0: 0, x1: 0, y1: 0 }, rowHeight: 0, words: [word('Second', 92, 10, 60, 120, 104)] },
      ],
    };
    const box = { left: 50, top: 100, width: 100, height: 25 };
    const { text, rects } = areaSelection(ocr, box, 4);
    expect(text).toBe('Hello world\nSecond');
    expect(rects).toHaveLength(2);
    expect(rects[0].left).toBeCloseTo(52.5);
    expect(rects[0].top).toBeCloseTo(102.5);
    expect(rects[0].width).toBeCloseTo(52.5);
    expect(rects[0].height).toBeCloseTo(7.5);
    // 104 px / 4 = 26 > 25: clipped to the bottom of the box.
    expect(rects[1].top + rects[1].height).toBeCloseTo(125);
  });

  it('keeps only the words whose middle lies in the drawn area', () => {
    const word = (text: string, x0: number, y0: number, x1: number, y1: number) => ({ text, conf: 90, box: { x0, y0, x1, y1 }, symbols: [] });
    const line = (...words: ReturnType<typeof word>[]) => ({ box: { x0: 0, y0: 0, x1: 0, y1: 0 }, baseline: { x0: 0, y0: 0, x1: 0, y1: 0 }, rowHeight: 0, words });
    // Drawn at k = 2 with a 10-unit margin: the area is 0–120 × 0–60, the box 10–110 × 10–50.
    const ocr: OcrPage = { width: 240, height: 120, confidence: 90, lines: [
      line(word('above', 20, 0, 80, 16)), // middle at y = 4: in the margin only
      line(word('cut', 20, 14, 60, 40), word('line', 70, 14, 120, 40)), // middle at y = 13.5: inside
      line(word('edge', 200, 60, 236, 80)), // middle at x = 109: inside
      line(word('right', 225, 60, 240, 80)), // middle at x = 116: in the margin only
    ] };
    const { text } = areaSelection(ocr, { left: 0, top: 0, width: 120, height: 60 }, 2, { left: 10, top: 10, width: 100, height: 40 });
    expect(text).toBe('cut line\nedge');
  });

  it('uses the OCR dialog’s languages, else German and English', () => {
    expect(areaLangs(JSON.stringify({ langs: ['fra'], dpi: 300 }))).toEqual(['fra']);
    expect(areaLangs(JSON.stringify({ langs: [] }))).toEqual(['deu', 'eng']);
    expect(areaLangs(JSON.stringify({ langs: ['../x'] }))).toEqual(['deu', 'eng']);
    expect(areaLangs('not json')).toEqual(['deu', 'eng']);
    expect(areaLangs(null)).toEqual(['deu', 'eng']);
  });
});

const require = createRequire(import.meta.url);
const langDir = (l: string) => resolve(`node_modules/@tesseract.js-data/${l}/4.0.0_best_int/${l}.traineddata.gz`);
const available = hasCanvas && existsSync(langDir('eng'));

const DPI = 200;
const PAGE = { w: 595.28, h: 841.89 };

/**
 * A page that is only a picture: three lines of text, no text layer. With
 * `turned`, the page is landscape with the picture lying on its side and
 * /Rotate 90 shows it upright, as a scanner often stores it.
 */
async function scannedPdf(turned = false): Promise<Uint8Array> {
  const W = Math.round((PAGE.w / 72) * DPI);
  const H = Math.round((PAGE.h / 72) * DPI);
  const img = draw(turned ? H : W, turned ? W : H, (g) => {
    // Turned a quarter anticlockwise: (x, y) lands at (y, W - x).
    if (turned) {
      g.translate(0, W);
      g.rotate(-Math.PI / 2);
    }
    g.font = '44px "DejaVu Sans"';
    g.fillText('Invoice number 4711', 160, 300);
    g.fillText('Delivery address follows', 160, 420);
    g.fillText('Please pay within two weeks', 160, 900);
  });
  const doc = await PDFDocument.create();
  const [w, h] = turned ? [PAGE.h, PAGE.w] : [PAGE.w, PAGE.h];
  const page = doc.addPage([w, h]);
  page.drawImage(await doc.embedPng(encodePng(img)), { x: 0, y: 0, width: w, height: h });
  if (turned) page.setRotation(degrees(90));
  return doc.save();
}

/** Pixel positions of the scan in points (view space of the unrotated page). */
const pt = (px: number) => (px * 72) / DPI;

describe.skipIf(!available)('area OCR end to end (pdf.js + tesseract.js)', () => {
  let engine: OcrEngine;
  let dir: string;
  const napi = require('@napi-rs/canvas') as { createCanvas(w: number, h: number): AreaCanvas & { toBuffer(t: 'image/png'): Buffer } };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ocr-area-'));
    const link = process.platform === 'win32' ? copyFile : symlink;
    await link(langDir('eng'), join(dir, 'eng.traineddata.gz'));
    engine = await createEngine({ langs: ['eng'], threads: 1, dpi: 300, langPath: dir });
  }, 120_000);

  afterAll(async () => {
    await engine?.terminate();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function readBox(bytes: Uint8Array, rotation: number, box: { left: number; top: number; width: number; height: number }, padded = false) {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
    try {
      const page = await pdf.getPage(1);
      expect((await page.getTextContent()).items).toHaveLength(0);
      const area = padded ? padArea(box) : box;
      const k = areaScale(area);
      const canvas = napi.createCanvas(1, 1);
      await renderArea(page as never, rotation, area, k, canvas, pdfjs.AnnotationMode.DISABLE);
      return areaSelection(await engine.recognize(canvas.toBuffer('image/png')), area, k, box);
    } finally {
      await pdf.loadingTask.destroy();
    }
  }

  it('recognises only the text under the box', async () => {
    // The first two lines (baselines at 300 and 420 px), not the third (900 px).
    const box = { left: pt(140), top: pt(240), width: pt(1000), height: pt(220) };
    const { text, rects } = await readBox(await scannedPdf(), 0, box);
    expect(text).toBe('Invoice number 4711\nDelivery address follows');
    expect(rects).toHaveLength(2);
    // The first line's highlight sits on the text: from x ≈ 160 px, above the baseline at 300 px.
    expect(Math.abs(rects[0].left - pt(160))).toBeLessThan(4);
    expect(rects[0].top).toBeGreaterThan(pt(250));
    expect(rects[0].top + rects[0].height).toBeLessThan(pt(320));
  });

  it('reads a line the box cuts through as a whole, with the margin the app draws', async () => {
    // The box starts 12 px into the first line's letters (cap height ≈ 268–300 px).
    const box = { left: pt(140), top: pt(280), width: pt(1000), height: pt(160) };
    expect((await readBox(await scannedPdf(), 0, box, true)).text).toBe('Invoice number 4711\nDelivery address follows');
  });

  it('reads the area as shown on a rotated page', async () => {
    const box = { left: pt(140), top: pt(840), width: pt(1000), height: pt(100) };
    expect((await readBox(await scannedPdf(), 0, box)).text).toBe('Please pay within two weeks');
    expect((await readBox(await scannedPdf(true), 90, box)).text).toBe('Please pay within two weeks');
  });
});
