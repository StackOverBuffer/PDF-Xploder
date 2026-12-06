/**
 * OCR of a whole document, bytes in, bytes out: render pages with pdf.js, recognise
 * them on several Tesseract workers in parallel and write the results back as
 * searchable, editable or "fine" page content. Used for the open document
 * (store/ocrCommands) and for batch processing (store/batchCommands).
 */
import { pdfjs, type PDFDocumentProxy, type PDFPageProxy } from '../pdfjs';
import { tr } from '../i18n';
import { saveDoc } from '../pdfSave';
import { loadForEdit } from '../pageTree';
import type { Raster } from './raster';
import type { M } from './mapping';
import type { OutputMode, EncodedImage } from './writer';
import type { OcrEngine } from './engine';

export interface OcrOptions {
  /** 0-based page indices. */
  pages: number[];
  langs: string[];
  mode: OutputMode;
  dpi: number;
  detectSkew: boolean;
  correctSkew: boolean;
  detectRotation: boolean;
  correctRotation: boolean;
  styles: boolean;
  tables: boolean;
  threads: number;
  /** Also recognise pages that already contain text. */
  includeTextPages: boolean;
}

export type PageStatus = 'queued' | 'rendering' | 'analysing' | 'recognising' | 'writing' | 'done' | 'skipped' | 'failed';

export interface PageProgress {
  page: number;
  status: PageStatus;
  /** 0–1. */
  progress: number;
  detail?: string;
}

export interface OcrSummary {
  done: number;
  skipped: number;
  failed: number;
  words: number;
  tables: number;
  rotated: number;
  deskewed: number;
}

export type ProgressHandler = (pages: PageProgress[], engine?: { status: string; progress: number }) => void;

export interface OcrResult {
  /** The new document, or null when no page was recognised (or the run was cancelled). */
  bytes: Uint8Array | null;
  summary: OcrSummary;
  cancelled: boolean;
}

class Cancelled extends Error {}

/** Whether a page already has (visible or invisible) text. */
async function hasText(page: PDFPageProxy): Promise<boolean> {
  const tc = await page.getTextContent();
  return tc.items.some((i) => 'str' in i && i.str.trim().length > 0);
}

/** Render without annotations (they stay separate objects) on white. */
async function renderPage(page: PDFPageProxy, scale: number): Promise<{ raster: Raster; viewport: M }> {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas: null, canvasContext: ctx, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE }).promise;
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
  canvas.width = canvas.height = 0;
  return { raster: { width: d.width, height: d.height, data: d.data }, viewport: viewport.transform as M };
}

function toCanvas(r: Raster): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = r.width;
  c.height = r.height;
  c.getContext('2d')!.putImageData(new ImageData(r.data as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0);
  return c;
}

async function encode(r: Raster, type: 'image/png' | 'image/jpeg'): Promise<Blob> {
  const c = toCanvas(r);
  try {
    return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), type, 0.85));
  } finally {
    c.width = c.height = 0;
  }
}

async function encodeJpeg(r: Raster): Promise<EncodedImage> {
  return { bytes: new Uint8Array(await (await encode(r, 'image/jpeg')).arrayBuffer()), format: 'jpg' };
}

/**
 * Recognise the given pages of a document (`pdf` is `bytes` opened with pdf.js) and
 * return the new bytes. A page that fails is reported and skipped; the others go on.
 * Pass `engine` to reuse a running engine (it is then left running); otherwise one
 * is started for this call and terminated at the end.
 */
