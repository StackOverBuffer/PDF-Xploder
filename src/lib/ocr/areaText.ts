/**
 * Copy text from an area: OCR of a rectangle drawn with the Select Text tool on
 * a page without a text layer there (scans, pictures of text). Pure helpers;
 * the rendering and the engine live in store/areaOcr.ts.
 */
import type { VRect } from '../geometry';
import type { OcrPage } from './types';
import type { PDFPageProxy } from 'pdfjs-dist';

/** Resolution the area is drawn at for recognition. */
export const AREA_DPI = 300;
/** Longest side and pixel count of the drawn area, so a whole page stays affordable. */
const MAX_SIDE = 5000;
const MAX_PIXELS = 16e6;
/** Words Tesseract is less sure of than this are noise (specks, lines, picture edges). */
const MIN_CONF = 30;

/**
 * How far (view units) the area is widened for recognition: a box drawn through the
 * middle of a line would otherwise give Tesseract half-letters to read.
 */
export const AREA_MARGIN = 12;

/** `box` widened by `margin` on every side: what is drawn and recognised. */
export const padArea = (box: VRect, margin = AREA_MARGIN): VRect => ({
  left: box.left - margin, top: box.top - margin, width: box.width + 2 * margin, height: box.height + 2 * margin,
});

/** Scale (pixels per view unit) to draw `box` at. */
export function areaScale(box: VRect, dpi = AREA_DPI): number {
  let k = dpi / 72;
  const w = Math.max(box.width, 1);
  const h = Math.max(box.height, 1);
  k = Math.min(k, MAX_SIDE / Math.max(w, h));
  k = Math.min(k, Math.sqrt(MAX_PIXELS / (w * h)));
  return k;
}

/** Pixel size of the image for `box` at scale `k`. */
export const areaPixels = (box: VRect, k: number) => ({ width: Math.max(1, Math.round(box.width * k)), height: Math.max(1, Math.round(box.height * k)) });

/**
 * The recognised text of an area and one highlight rect per line, in view
 * space at scale 1. `ocr` is in pixels of the area `box` drawn at scale `k` with
 * its top-left corner at the box's. Only words whose middle lies in `keep` (the
 * area the reader drew, inside `box`) are taken.
 */
export function areaSelection(ocr: OcrPage, box: VRect, k: number, keep: VRect = box): { rects: VRect[]; text: string } {
  const lines: string[] = [];
  const rects: VRect[] = [];
  const inside = (w: OcrPage['lines'][number]['words'][number]) => {
    const x = box.left + (w.box.x0 + w.box.x1) / 2 / k;
    const y = box.top + (w.box.y0 + w.box.y1) / 2 / k;
    return x >= keep.left && x <= keep.left + keep.width && y >= keep.top && y <= keep.top + keep.height;
  };
  for (const line of ocr.lines) {
    const words = line.words.filter((w) => w.conf >= MIN_CONF && w.text.trim() && inside(w));
    if (!words.length) continue;
    lines.push(words.map((w) => w.text.trim()).join(' '));
    const x0 = Math.min(...words.map((w) => w.box.x0));
    const y0 = Math.min(...words.map((w) => w.box.y0));
    const x1 = Math.max(...words.map((w) => w.box.x1));
    const y1 = Math.max(...words.map((w) => w.box.y1));
    // Clip to the box: Tesseract's boxes can reach a pixel or two past the image.
    const left = Math.max(box.left, box.left + x0 / k);
    const top = Math.max(box.top, box.top + y0 / k);
    const right = Math.min(box.left + box.width, box.left + x1 / k);
    const bottom = Math.min(box.top + box.height, box.top + y1 / k);
    rects.push({ left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) });
  }
  return { rects, text: lines.join('\n').trim() };
}

/** The languages to recognise: those last chosen in the OCR dialog, else German and English. */
export function areaLangs(stored: string | null): string[] {
  try {
    const langs = (JSON.parse(stored ?? 'null') as { langs?: unknown } | null)?.langs;
    if (Array.isArray(langs) && langs.length && langs.every((l) => typeof l === 'string' && /^[a-z_]{3,8}$/.test(l))) return langs as string[];
  } catch {
    /* fall through */
  }
  return ['deu', 'eng'];
}

/** A 2D canvas: an HTMLCanvasElement in the browser, @napi-rs/canvas in tests. */
export interface AreaCanvas {
  width: number;
  height: number;
  getContext(type: '2d'): unknown;
}

/**
 * Draw the part of a page under `box` (view space at scale 1, the page shown
 * at `rotation`) on white at scale `k`, without annotations: comments are
 * objects of their own, and recognition is for the page's content.
 */
export async function renderArea(page: PDFPageProxy, rotation: number, box: VRect, k: number, canvas: AreaCanvas, annotationMode: number): Promise<void> {
  const { width, height } = areaPixels(box, k);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  const viewport = page.getViewport({ scale: k, rotation, offsetX: -box.left * k, offsetY: -box.top * k });
  await page.render({ canvas: null, canvasContext: ctx, viewport, annotationMode }).promise;
}
