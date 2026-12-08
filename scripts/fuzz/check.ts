/**
 * One damaged file through the real app, in a child process of run.ts (which kills it when a
 * file hangs or uses too much memory): open it with the store as the Open command does, draw
 * and read its pages and panes as the viewer does, add a comment, build the file Save writes,
 * and open that again.
 *
 * Refusing a damaged file is fine (the app shows a message). What counts against a file:
 * - open: pdf.js can show the file, but opening it in the app fails;
 * - save: the file opened for editing, but Save fails;
 * - reopen: the saved file does not open again, or not for editing, or has other pages;
 * - unhandled: an error nobody caught (in the browser: a broken state or a dead worker);
 * and, from run.ts: timeout (a hang) and crash (out of memory, a stack overflow that killed the process).
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as pdfjs from 'pdfjs-dist';
import { setFontSource } from '../../src/lib/fonts';
import { setSubsetWasmLoader } from '../../src/lib/subset';
import { readOutline } from '../../src/lib/outline';
import { listAttachments } from '../../src/lib/attachments';
import { getFormFields } from '../../src/lib/forms';
import { buildFileForSave } from '../../src/store/commands';
import { editingChecked, hasSignatures, useStore } from '../../src/store/store';
import { useAsk } from '../../src/lib/ask';
import type { Annotation } from '../../src/lib/types';

export interface CaseResult {
  file: string;
  /** The app opened it; for editing or read-only. */
  opened?: 'editable' | 'read-only';
  /** Why the app refused it (fine for a damaged file). */
  refused?: string;
  saved?: boolean;
  /** Timed out, and pdf.js alone hangs on it too (run.ts): pdf.js's issue, not counted as a failure. */
  pdfjsHangs?: boolean;
  fail: string[];
  ms: number;
}

const require = createRequire(import.meta.url);
const canvas = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas');
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;

const fontFiles: Record<string, string> = {
  sans: 'public/fonts/NotoSans-Regular.ttf',
  sansBold: 'public/fonts/NotoSans-Bold.ttf',
  symbols: 'public/fonts/NotoSansSymbols2-Regular.ttf',
};
setFontSource(async (key) => (fontFiles[key] ? new Uint8Array(await readFile(fontFiles[key])) : null));
setSubsetWasmLoader(() => readFile(require.resolve('harfbuzzjs/dist/harfbuzz-subset.wasm')));

const S = () => useStore.getState();
const short = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200);
const MAX_PIXELS = 1_000_000;

/** Errors nobody caught while the current file was checked. */
let stray: string[] = [];
process.on('unhandledRejection', (e) => {
  // In Node, pdf.js's worker runs in this process: its own stray rejections (on damaged
  // objects) land here, while in the browser they stay in the worker and harm nothing.
  if (/[\\/]pdfjs-dist[\\/]/.test(String((e as Error)?.stack ?? ''))) return;
  stray.push(`unhandled: ${short(e)}`);
});
process.on('uncaughtException', (e) => stray.push(`unhandled: ${short(e)}`));
// Questions (a password for a file that looks encrypted, confirmations) are cancelled.
useAsk.subscribe((s) => {
  for (const q of s.queue) q.resolve(null);
});
// The app logs every failure it handles (console.error/warn): not of interest here.
console.error = console.warn = console.log = () => {};

async function closeAll() {
  for (const t of [...S().tabs]) await S().closeTab(t.id, { force: true });
  useStore.setState({ toast: null, toasts: [], past: [], future: [] });
}

/** Whether pdf.js alone can open the file and read a page of it (as its own viewer would show it). */
async function pdfjsOpens(bytes: Uint8Array): Promise<boolean> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  try {
    const pdf = await task.promise;
    const pages = await Promise.allSettled(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
    return pages.some((p) => p.status === 'fulfilled');
  } catch {
    return false;
  } finally {
    await task.destroy();
  }
}

