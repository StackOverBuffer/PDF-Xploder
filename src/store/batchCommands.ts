/**
 * File › Batch: one action over many files, results as a ZIP. Loaded with the batch
 * dialog. The work is lib/batch; this builds the steps with the browser's codecs, the
 * background worker and the OCR engine, and hands out the archive.
 */
import {
  BatchCancelled, batesStep, compressStep, runBatch, watermarkStep,
  type BatchBates, type BatchItemState, type BatchResult, type BatchStep, type BatchWatermark, type StepContext,
} from '../lib/batch';
import type { OptimizeOptions } from '../lib/optimize';
import type { OcrOptions } from '../lib/ocr/run';
import type { OcrEngine } from '../lib/ocr/engine';
import { org } from '../lib/worker';
import { closePdf, openPdf } from '../lib/pdfjs';
import { canvasCodec } from './optimizeCommands';
import { tf, tr } from '../lib/i18n';
import { zipParts, type ZipEntry } from '../lib/zip';
import { downloadBlob } from '../lib/download';

export type BatchAction = 'ocr' | 'compress' | 'watermark' | 'bates';

export interface BatchSettings {
  action: BatchAction;
  compress: OptimizeOptions;
  watermark: BatchWatermark;
  bates: BatchBates;
  ocr: Omit<OcrOptions, 'pages'>;
}

/** OCR every page of each file, with one engine started for the whole run. */
function ocrStep(o: Omit<OcrOptions, 'pages'>): { step: BatchStep; dispose: () => Promise<void> } {
  let engine: Promise<OcrEngine> | null = null;
  // The file whose turn it is: the engine starts (and loads its language data, tens of MB
  // the first time) during the first file, and that file shows the loading.
  let current: StepContext | null = null;
  const start = async () => {
    const { createEngine } = await import('../lib/ocr/engine');
    return createEngine({
      langs: o.langs, threads: o.threads, dpi: o.dpi,
      onLoad: (status, p) => {
        current?.note?.(tr(status));
        current?.progress(p * 0.1);
      },
    });
  };
  const step: BatchStep = async (bytes, ctx) => {
    current = ctx;
    let loading = true;
    const { ocrDocument } = await import('../lib/ocr/run');
    const { pdf } = await openPdf(bytes, () => null);
    try {
      const pages = Array.from({ length: pdf.numPages }, (_, i) => i);
      const r = await ocrDocument(bytes, pdf, { ...o, pages }, (p) => {
        const done = p.reduce((s, x) => s + x.progress, 0) / Math.max(1, p.length);
        // Pages under way: the engine is running, so its loading note goes.
        if (loading && done > 0) {
          loading = false;
          ctx.note?.(undefined);
        }
        if (!loading) ctx.progress(0.1 + done * 0.9);
      }, ctx.signal, {
        engine: () => (engine ??= start()),
      });
      if (r.cancelled) throw new BatchCancelled();
      const { done, skipped, failed, words } = r.summary;
      if (!r.bytes) {
        if (failed) throw new Error(tr('Text recognition failed on every page.'));
        return { bytes, detail: tr('All pages already contain text; kept unchanged') };
      }
      const notes = [tf('{n} page(s) recognised, {words} words', { n: done, words })];
      if (skipped) notes.push(tf('{n} already with text', { n: skipped }));
      if (failed) notes.push(tf('{n} failed', { n: failed }));
      return { bytes: r.bytes, detail: notes.join(' · ') };
    } finally {
      closePdf(pdf);
    }
  };
  return {
    step,
    dispose: async () => {
      // Start-up errors were reported per file already.
      if (engine) await engine.then((e) => e.terminate()).catch(() => undefined);
      engine = null;
    },
  };
}

function stepFor(s: BatchSettings): { step: BatchStep; dispose?: () => Promise<void> } {
  switch (s.action) {
    case 'compress': return { step: compressStep(s.compress, canvasCodec) };
    case 'watermark': return { step: watermarkStep(s.watermark, org.addWatermarkMark) };
    case 'bates': return { step: batesStep(s.bates, org.addBates) };
    case 'ocr': return ocrStep(s.ocr);
  }
}

/** Run the action over the files in the given order, one at a time. */
export async function runBatchFiles(files: File[], s: BatchSettings, signal: AbortSignal, onUpdate: (states: BatchItemState[]) => void): Promise<BatchResult> {
  const { step, dispose } = stepFor(s);
  try {
    return await runBatch(files.map((f) => ({ name: f.name, read: async () => new Uint8Array(await f.arrayBuffer()) })), step, { signal, onUpdate });
  } finally {
    await dispose?.();
  }
}

const ZIP_NAMES: Record<BatchAction, string> = { ocr: 'ocr', compress: 'compressed', watermark: 'watermarked', bates: 'bates' };

/** Hand out the processed files as one ZIP. */
export function downloadZip(entries: ZipEntry[], action: BatchAction) {
  downloadBlob(new Blob(zipParts(entries) as BlobPart[], { type: 'application/zip' }), `batch-${ZIP_NAMES[action]}.zip`, 'application/zip');
}
