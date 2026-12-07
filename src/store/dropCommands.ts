/**
 * Files dropped into the editor (or shared to the installed app): images become a new
 * document, new pages, or pictures on a page, depending on where they were dropped.
 * PDFs and text files keep opening in tabs of their own, except between pages, where
 * PDFs are inserted too. Each drop is one undo step.
 */
import { ops, org } from '../lib/worker';
import type * as OrgT from '../lib/organize';
import { fileBytes, pickFile, readAsDataUrl } from '../lib/download';
import { classifyFiles, defaultPaperSize, isHeicFile, sortByName } from '../lib/dropFiles';
import { placedRects } from '../lib/dropTarget';
import { viewRectToPdf, viewSize } from '../lib/geometry';
import { tf } from '../lib/i18n';
import { pdfNameFor } from '../lib/textImport';
import type { Annotation, Pt } from '../lib/types';
import { normaliseImage, openDropped, openFiles } from './commands';
import { commitInserted, pageCountOf } from './organizeCommands';
import { requirePermission } from './permissions';
import { reportProgress, uid, useStore } from './store';

const S = () => useStore.getState();

/** Where files were dropped: a new document, before page `at`, or onto a page at a view point (scale 1). */
export type DropTarget = { kind: 'new' } | { kind: 'pages'; at: number } | { kind: 'page'; page: number; point: Pt };

type Loaded = { file: File; img: { src: string; width: number; height: number } };

/** Decode the images one after another (progress in the busy bar); the ones that fail are named in a message. */
async function loadImages(files: File[]): Promise<Loaded[]> {
  const ok: Loaded[] = [];
  const failed: File[] = [];
  for (const [i, file] of files.entries()) {
    try {
      ok.push({ file, img: await normaliseImage(await readAsDataUrl(file)) });
    } catch {
      failed.push(file);
    }
    reportProgress(i + 1, files.length);
  }
  if (failed.length) {
    const names = failed.map((f) => f.name).join(', ');
    const heic = failed.every(isHeicFile);
    S().notify(tf(heic ? 'This browser cannot read HEIC photos. Save them as JPEG first: {names}' : 'These images could not be read: {names}', { names }), 'error');
  }
  return ok;
}

function skipped(files: File[]) {
  if (files.length) S().notify(tf('Skipped (not an image or PDF): {names}', { names: files.map((f) => f.name).join(', ') }), 'error');
}

function pageImage(src: string): OrgT.PageImage {
  const [head, data] = src.split(',');
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { data: bytes, png: head.includes('png') };
}

/** One document from images and PDFs, in the given order; images get pages of `size`, turned to match them. */
async function assemble(files: File[], size: [number, number]): Promise<{ bytes: Uint8Array; count: number }> {
  const { images } = classifyFiles(files);
  const loaded = new Map((await loadImages(images)).map((l) => [l.file, l]));
  const o: OrgT.ImagePageOptions = { size, margin: 0 };
  let bytes: Uint8Array | null = null;
  let count = 0;
  const add = async (part: Uint8Array, n: number) => {
    if (!bytes) [bytes, count] = [part, n];
    else [bytes, count] = [(await ops.insertDocument(bytes, part, count)).bytes, count + n];
  };
  let run: OrgT.PageImage[] = [];
  const flush = async () => {
    if (run.length) await add(await org.imagesToDocument(run, o), run.length);
    run = [];
  };
  for (const f of files) {
    const l = loaded.get(f);
    if (l) run.push(pageImage(l.img.src));
    else if (!images.includes(f)) {
      await flush();
      const pdf = await fileBytes(f);
      const n = await pageCountOf(pdf);
      // A clean copy of the pages (not the file itself, with its metadata and settings).
      await add(await ops.extractPages(pdf, Array.from({ length: n }, (_, k) => k)), n);
    }
  }
  await flush();
  return { bytes: bytes ?? new Uint8Array(), count };
}

