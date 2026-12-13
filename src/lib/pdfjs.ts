import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { PageGeom, Rect } from './types';
import { normRot } from './geometry';
export { runRect } from './geometry';
import { forgetOffscreen, rememberSource } from './render/offscreen';
import { IMAGE_MAX_AREA_BYTES } from './render/protocol';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
/**
 * One worker for every document: otherwise each getDocument (every edit reloads the
 * document) starts a fresh worker and re-fetches character maps and fonts. Handed to
 * getDocument explicitly, pdf.js never destroys it along with a document.
 */
let sharedWorker: InstanceType<typeof pdfjs.PDFWorker> | null = null;
function worker() {
  if (typeof document === 'undefined') return undefined;
  if (!sharedWorker || sharedWorker.destroyed) sharedWorker = new pdfjs.PDFWorker();
  return sharedWorker;
}

export { pdfjs };
export type { PDFDocumentProxy, PDFPageProxy };

export class PasswordCancelled extends Error {}

/** Character maps and standard font data, served by the pdfjs-assets plugin (see vite.config.ts). */
const ASSETS =
  typeof document === 'undefined'
    ? {}
    : {
        cMapUrl: `${import.meta.env.BASE_URL}pdfjs/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${import.meta.env.BASE_URL}pdfjs/standard_fonts/`,
        // Image decoders (JPEG 2000, JBIG2) and colour management, as WebAssembly.
        wasmUrl: `${import.meta.env.BASE_URL}pdfjs/wasm/`,
        canvasMaxAreaInBytes: IMAGE_MAX_AREA_BYTES,
      };

/** Bytes pdf.js asks for at a time when it reads a document in pieces (openPdfInPieces). */
const PIECE_BYTES = 256 * 1024;

/**
 * Open a document with pdf.js reading `bytes` in pieces, as it would read a file from a
 * server: it asks for the parts it needs (the cross-reference table, the page tree, the
 * objects it is asked about) and the rest stays where it is. For a quick look at a big file
 * that the caller keeps anyway, such as the check of a file about to be saved: opening a
 * 300 MB scan this way reads a few hundred kilobytes instead of copying all of it to the
 * pdf.js worker. Not for drawing pages: every picture would be fetched piece by piece.
 * The caller must not change `bytes` until the document is closed.
 */
export async function openPdfInPieces(
  bytes: Uint8Array,
  askPassword: (retry: boolean) => string | null | Promise<string | null>,
): Promise<{ pdf: PDFDocumentProxy; password?: string }> {
  const range = new pdfjs.PDFDataRangeTransport(bytes.byteLength, null);
  // Each piece is copied as it is sent (a slice), so the caller's buffer is never handed over.
  range.requestDataRange = (begin: number, end: number) => range.onDataRange(begin, bytes.slice(begin, end));
  let password: string | undefined;
  const task = pdfjs.getDocument({ range, rangeChunkSize: PIECE_BYTES, disableAutoFetch: true, disableStream: true, worker: worker(), ...ASSETS });
  task.onPassword = async (update: (pw: string) => void, reason: number) => {
    const pw = await askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (pw === null) {
      task.destroy();
      return;
    }
    password = pw;
    update(pw);
  };
  try {
    return { pdf: await task.promise, password };
  } catch (e) {
    if (password === undefined && (e as Error)?.name === 'PasswordException') throw new PasswordCancelled();
    throw e;
  }
}

/**
 * Open a document with pdf.js. pdf.js transfers the buffer it is given to its
 * worker, so always hand it a copy and keep the original for pdf-lib.
 */
export async function openPdf(
  bytes: Uint8Array,
  askPassword: (retry: boolean) => string | null | Promise<string | null>,
  /**
   * handOver: the caller no longer needs `bytes` (a throwaway document): hand them over
   * without copying. copy: a copy of `bytes` made elsewhere, for pdf.js to take.
   */
  opts: { handOver?: boolean; copy?: Uint8Array | null } = {},
): Promise<{ pdf: PDFDocumentProxy; password?: string }> {
  let password: string | undefined;
  const data = opts.handOver ? bytes : opts.copy ?? bytes.slice();
  const task = pdfjs.getDocument({ data, worker: worker(), ...ASSETS });
  task.onPassword = async (update: (pw: string) => void, reason: number) => {
    const pw = await askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (pw === null) {
      task.destroy();
      return;
    }
    password = pw;
    update(pw);
  };
  try {
    const pdf = await task.promise;
    // Kept for drawing slow pages in the background (render/offscreen.ts); not copied.
    if (!opts.handOver) rememberSource(pdf, bytes, password);
    return { pdf, password };
  } catch (e) {
    if (password === undefined && (e as Error)?.name === 'PasswordException') throw new PasswordCancelled();
    throw e;
  }
}

