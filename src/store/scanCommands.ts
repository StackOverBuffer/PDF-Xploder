/**
 * Scanned pages: turn them upright (Auto-rotate) and clean up their images
 * (black and white, specks, dark borders, brightness and contrast). Loaded on
 * first use, together with the image code it needs.
 */
import { allowCancel, useStore, reportProgress } from './store';
import { requirePermission } from './permissions';
import { ops } from '../lib/worker';
import { load } from '../lib/pdfOps';
import { saveDoc } from '../lib/pdfSave';
import { pdfjs, type PDFPageProxy } from '../lib/pdfjs';
import { tf, tr } from '../lib/i18n';
import { ask } from '../lib/ask';
import { canvasCodec, hasSignature } from './optimizeCommands';
import { detectOrientation, turnsFromText, type Probe, type TextItemLike } from '../lib/ocr/orientation';
import { cleanScan, type CleanupOptions } from '../lib/ocr/cleanup';

export { DEFAULT_CLEANUP, cleanupDoesSomething, type CleanupOptions } from '../lib/ocr/cleanup';
import { cleanPageImages, findScanImage } from '../lib/ocr/scanImages';
import { softMasks } from '../lib/optimize';
import { crop, rotateQuarter, type Raster } from '../lib/ocr/raster';
import type { OcrEngine } from '../lib/ocr/engine';

const S = () => useStore.getState();

/** Render a page as shown (with its /Rotate), without annotations, on white. */
export async function renderPage(page: PDFPageProxy, dpi: number): Promise<Raster> {
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas: null, canvasContext: ctx, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE }).promise;
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
  canvas.width = canvas.height = 0;
  return { width: d.width, height: d.height, data: d.data };
}

/** Languages the OCR dialog last used (the probe reads with them), English otherwise. */
function probeLangs(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem('awesome-pdf.ocr') ?? 'null') as { langs?: string[] } | null;
    if (saved?.langs?.length) return saved.langs;
  } catch {
    /* storage unavailable */
  }
  return ['eng'];
}

async function pngOf(r: Raster): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = r.width;
  c.height = r.height;
  c.getContext('2d')!.putImageData(new ImageData(r.data as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0);
  try {
    return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), 'image/png'));
  } finally {
    c.width = c.height = 0;
  }
}

/** Rendering resolution for orientation detection. */
const DETECT_DPI = 150;

/** Pages sorted by the clockwise quarter turns that make them upright, and how many could not be told. */
interface Turns {
  byTurns: number[][];
  unknown: number;
}

/**
 * How far each page (0-based) must turn to be upright: by the direction of its
 * text where it has a text layer, otherwise from its rendered picture.
 * `progress` is told how many pages are done.
 */
async function findTurns(pages: number[], progress: (done: number) => void = (k) => reportProgress(k, pages.length)): Promise<Turns> {
  const pdf = S().pdf!;
  let engine: Promise<OcrEngine | null> | null = null;
  const probe: Probe = async (img) => {
    // Started only for pages the picture cannot decide; without the language data (offline) there is no probe.
    engine ??= import('../lib/ocr/engine')
      .then((m) => m.createEngine({ langs: probeLangs(), threads: 1, dpi: DETECT_DPI }))
      .catch((e) => {
        console.warn(e);
        return null;
      });
    const en = await engine;
    const none = { width: img.width, height: img.height, lines: [], confidence: 0 };
    if (!en) return none;
    try {
      return await en.recognize(await pngOf(img));
    } catch (e) {
      // One page the reader fails on stays as it is; the other pages are still turned.
      console.warn(e);
      return none;
    }
  };
  const byTurns: number[][] = [[], [], [], []];
  let unknown = 0;
  try {
    for (const [k, index] of pages.entries()) {
      progress(k);
      const page = await pdf.getPage(index + 1);
      const tc = await page.getTextContent();
      let turns = turnsFromText(tc.items.filter((i): i is TextItemLike & typeof i => 'str' in i), page.rotate);
      if (turns === null) turns = (await detectOrientation(await renderPage(page, DETECT_DPI), DETECT_DPI, probe)).turns;
      if (turns === null) unknown++;
      else byTurns[turns].push(index);
    }
  } finally {
    // Assigned in the probe, which TypeScript does not follow.
    const started = engine as Promise<OcrEngine | null> | null;
    if (started) (await started)?.terminate().catch(() => undefined);
  }
  return { byTurns, unknown };
}

const turnedCount = (t: Turns) => t.byTurns[1].length + t.byTurns[2].length + t.byTurns[3].length;

/** Apply the quarter turns to the page rotations of `bytes`. */
async function applyTurns(bytes: Uint8Array, t: Turns): Promise<Uint8Array> {
  for (const q of [1, 2, 3]) if (t.byTurns[q].length) bytes = await ops.rotatePages(bytes, t.byTurns[q], q * 90);
  return bytes;
}

/**
 * Turn pages upright (0-based indices): by the direction of their text where
 * they have a text layer, otherwise from their rendered picture. Pages without
 * recognisable text keep their rotation. One undoable change.
 */
