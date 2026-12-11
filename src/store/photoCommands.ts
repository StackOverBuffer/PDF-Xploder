/**
 * Convert › Straighten photos: pages that are phone photos of a sheet of
 * paper become flat, rectangular pages of that sheet. The sheet's corners are
 * found in the picture (or set by hand), the perspective is undone and the
 * page is replaced by the straightened picture, sized like the real sheet.
 * Everything runs in the browser. Loaded on first use, with its dialog.
 */
import { allowCancel, annotationsByPage, reportProgress, useStore } from './store';
import { requirePermission } from './permissions';
import { ops } from '../lib/worker';
import { load } from '../lib/pdfOps';
import { closePdf, openPdf, pdfjs, type PDFPageProxy } from '../lib/pdfjs';
import { tf, tr } from '../lib/i18n';
import { currentBytes, scaleFor } from './commands';
import { findScanImage } from '../lib/ocr/scanImages';
import { scannedPages } from './scanCommands';
import { softMasks } from '../lib/optimize';
import { findSheet, isConvexQuad, pageSizeFor, sheetAspect, warpQuad, warpSize, type PaperChoice, type Quad } from '../lib/ocr/perspective';
import type { Raster } from '../lib/ocr/raster';

export type { PaperChoice, Quad } from '../lib/ocr/perspective';
export { isConvexQuad, orderQuad } from '../lib/ocr/perspective';

const S = () => useStore.getState();

/** Resolution a page is straightened at when it holds no photo to take it from, and the most any photo is taken at. */
const DEFAULT_DPI = 200;
const MAX_DPI = 300;
/** JPEG quality of the straightened picture. */
const QUALITY = 0.9;

/** Render a page as shown, without annotations, on white, at `scale` pixels per point. */
async function render(page: PDFPageProxy, scale: number): Promise<Raster> {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  try {
    await page.render({ canvas: null, canvasContext: ctx, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE }).promise;
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { width: d.width, height: d.height, data: d.data };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/** Corners in a picture's pixels as fractions of its size, and back. */
const toFractions = (q: Quad, r: { width: number; height: number }) => q.map((p) => ({ x: p.x / r.width, y: p.y / r.height })) as Quad;
const toPixels = (q: Quad, r: { width: number; height: number }) => q.map((p) => ({ x: p.x * r.width, y: p.y * r.height })) as Quad;

/**
 * The current page as shown (comments left out) for the dialog, and the
 * corners of the sheet found in it as fractions of the page, or null.
 */
export async function photoPreview(index: number, dpi: number): Promise<{ image: Raster; corners: Quad | null; photo: boolean }> {
  const page = await S().pdf!.getPage(index + 1);
  const image = await render(page, scaleFor(page, dpi));
  // Only a page that is a picture can be a photo: typed pages are never looked at.
  const photo = (await scannedPages([index])).length > 0;
  const found = photo ? findSheet(image) : null;
  return { image, corners: found && toFractions(found, image), photo };
}

/** The straightened sheet: its picture at `maxSide` pixels at most, and its page size in points. */
export function straighten(image: Raster, corners: Quad, paper: PaperChoice, maxSide: number): { image: Raster; size: { width: number; height: number } } {
  const q = toPixels(corners, image);
  const size = pageSizeFor(sheetAspect(q, image.width, image.height), paper);
  const px = warpSize(q, size, maxSide);
  return { image: warpQuad(image, q, px.width, px.height), size };
}

async function jpegOf(r: Raster): Promise<Uint8Array> {
  const c = document.createElement('canvas');
  c.width = r.width;
  c.height = r.height;
  c.getContext('2d')!.putImageData(new ImageData(r.data as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0);
  try {
    const blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/jpeg', QUALITY));
    if (!blob) throw new Error('Could not encode image');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    c.width = c.height = 0;
  }
}

/**
 * Straighten the photographed sheets on the given pages (0-based). `corners`
 * holds the corners set by hand (fractions of the page as shown) by page;
 * on the other pages they are found automatically, and pages without a sheet
 * that stands out are left alone. Comments on the pages are burnt into the
 * picture first, as when rasterising. One undoable change.
 */
export async function straightenPhotos(pages: number[], corners: Record<number, Quad>, paper: PaperChoice): Promise<boolean> {
  if (!requirePermission('modify') || !pages.length) return false;
  const start = S().bytes!;
  const r = await S().run('Straightening photos…', async () => {
    allowCancel();
    // The photo's own resolution, so straightening loses no detail and makes nothing bigger than it was.
    const doc = await load(start);
    const masks = softMasks(doc.context);
    const photoOf = (i: number) => findScanImage(doc, i, masks);
    const byPage = annotationsByPage(S());
    const flat = await ops.exportWithAnnotations(await currentBytes(), byPage.map((l, i) => (pages.includes(i) ? l : [])), { flatten: true });
    const { pdf } = await openPdf(flat, () => null);
    const images: { index: number; jpg: Uint8Array; size: { width: number; height: number } }[] = [];
    let missed = 0;
    try {
      for (const [k, i] of pages.entries()) {
        reportProgress(k, pages.length);
        const set = corners[i] && isConvexQuad(corners[i]) ? corners[i] : null;
        const photo = photoOf(i);
        // Corners are looked for only on pages that are a picture; corners set by hand work on any page.
        if (!set && !photo) {
          missed++;
          continue;
        }
        const page = await pdf.getPage(i + 1);
        const image = await render(page, scaleFor(page, photo ? Math.max(72, Math.min(MAX_DPI, photo.dpi)) : DEFAULT_DPI));
        const found = set ? null : findSheet(image);
        const q = set ?? (found && toFractions(found, image));
        if (!q) {
          missed++;
          continue;
        }
        const out = straighten(image, q, paper, 6000);
        images.push({ index: i, jpg: await jpegOf(out.image), size: out.size });
      }
    } finally {
      closePdf(pdf);
    }
    reportProgress(pages.length, pages.length);
    if (!images.length) return { done: 0, missed };
    const { bytes, removedFields } = await ops.replacePagesWithImages(start, images);
    if (S().bytes !== start) throw new Error(tr('The document changed in the meantime; nothing was changed.'));
    const s = S();
    const annotations = { ...s.annotations };
    for (const { index } of images) delete annotations[s.pageIds[index]];
    // Pending values of removed fields must not be written back on save.
    const formValues = Object.fromEntries(Object.entries(s.formValues).filter(([k]) => !removedFields.includes(k)));
    await s.commitBytes(bytes, undefined, annotations, formValues);
    return { done: images.length, missed };
  });
  if (!r) return false;
  if (!r.done) {
    S().notify(tr('No sheet of paper stands out on these pages. Open the page and drag the corners onto the paper.'), 'error');
    return false;
  }
  const msg = tf('Straightened {n} photographed page(s).', { n: r.done });
  S().notify(r.missed ? `${msg} ${tf('On {n} page(s) no sheet of paper stood out; [it was|they were] left as [it is|they are].', { n: r.missed })}` : msg, 'info', { undo: true });
  return true;
}