/** Close a document (pdf.js closes documents through their loading task), also where it is drawn in the background. */
export function closePdf(pdf: PDFDocumentProxy | null | undefined): void {
  if (!pdf) return;
  forgetOffscreen(pdf);
  void pdf.loadingTask.destroy();
}

/** Size of a page pdf.js cannot read (A4): the document still opens, the page shows empty. */
const UNREADABLE_PAGE: PageGeom = { view: [0, 0, 595.28, 841.89], rotation: 0 };

export async function pageGeoms(pdf: PDFDocumentProxy): Promise<PageGeom[]> {
  // All requests at once: the worker answers them in one go instead of one round trip per page.
  // A damaged page must not keep the others from showing, as in pdf.js's own viewer: it gets
  // the size of the page before it.
  const pages = await Promise.allSettled(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
  const geoms: PageGeom[] = [];
  for (const p of pages) {
    geoms.push(p.status === 'fulfilled' ? { view: p.value.view.slice(0, 4) as PageGeom['view'], rotation: normRot(p.value.rotate) } : geoms[geoms.length - 1] ?? UNREADABLE_PAGE);
  }
  if (pages.length && pages.every((p) => p.status === 'rejected')) throw (pages[0] as PromiseRejectedResult).reason;
  return geoms;
}

export interface TextRun {
  str: string;
  /**
   * Box in user space, upright along the text. For turned text (`turn`), the box as if
   * the text were turned upright about the start of its baseline: pass it, or a part of
   * it, through `runRect` for the box on the page.
   */
  rect: Rect;
  /** Text not written left to right: its angle (radians, counter-clockwise) about (x, y). */
  turn?: { angle: number; x: number; y: number };
}

/** Text runs of a page with approximate user-space boxes, for searching. */
export async function pageTextRuns(page: PDFPageProxy): Promise<TextRun[]> {
  const tc = await page.getTextContent();
  const runs: TextRun[] = [];
  for (const item of tc.items) {
    if (!('str' in item) || !item.str) continue;
    const [a, b, , , e, f] = item.transform as number[];
    const fontHeight = Math.hypot(a, b) || item.height;
    const run: TextRun = { str: item.str, rect: { x: e, y: f - fontHeight * 0.2, w: item.width, h: fontHeight * 1.15 } };
    // Turned text (a turned page, a vertical label): the width runs along the baseline.
    const angle = Math.atan2(b, a);
    if (Math.abs(angle) > 1e-3) run.turn = { angle, x: e, y: f };
    runs.push(run);
  }
  return runs;
}

/** Render a page to a canvas at the given scale (rotation as the page specifies). */
export async function renderToCanvas(page: PDFPageProxy, scale: number, opts: { transparent?: boolean } = {}): Promise<HTMLCanvasElement> {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d')!;
  if (!opts.transparent) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  await page.render({ canvas: null, canvasContext: ctx, viewport, ...(opts.transparent ? { background: 'rgba(0,0,0,0)' } : {}) }).promise;
  return canvas;
}

/** Resolve a named or explicit destination to a 0-based page index and optional user-space y (and x, for XYZ). */
export async function resolveDest(pdf: PDFDocumentProxy, dest: unknown): Promise<{ page: number; y?: number; x?: number } | null> {
  const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : (dest as unknown[] | null);
  if (!Array.isArray(explicit) || !explicit.length) return null;
  const [ref, kind, ...args] = explicit as [unknown, { name?: string } | undefined, ...unknown[]];
  const page = typeof ref === 'number' ? ref : await pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
  let y: number | undefined;
  let x: number | undefined;
  if (kind?.name === 'XYZ' && typeof args[0] === 'number') x = args[0];
  if (kind?.name === 'XYZ' && typeof args[1] === 'number') y = args[1];
  else if ((kind?.name === 'FitH' || kind?.name === 'FitBH') && typeof args[0] === 'number') y = args[0];
  return x === undefined ? { page, y } : { page, y, x };
}

/** Number of form fields pdf.js finds in the document (getFieldObjects: a Map since pdf.js 6). */
export async function countFields(pdf: PDFDocumentProxy): Promise<number> {
  const fields: Map<string, unknown> | Record<string, unknown> | null = await pdf.getFieldObjects();
  if (!fields) return 0;
  return fields instanceof Map ? fields.size : Object.keys(fields).length;
}
