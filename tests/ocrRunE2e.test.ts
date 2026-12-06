/**
 * The shared OCR run (Convert › OCR Pages and File › Batch) end to end in node: pages
 * rendered by pdf.js onto @napi-rs/canvas, recognised by tesseract.js with the npm
 * language data, and written back as a searchable text layer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PDFDocument } from '@cantoo/pdf-lib';
import { draw, encodePng, hasCanvas } from './ocrHelpers';
import { createEngine, type OcrEngine } from '../src/lib/ocr/engine';
import { ocrDocument, type OcrOptions } from '../src/lib/ocr/run';

const require = createRequire(import.meta.url);
const langDir = (l: string) => resolve(`node_modules/@tesseract.js-data/${l}/4.0.0_best_int/${l}.traineddata.gz`);
const available = hasCanvas && existsSync(langDir('eng'));
const PAGE = { w: 595.28, h: 841.89 };
const DPI = 150;

const OPTIONS: Omit<OcrOptions, 'pages'> = {
  langs: ['eng'], mode: 'searchable', dpi: DPI, detectSkew: false, correctSkew: false, detectRotation: false,
  correctRotation: false, styles: false, tables: false, threads: 1, includeTextPages: false,
};

/** The browser canvas the OCR run renders and encodes with, on @napi-rs/canvas. */
function installCanvas() {
  const napi = require('@napi-rs/canvas');
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g.document, ImageData: g.ImageData };
  g.ImageData = napi.ImageData;
  g.document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`no <${tag}> in this test`);
      const c = napi.createCanvas(1, 1);
      c.toBlob = (cb: (b: Blob | null) => void, type = 'image/png', q = 0.85) =>
        cb(new Blob([type === 'image/jpeg' ? c.toBuffer('image/jpeg', Math.round(q * 100)) : c.toBuffer('image/png')], { type }));
      return c;
    },
  };
  return () => Object.assign(g, saved);
}

/** A two-page PDF: a scanned letter (an image, no text) and a page that has text already. */
async function letter(): Promise<Uint8Array> {
  const W = Math.round((PAGE.w / 72) * DPI);
  const H = Math.round((PAGE.h / 72) * DPI);
  const img = draw(W, H, (g) => {
    g.font = 'bold 48px "DejaVu Sans"';
    g.fillText('Invoice', 120, 220);
    g.font = '30px "DejaVu Serif"';
    g.fillText('Thank you for your order of three bicycles.', 120, 320);
  });
  const doc = await PDFDocument.create();
  doc.addPage([PAGE.w, PAGE.h]).drawImage(await doc.embedPng(encodePng(img)), { x: 0, y: 0, width: PAGE.w, height: PAGE.h });
  doc.addPage([PAGE.w, PAGE.h]).drawText('Already searchable', { x: 72, y: 700, size: 14 });
  return doc.save();
}

async function open(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
}

async function pageTexts(bytes: Uint8Array): Promise<string[]> {
  const pdf = await open(bytes);
  const out: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const tc = await (await pdf.getPage(i)).getTextContent();
    out.push(tc.items.map((x) => ('str' in x ? x.str : '')).join(' ').replace(/\s+/g, ' '));
  }
  await pdf.loadingTask.destroy();
  return out;
}

describe.skipIf(!hasCanvas)('ocrDocument with rendered pages', () => {
  let restore: () => void;
  let dir: string;
  let engine: OcrEngine | undefined;
  beforeAll(async () => {
    // The engine first: tesseract.js takes a global `document` for a browser.
    if (available) {
      dir = await mkdtemp(join(tmpdir(), 'ocr-run-'));
      const link = process.platform === 'win32' ? copyFile : symlink;
      await link(langDir('eng'), join(dir, 'eng.traineddata.gz'));
      const real = await createEngine({ langs: ['eng'], threads: 1, dpi: DPI, langPath: dir });
      // tesseract.js in node takes a Buffer; the browser run hands it a Blob.
      engine = {
        recognize: async (img, onProgress) => real.recognize(img instanceof Blob ? Buffer.from(await img.arrayBuffer()) : img, onProgress),
        terminate: () => real.terminate(),
      };
    }
    restore = installCanvas();
  }, 120_000);
  afterAll(async () => {
    restore?.();
    await engine?.terminate();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('reports a page the engine fails on and goes on, leaving the document unchanged', async () => {
    const bytes = await letter();
    const pdf = await open(bytes);
    const engine: OcrEngine = { recognize: vi.fn(async () => { throw new Error('worker crashed'); }), terminate: vi.fn(async () => undefined) };
    const progress = vi.fn();
    const r = await ocrDocument(bytes, pdf as never, { ...OPTIONS, pages: [0, 1] }, progress, new AbortController().signal, { engine: async () => engine });
    expect(r).toMatchObject({ bytes: null, cancelled: false, summary: { done: 0, failed: 1, skipped: 1 } });
    const last = progress.mock.calls.at(-1)![0];
    expect(last.map((p: { status: string }) => p.status)).toEqual(['failed', 'skipped']);
    expect(last[0].detail).toBe('worker crashed');
    // A shared engine is left running for the next file.
    expect(engine.terminate).not.toHaveBeenCalled();
    await pdf.loadingTask.destroy();
  });

  it('cancels a run that is under way', async () => {
    const bytes = await letter();
    const pdf = await open(bytes);
    const ac = new AbortController();
    const engine: OcrEngine = {
      recognize: vi.fn((): Promise<never> => {
        ac.abort();
        return new Promise(() => undefined);
      }),
      terminate: vi.fn(async () => undefined),
    };
    const r = await ocrDocument(bytes, pdf as never, { ...OPTIONS, pages: [0] }, () => undefined, ac.signal, { engine: async () => engine });
    expect(r).toMatchObject({ bytes: null, cancelled: true });
    await pdf.loadingTask.destroy();
  });

  describe.skipIf(!available)('with tesseract.js', () => {
    it('makes the scanned page searchable and leaves the text page alone', async () => {
      const bytes = await letter();
      const pdf = await open(bytes);
      const r = await ocrDocument(bytes, pdf as never, { ...OPTIONS, pages: [0, 1] }, () => undefined, new AbortController().signal, { engine: async () => engine! });
      await pdf.loadingTask.destroy();
      expect(r.cancelled).toBe(false);
      expect(r.summary).toMatchObject({ done: 1, skipped: 1, failed: 0 });
      expect(r.summary.words).toBeGreaterThanOrEqual(8);
      const [scan, text] = await pageTexts(r.bytes!);
      expect(scan).toMatch(/Invoice/);
      expect(scan).toMatch(/bicycles/);
      expect(text).toBe('Already searchable');
      expect((await PDFDocument.load(r.bytes!)).getPageCount()).toBe(2);
    });
  });
});