export async function ocrDocument(
  bytes: Uint8Array,
  pdf: PDFDocumentProxy,
  o: OcrOptions,
  onProgress: ProgressHandler,
  signal: AbortSignal,
  opts: { engine?: () => Promise<OcrEngine> } = {},
): Promise<OcrResult> {
  const progress: PageProgress[] = o.pages.map((page) => ({ page, status: 'queued', progress: 0 }));
  let engineState: { status: string; progress: number } | undefined;
  const report = () => onProgress(progress.map((p) => ({ ...p })), engineState);
  const set = (i: number, patch: Partial<PageProgress>) => {
    progress[i] = { ...progress[i], ...patch };
    report();
  };
  report();
  const summary: OcrSummary = { done: 0, skipped: 0, failed: 0, words: 0, tables: 0, rotated: 0, deskewed: 0 };
  const result = (out: Uint8Array | null, cancelled = false): OcrResult => ({ bytes: out, summary, cancelled });

  // Pages that need OCR at all.
  const todo: number[] = [];
  for (let i = 0; i < o.pages.length; i++) {
    if (signal.aborted) return result(null, true);
    if (!o.includeTextPages && (await hasText(await pdf.getPage(o.pages[i] + 1)))) {
      set(i, { status: 'skipped', progress: 1, detail: tr('Page already contains text') });
      summary.skipped++;
    } else todo.push(i);
  }
  if (!todo.length) return result(null);

  const [{ createEngine }, { analysePage }, { createWriter, removeUnreferenced }] = await Promise.all([
    import('./engine'),
    import('./analyse'),
    import('./writer'),
  ]);
  const abort = new Promise<never>((_, rej) => {
    const fail = () => rej(new Cancelled());
    if (signal.aborted) fail();
    signal.addEventListener('abort', fail, { once: true });
  });
  abort.catch(() => undefined);
  const shared = !!opts.engine;
  const starting =
    opts.engine?.() ??
    createEngine({
      langs: o.langs,
      threads: o.threads,
      dpi: o.dpi,
      onLoad: (status, p) => {
        engineState = { status: tr(status), progress: p };
        report();
      },
    });
  let engine: OcrEngine;
  try {
    engine = await Promise.race([starting, abort]);
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
    if (!shared) starting.then((en) => en.terminate()).catch(() => undefined);
    return result(null, true);
  }
  try {
    engineState = undefined;
    const doc = await loadForEdit(bytes);
    const writer = createWriter(doc);
    const scale = o.dpi / 72;
    let replaced = false;

    const queue = [...todo];
    const processPage = async (i: number) => {
      const index = o.pages[i];
      try {
        set(i, { status: 'rendering', progress: 0.05 });
        const page = await pdf.getPage(index + 1);
        const { raster, viewport } = await Promise.race([renderPage(page, scale), abort]);
        set(i, { status: 'analysing', progress: 0.1 });
        const analysis = await Promise.race([
          analysePage(raster, { dpi: o.dpi, detectSkew: o.detectSkew, detectRotation: o.detectRotation, styles: o.styles, tables: o.tables, pictures: o.mode === 'fine' }, async (img, purpose) => {
            // Encoded here rather than by tesseract.js, so a cancelled job fails inside its own promise.
            const png = await Promise.race([encode(img, 'image/png'), abort]);
            if (purpose === 'page') set(i, { status: 'recognising', progress: 0.15 });
            return Promise.race([engine.recognize(png, purpose === 'page' ? (p) => set(i, { progress: 0.15 + p * 0.75 }) : undefined), abort]);
          }),
          abort,
        ]);
        set(i, { status: 'writing', progress: 0.92 });
        const turnedViewport = page.getViewport({ scale, rotation: (page.rotate + analysis.quarterTurns * 90) % 360 }).transform as M;
        await writer.writePage(doc.getPage(index), analysis, {
          mode: o.mode,
          correctSkew: o.correctSkew,
          correctRotation: o.correctRotation,
          viewport,
          turnedViewport,
          encodeImage: encodeJpeg,
        });
        replaced ||= o.mode !== 'searchable' || (o.correctSkew && !!analysis.skew);
        const words = analysis.lines.reduce((s, l) => s + l.words.length, 0);
        summary.done++;
        summary.words += words;
        summary.tables += analysis.tables.length;
        if (analysis.quarterTurns && o.correctRotation) summary.rotated++;
        if (analysis.skew && (o.correctSkew || o.mode !== 'searchable')) summary.deskewed++;
        const notes = [`${words} ${tr('words')}`, `${Math.round(analysis.confidence)}%`];
        if (analysis.quarterTurns) notes.push(`${tr('rotated')} ${analysis.quarterTurns * 90}°`);
        if (analysis.skew) notes.push(`${tr('skew')} ${analysis.skew.toFixed(1)}°`);
        if (analysis.tables.length) notes.push(`${analysis.tables.length} ${tr('table(s)')}`);
        set(i, { status: 'done', progress: 1, detail: notes.join(' · ') });
      } catch (e) {
        if (e instanceof Cancelled) {
          queue.length = 0;
          throw e;
        }
        console.error(e);
        summary.failed++;
        set(i, { status: 'failed', progress: 1, detail: (e as Error).message || String(e) });
      }
    };

    // As many pages in flight as there are workers, so rendering overlaps recognition.
    await Promise.all(
      Array.from({ length: Math.min(queue.length, Math.max(1, o.threads)) }, async () => {
        while (queue.length) await processPage(queue.shift()!);
      }),
    );
    if (!summary.done) return result(null);
    if (replaced) removeUnreferenced(doc);
    return result(await saveDoc(doc));
  } catch (e) {
    if (e instanceof Cancelled) return result(null, true);
    throw e;
  } finally {
    if (!shared) await engine.terminate().catch(() => undefined);
  }
}
