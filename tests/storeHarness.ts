/**
 * Drive the real store in Node: pdf.js (its legacy build, which runs without a DOM) loads
 * each document, and the commands run as they do in the app. A test file that imports this
 * needs, before importing the store:
 *
 *   vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
 *
 * and calls `nodePdfjs()` once (src/lib/pdfjs.ts points the worker at the browser build).
 */
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { useStore } from '../src/store/store';
import type { Annotation, Rect } from '../src/lib/types';

export const S = () => useStore.getState();

/** Run pdf.js's worker code in this thread, from the legacy build. */
export async function nodePdfjs() {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL('node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs').href;
}

/** `n` pages, told apart by their width (200, 201, …) and the text "Page i". */
export async function makeDoc(n: number, o: { title?: string } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < n; i++) {
    const p = doc.addPage([200 + i, 300]);
    p.drawText(`Page ${i + 1}`, { x: 20, y: 250, size: 12, font });
  }
  if (o.title) doc.setTitle(o.title);
  return doc.save();
}

/** Page widths of a file (makeDoc's page numbers, from 0, are width - 200). */
export async function widths(bytes: Uint8Array): Promise<number[]> {
  return (await PDFDocument.load(bytes)).getPages().map((p) => Math.round(p.getWidth()));
}

/** Which makeDoc pages the open document shows, in order. */
export async function order(): Promise<number[]> {
  return (await widths(S().bytes!)).map((w) => w - 200);
}

/** Back to a single empty tab, then open `bytes`. */
export async function openFresh(bytes: Uint8Array, name = 'doc.pdf') {
  for (const t of [...S().tabs]) await S().closeTab(t.id, { force: true });
  useStore.setState({ toast: null, toasts: [], past: [], future: [], selectedPages: [], currentPage: 0 });
  await S().openDocument(bytes, name);
  if (!S().pdf) throw new Error(`could not open ${name}: ${S().toast?.msg ?? 'no message'}`);
}

let seq = 0;
/** A rectangle comment; `tag` goes into its contents so it can be found again. */
export function rectAnnot(tag: string, rect: Rect = { x: 20, y: 20, w: 50, h: 40 }): Annotation {
  return { id: `annot-test-${++seq}`, type: 'rect', rect, width: 2, fill: null, color: '#ff0000', opacity: 1, author: 'Tester', createdAt: Date.UTC(2026, 0, 2), comment: tag };
}

/** The comments' tags on each page, in page order. */
export const tagsByPage = () => S().pageIds.map((id) => (S().annotations[id] ?? []).map((a) => a.comment ?? ''));

/** The last message shown. */
export const lastMessage = () => S().toasts[S().toasts.length - 1] ?? null;
