/**
 * Compare documents, the pdf.js side: read the words of every page, place them on
 * the page as displayed, and render page pairs for the comparison of their pictures.
 */
import type { PDFDocumentProxy, PDFPageProxy } from './pdfjs';
import { renderToCanvas } from './pdfjs';
import { appearanceOnly, excerpt, pageWords, rasterDiff, type Change, type PagePair, type PlacedWord, type RasterDiff, type TextItemLike, type Word } from './compare';
import type { Rect } from './types';

/** One page as displayed at 100% (its rotation applied). */
export interface PageFrame {
  width: number;
  height: number;
  /** A user-space box as fractions (0–1) of the page as displayed. */
  toFraction(r: Rect): Rect;
}

export interface ReadDoc {
  words: Word[];
  frames: PageFrame[];
  /** Words of each page, placed as fractions of the page. */
  placed: PlacedWord[][];
}

function frameOf(page: PDFPageProxy): PageFrame {
  const vp = page.getViewport({ scale: 1 });
  return {
    width: vp.width,
    height: vp.height,
    toFraction(r) {
      const [x1, y1] = vp.convertToViewportPoint(r.x, r.y) as number[];
      const [x2, y2] = vp.convertToViewportPoint(r.x + r.w, r.y + r.h) as number[];
      const x = Math.min(x1, x2);
      const y = Math.min(y1, y2);
      return { x: x / vp.width, y: y / vp.height, w: Math.abs(x2 - x1) / vp.width, h: Math.abs(y2 - y1) / vp.height };
    },
  };
}

export class Cancelled extends Error {}

/** Read every page's words and frame. */
export async function readDoc(pdf: PDFDocumentProxy, signal: AbortSignal, progress: (done: number) => void): Promise<ReadDoc> {
  const words: Word[] = [];
  const frames: PageFrame[] = [];
  const placed: PlacedWord[][] = [];
  for (let i = 0; i < pdf.numPages; i++) {
    if (signal.aborted) throw new Cancelled();
    let page: PDFPageProxy | null = null;
    try {
      page = await pdf.getPage(i + 1);
    } catch {
      /* a damaged page compares as empty */
    }
    const frame = page ? frameOf(page) : { width: 595, height: 842, toFraction: (r: Rect) => r };
    let list: Word[] = [];
    if (page) {
      const tc = await page.getTextContent().catch(() => ({ items: [] }));
      list = pageWords(tc.items.filter((it) => 'str' in it) as TextItemLike[], i);
    }
    words.push(...list);
    frames.push(frame);
    placed.push(list.map((w) => ({ text: w.text, box: frame.toFraction(w.rects[0]) })));
    progress(i + 1);
  }
  return { words, frames, placed };
}

/** Width in pixels the pictures of a page pair are compared at (about 90 dpi for A4). */
const RASTER_WIDTH = 750;

export interface PairPictures {
  width: number;
  height: number;
  old: ImageData;
  new: ImageData;
  /** The pages have different proportions: their pictures cannot be laid over each other. */
  sizeDiffers: boolean;
}

/** Render both pages of a pair at the same width, on white. */
export async function renderPair(oldPdf: PDFDocumentProxy, newPdf: PDFDocumentProxy, pair: PagePair, width = RASTER_WIDTH): Promise<PairPictures> {
  const [po, pn] = await Promise.all([oldPdf.getPage(pair.old! + 1), newPdf.getPage(pair.new! + 1)]);
  const vo = po.getViewport({ scale: 1 });
  const vn = pn.getViewport({ scale: 1 });
  const [co, cn] = await Promise.all([renderToCanvas(po, width / vo.width), renderToCanvas(pn, width / vn.width)]);
  const w = Math.min(co.width, cn.width);
  const h = Math.min(co.height, cn.height);
  const sizeDiffers = Math.abs(vo.height / vo.width - vn.height / vn.width) > 0.02;
  const read = (c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(0, 0, w, h);
  const out = { width: w, height: h, old: read(co), new: read(cn), sizeDiffers };
  co.width = cn.width = 0;
  return out;
}

export interface AppearanceResult {
  diff: RasterDiff | null;
  changes: Omit<Change, 'id'>[];
}

/**
 * Compare the pictures of a page pair: the areas whose words are the same on both pages
 * become changes of their own (a picture, a line, a colour changed).
 */
export async function compareAppearance(oldPdf: PDFDocumentProxy, newPdf: PDFDocumentProxy, pair: PagePair, oldDoc: ReadDoc, newDoc: ReadDoc): Promise<AppearanceResult> {
  const pics = await renderPair(oldPdf, newPdf, pair);
  const base = { pageOld: pair.old, pageNew: pair.new, oldWords: [], newWords: [] };
  if (pics.sizeDiffers) return { diff: null, changes: [{ ...base, kind: 'appearance', area: { x: 0, y: 0, w: 1, h: 1 } }] };
  const diff = rasterDiff(pics.old.data, pics.new.data, pics.width, pics.height);
  const changes = diff.areas
    .filter((area) => appearanceOnly(area, oldDoc.placed[pair.old!] ?? [], newDoc.placed[pair.new!] ?? []))
    .map((area) => ({ ...base, kind: 'appearance' as const, area }));
  return { diff, changes };
}

/** Text of a change for the list and for screen readers. */
export function changeText(c: Change, t: (s: string) => string): string {
  // Quotation marks as the language writes them.
  const q = (s: string) => t('“{text}”').replace('{text}', s);
  const o = q(excerpt(c.oldWords));
  const n = q(excerpt(c.newWords));
  switch (c.kind) {
    case 'replace': return `${o} → ${n}`;
    case 'delete': return `${t('Deleted')}: ${o}`;
    case 'insert': return `${t('Inserted')}: ${n}`;
    case 'appearance': return c.area && c.area.w === 1 && c.area.h === 1 ? t('Page size changed') : t('Picture or layout changed');
    case 'pageRemoved': return t('Page only in the old document');
    case 'pageAdded': return t('Page only in the new document');
  }
}
