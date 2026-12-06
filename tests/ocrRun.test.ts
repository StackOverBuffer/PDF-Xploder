import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { PDFDocument } from '@cantoo/pdf-lib';
import { ocrDocument, type OcrOptions } from '../src/lib/ocr/run';
import type { OcrEngine } from '../src/lib/ocr/engine';

const OPTIONS: Omit<OcrOptions, 'pages'> = {
  langs: ['eng'], mode: 'searchable', dpi: 150, detectSkew: false, correctSkew: false, detectRotation: false,
  correctRotation: false, styles: false, tables: false, threads: 1, includeTextPages: false,
};

async function open(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
}

async function textPdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([300, 400]).drawText(`Page ${i + 1}`, { x: 40, y: 300, size: 18 });
  return doc.save();
}

const fakeEngine = () => {
  const engine: OcrEngine = { recognize: vi.fn(), terminate: vi.fn(async () => undefined) };
  return { engine, start: vi.fn(async () => engine) };
};

describe('ocrDocument (the OCR run shared by Convert › OCR Pages and File › Batch)', () => {
  it('skips pages that already have text without starting an engine', async () => {
    const bytes = await textPdf(2);
    const pdf = await open(bytes);
    const { start } = fakeEngine();
    const progress = vi.fn();
    const r = await ocrDocument(bytes, pdf as never, { ...OPTIONS, pages: [0, 1] }, progress, new AbortController().signal, { engine: start });
    expect(r).toMatchObject({ bytes: null, cancelled: false, summary: { skipped: 2, done: 0, failed: 0 } });
    expect(start).not.toHaveBeenCalled();
    expect(progress.mock.calls.at(-1)![0].map((p: { status: string }) => p.status)).toEqual(['skipped', 'skipped']);
    await pdf.loadingTask.destroy();
  });

  it('reports a run cancelled before it starts, and leaves a shared engine running', async () => {
    const bytes = await textPdf(1);
    const pdf = await open(bytes);
    const { engine, start } = fakeEngine();
    const ac = new AbortController();
    ac.abort();
    const r = await ocrDocument(bytes, pdf as never, { ...OPTIONS, pages: [0], includeTextPages: true }, () => undefined, ac.signal, { engine: start });
    expect(r).toMatchObject({ bytes: null, cancelled: true });
    expect(engine.recognize).not.toHaveBeenCalled();
    expect(engine.terminate).not.toHaveBeenCalled();
    await pdf.loadingTask.destroy();
  });
});