/** What the viewer and the side panes ask of an open document. Their errors are handled in the app. */
async function view(bytes: Uint8Array) {
  const pdf = S().pdf!;
  for (let n = 1; n <= Math.min(pdf.numPages, 3); n++) {
    try {
      const page = await pdf.getPage(n);
      // Drawn: the first page (a page takes up to seconds when a damaged image claims to be huge).
      if (n === 1) {
        const vp1 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: Math.min(1, Math.sqrt(MAX_PIXELS / Math.max(1, vp1.width * vp1.height))) });
        const c = canvas.createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
        await page.render({ canvas: c as unknown as HTMLCanvasElement, viewport: vp, annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS }).promise;
      }
      await page.getTextContent();
      await page.getAnnotations();
    } catch {
      // The viewer shows the page as far as it could be drawn.
    }
  }
  await Promise.allSettled([pdf.getOutline(), pdf.getAttachments(), pdf.getMetadata(), readOutline(bytes), listAttachments(bytes), getFormFields(bytes)]);
}

const comment = (): Annotation => ({ id: `fuzz-${Date.now()}`, type: 'rect', rect: { x: 20, y: 20, w: 50, h: 40 }, width: 2, fill: null, color: '#ff0000', opacity: 1, author: 'Fuzz', createdAt: Date.UTC(2026, 0, 2), comment: 'fuzz' });

export async function checkCase(path: string, file: string): Promise<CaseResult> {
  const t0 = Date.now();
  const fail: string[] = [];
  const r: CaseResult = { file, fail, ms: 0 };
  stray = [];
  const bytes = new Uint8Array(await readFile(path));
  try {
    await closeAll();
    // 1. Open, as File › Open does (it shows the error when this throws).
    try {
      await S().openDocument(bytes, file);
    } catch (e) {
      r.refused = short(e);
      if (await pdfjsOpens(bytes)) fail.push(`open: ${r.refused}`);
      return r;
    }
    if (!S().pdf) {
      // Cancelled at the password prompt (a damaged file can look encrypted with a password).
      r.refused = 'password';
      return r;
    }
    r.opened = S().editable ? 'editable' : 'read-only';
    const pages = S().pdf!.numPages;

    // 2. Look at it as the viewer and the panes do, while the editor reads it in the background.
    await view(S().bytes!);
    await editingChecked(S());
    if (!S().editable) {
      r.opened = 'read-only';
      return r;
    }

    // 3. Edit and save: add a comment, build what Save writes.
    await hasSignatures(S());
    S().addAnnotation(0, comment());
    let out: Uint8Array;
    try {
      out = await buildFileForSave();
      r.saved = true;
    } catch (e) {
      fail.push(`save: ${short(e)}`);
      return r;
    }

    // 4. The saved file opens again, for editing, with the same pages.
    await closeAll();
    try {
      await S().openDocument(out, `saved-${file}`);
      if (!S().pdf) fail.push('reopen: asks for a password');
      else if (!S().editable) fail.push('reopen: opens read-only');
      else if (S().pdf!.numPages !== pages) fail.push(`page count: ${S().pdf!.numPages} after saving instead of ${pages}`);
    } catch (e) {
      fail.push(`reopen: ${short(e)}`);
    }
    return r;
  } finally {
    fail.push(...new Set(stray));
    r.ms = Date.now() - t0;
  }
}

// As a child process: check the files the parent sends, one at a time.
if (process.send) {
  process.on('message', async (m: { path: string; file: string }) => {
    let res: CaseResult;
    try {
      res = await checkCase(m.path, m.file);
    } catch (e) {
      res = { file: m.file, fail: [`crash: ${short(e)}`], ms: 0 };
    }
    process.send!(res);
  });
  process.send({ ready: true });
  // Keep this module running while the parent sends files: vite-node closes its server once the
  // entry module has finished, and the app loads modules on demand (import()) as it goes.
  await new Promise((done) => process.on('disconnect', done));
}