/** A new document from dropped or shared files: one page per image, PDFs' pages in between (name order). */
export async function newDocumentFromFiles(files: File[]) {
  const sorted = sortByName(files);
  const c = classifyFiles(sorted);
  if (!c.images.length) return openFiles(files);
  skipped(c.other);
  const parts = sorted.filter((f) => c.images.includes(f) || c.pdfs.includes(f));
  await S().run('Creating…', async () => {
    const { bytes, count } = await assemble(parts, defaultPaperSize());
    if (!count) return;
    await S().openInNewTab(bytes, pdfNameFor(parts[0].name));
    // A new, unsaved document.
    useStore.setState({ dirty: true });
  });
  if (c.texts.length) await openFiles(c.texts);
}

/** File › New › From Images: choose images for a new document. */
export async function newFromImages() {
  const files = await pickFile('image/*', true);
  if (files.length) await newDocumentFromFiles(files);
}

/** Insert dropped images (one page each) and PDFs before page `at`; new pages are as large as the page before. */
export async function insertFilesAsPages(files: File[], at: number) {
  const sorted = sortByName(files);
  const c = classifyFiles(sorted);
  skipped([...c.texts, ...c.other]);
  const parts = sorted.filter((f) => c.images.includes(f) || c.pdfs.includes(f));
  if (!parts.length || !requirePermission('assemble')) return;
  await S().run('Inserting pages…', async () => {
    const pos = Math.max(0, Math.min(at, S().pageIds.length));
    const g = S().geoms[Math.max(0, pos - 1)];
    const size: [number, number] = g ? [g.view[2] - g.view[0], g.view[3] - g.view[1]] : defaultPaperSize();
    const inserted = await assemble(parts, size);
    if (!inserted.count) return;
    const { bytes } = await ops.insertDocument(S().bytes!, inserted.bytes, pos);
    await commitInserted(bytes, pos, inserted.count);
    S().notify(tf('Inserted {n} page(s).', { n: inserted.count }), 'info', { undo: true });
  });
}

/**
 * Put dropped images on a page around `point` (view space at scale 1): as comments, or as
 * page content while the Edit Content tool is active (the same rule as pasting).
 */
export async function placeImagesOnPage(files: File[], page: number, point: Pt) {
  const content = S().tool === 'content';
  const images = sortByName(files);
  if (!images.length || !requirePermission(content ? 'modify' : 'annotate')) return;
  await S().run('Placing images…', async () => {
    const loaded = await loadImages(images);
    if (!loaded.length) return;
    const g = S().geoms[page];
    const rects = placedRects(viewSize(g), loaded.map((l) => l.img), point).map((r) => viewRectToPdf(g, r));
    if (content) {
      const { applyContentEdits, imageBytes } = await import('./content');
      await applyContentEdits(page, rects.map((rect, i) => ({ type: 'addImage' as const, rect, image: imageBytes(loaded[i].img.src) })));
    } else {
      const s = S();
      s.checkpoint();
      const pageId = s.pageIds[page];
      const added: Annotation[] = loaded.map((l, i) => ({
        id: uid('annot'), type: 'image', rect: rects[i], rot: g.rotation, src: l.img.src,
        color: '#000000', opacity: 1, author: s.author, createdAt: Date.now(),
      }));
      useStore.setState({
        annotations: { ...S().annotations, [pageId]: [...(S().annotations[pageId] ?? []), ...added] },
        selected: { pageId, id: added[added.length - 1].id },
        dirty: true,
      });
      S().setTool('select');
    }
    if (loaded.length > 1) S().notify(tf('Placed {n} images on page {page}.', { n: loaded.length, page: page + 1 }), 'info', { undo: true });
  });
}

/**
 * Handle a drop. Call from the drop event itself: the files (and, for PDFs opened as they
 * are, their file handles) are only readable during it.
 */
export function routeDrop(dt: DataTransfer, target: DropTarget) {
  const files = Array.from(dt.files);
  if (!files.length) return;
  const c = classifyFiles(files);
  if (target.kind === 'pages' && S().pdf) return void insertFilesAsPages(files, target.at);
  // No images: open PDFs and text files as before (keeping their handles, so Save writes back).
  if (!c.images.length) return openDropped(dt);
  if (target.kind === 'page' && S().pdf) {
    if (c.pdfs.length || c.texts.length) void openFiles([...c.pdfs, ...c.texts]);
    skipped(c.other);
    return void placeImagesOnPage(c.images, target.page, target.point);
  }
  void newDocumentFromFiles(files);
}