export async function autoRotate(pages: number[]) {
  if (!requirePermission('assemble') || !pages.length) return;
  const start = S().bytes!;
  const result = await S().run('Detecting page orientation…', async () => {
    allowCancel();
    const t = await findTurns(pages);
    const turned = turnedCount(t);
    if (turned) {
      const bytes = await applyTurns(start, t);
      if (S().bytes !== start) throw new Error(tr('The document changed in the meantime; nothing was rotated.'));
      await S().commitBytes(bytes);
    }
    return { turned, unknown: t.unknown };
  });
  if (!result) return;
  const msg = result.turned ? tf('Turned {n} page(s) upright.', { n: result.turned }) : tr('All pages are already upright.');
  S().notify(result.unknown ? `${msg} ${tf('{n} page(s) without recognisable text [was|were] left as [it is|they are].', { n: result.unknown })}` : msg, 'info', { undo: !!result.turned });
}

/** Whether a page has a text layer (typed text, or recognised text over a scan). */
async function hasText(index: number): Promise<boolean> {
  const tc = await (await S().pdf!.getPage(index + 1)).getTextContent();
  return tc.items.some((i) => 'str' in i && i.str.trim() !== '');
}

/**
 * Before and after pictures of a page for the clean-up preview, rendered at
 * `dpi`. The after picture is turned upright and straightened as Apply would
 * do it: a page with a text layer is not straightened (its text would no
 * longer line up), and the turn is found from the picture only (no OCR probe).
 */
export async function previewCleanup(index: number, o: CleanupOptions, dpi: number, before?: Raster): Promise<{ before: Raster; after: Raster; skew: number; turns: number; cropped: boolean }> {
  const page = await S().pdf!.getPage(index + 1);
  const src = before ?? (await renderPage(page, dpi));
  const text = o.deskew || o.rotate ? await hasText(index) : false;
  const r = cleanScan(src, { ...o, deskew: o.deskew && !text }, dpi);
  let turns = 0;
  if (o.rotate) {
    const tc = await page.getTextContent();
    turns = turnsFromText(tc.items.filter((i): i is TextItemLike & typeof i => 'str' in i), page.rotate) ?? (await detectOrientation(src, dpi)).turns ?? 0;
  }
  const cut = r.paper ? crop(r.image, r.paper) : r.image;
  return { before: src, after: turns ? rotateQuarter(cut, turns) : cut, skew: r.skew, turns, cropped: !!r.paper };
}

/** Which of the pages have a scanned image that clean-up can work on. */
let parsed: { bytes: Uint8Array; doc: Promise<{ doc: Awaited<ReturnType<typeof load>>; masks: ReturnType<typeof softMasks> }> } | null = null;

export async function scannedPages(pages: number[]): Promise<number[]> {
  // Parsed once per version of the document: the dialog asks again on every page change.
  const bytes = S().bytes!;
  if (parsed?.bytes !== bytes) parsed = { bytes, doc: load(bytes).then((doc) => ({ doc, masks: softMasks(doc.context) })) };
  const { doc, masks } = await parsed.doc;
  return pages.filter((i) => !!findScanImage(doc, i, masks));
}

/**
 * Clean the scanned images of the given pages (0-based), straighten them and
 * turn the pages upright as the options ask; one undoable change. Pages with a
 * text layer are not straightened, since their text would no longer line up.
 */
export async function cleanScans(pages: number[], o: CleanupOptions): Promise<boolean> {
  if (!requirePermission('modify') || !pages.length) return false;
  if (o.rotate && !requirePermission('assemble')) return false;
  if (hasSignature(S().bytes!) && !(await ask({ title: 'Signed document', message: tr('This document is digitally signed. Changing it this way invalidates the signatures.'), ok: 'Continue', danger: true }))) return false;
  const start = S().bytes!;
  const r = await S().run('Cleaning up scans…', async () => {
    allowCancel();
    const keepAngle = new Set<number>();
    if (o.deskew) for (const i of pages) if (await hasText(i)) keepAngle.add(i);
    // Orientation is judged on the pages as they are, before their pictures change.
    const turns = o.rotate ? await findTurns(pages, (k) => reportProgress(k, pages.length * 2)) : null;
    const doc = await load(start);
    const report = await cleanPageImages(doc, pages, o, canvasCodec, (k, n) => reportProgress((turns ? n : 0) + k, turns ? n * 2 : n), keepAngle);
    const turned = turns ? turnedCount(turns) : 0;
    if (report.cleaned || turned) {
      let bytes = report.cleaned ? await saveDoc(doc) : start;
      if (turns) bytes = await applyTurns(bytes, turns);
      if (S().bytes !== start) throw new Error(tr('The document changed in the meantime; nothing was changed.'));
      await S().commitBytes(bytes);
    }
    return { ...report, turned };
  });
  if (!r) return false;
  if (!r.cleaned && !r.turned) {
    S().notify(tr('None of these pages has a scanned image to clean up.'), 'error');
    return false;
  }
  const parts = [
    r.cleaned ? tf('Cleaned up {n} page(s).', { n: r.cleaned }) : '',
    r.straightened ? tf('Straightened {n} page(s).', { n: r.straightened }) : '',
    r.cropped ? tf('Cut {n} page(s) to the paper edges.', { n: r.cropped }) : '',
    r.turned ? tf('Turned {n} page(s) upright.', { n: r.turned }) : '',
    r.skipped ? tf('{n} page(s) without a scanned image [was|were] skipped.', { n: r.skipped }) : '',
  ];
  S().notify(parts.filter(Boolean).join(' '), 'info', { undo: true });
  return true;
}
