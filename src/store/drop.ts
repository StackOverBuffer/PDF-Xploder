/**
 * Where dropped files go (see dropCommands.ts, loaded when images are dropped). Kept small:
 * it is part of the start-up bundle, because the files, and the handles of PDFs opened as
 * they are, can only be read during the drop event itself.
 */
import { classifyFiles } from '../lib/dropFiles';
import type { Pt } from '../lib/types';
import { openDropped, openFiles } from './commands';
import { useStore } from './store';

/** Where files were dropped: a new document, before page `at`, or onto a page at a view point (scale 1). */
export type DropTarget = { kind: 'new' } | { kind: 'pages'; at: number } | { kind: 'page'; page: number; point: Pt };

const commands = () => import('./dropCommands');

/** Handle a drop. Call from the drop event itself. */
export function routeDrop(dt: DataTransfer, target: DropTarget) {
  const files = Array.from(dt.files);
  if (!files.length) return;
  const c = classifyFiles(files);
  const open = !!useStore.getState().pdf;
  if (target.kind === 'pages' && open) return void commands().then((m) => m.insertFilesAsPages(files, target.at));
  // No images: open PDFs and text files as before (keeping their handles, so Save writes back).
  if (!c.images.length) return openDropped(dt);
  if (target.kind === 'page' && open) {
    // The images first: opening the PDFs makes their tab the active one, and the images
    // belong on the page they were dropped on.
    return void commands().then(async (m) => {
      m.skipped(c.other);
      await m.placeImagesOnPage(c.images, target.page, target.point);
      if (c.pdfs.length || c.texts.length) await openFiles([...c.pdfs, ...c.texts]);
    });
  }
  void commands().then((m) => m.newDocumentFromFiles(files));
}

/** File › New › From Images. */
export const newFromImages = () => void commands().then((m) => m.newFromImages());
