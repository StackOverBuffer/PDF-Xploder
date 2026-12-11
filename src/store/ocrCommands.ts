/**
 * Page OCR (like PDF-XChange's Enhanced OCR plugin) on the open document: the work
 * is done by lib/ocr/run, this commits the result as one undoable change.
 */
import { useStore } from './store';
import { requirePermission } from './permissions';
import { tf, tr } from '../lib/i18n';
import { ocrDocument, type OcrOptions, type OcrSummary, type ProgressHandler } from '../lib/ocr/run';

export type { OcrOptions, OcrSummary, PageProgress, PageStatus, ProgressHandler } from '../lib/ocr/run';

const S = () => useStore.getState();

/** Run OCR over the given pages and commit the result as one undoable change. */
export async function runOcr(o: OcrOptions, onProgress: ProgressHandler, signal: AbortSignal): Promise<OcrSummary | null> {
  if (!requirePermission('modify')) return null;
  const startBytes = S().bytes!;
  const pdf = S().pdf!;
  let cancelled = false;
  let summary: OcrSummary | undefined;

  const result = await S().run(tr('Recognising text…'), async () => {
    const r = await ocrDocument(startBytes, pdf, o, onProgress, signal);
    summary = r.summary;
    cancelled = r.cancelled;
    if (!r.bytes) return null;
    if (S().bytes !== startBytes) throw new Error(tr('The document changed during OCR; the result was discarded.'));
    await S().commitBytes(r.bytes);
    return r.summary;
    // The OCR dialog shows each page's progress and has its own Cancel.
  }, { ownProgress: true });

  if (cancelled) S().notify(tr('OCR cancelled.'));
  else if (result) {
    S().notify(`${tf('OCR finished: {pages} page(s), {words} words', { pages: result.done, words: result.words })}${result.skipped ? ` · ${result.skipped} ${tr('skipped')}` : ''}${result.failed ? ` · ${result.failed} ${tr('failed')}` : ''}`, result.failed ? 'error' : 'info');
  } else if (summary?.skipped && !summary.done && !summary.failed) S().notify(tr('All selected pages already contain text.'));
  return result ?? null;
}
