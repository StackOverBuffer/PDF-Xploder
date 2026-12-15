/** User-level commands: glue between UI, the store and pdf operations. */
import type * as OpsT from '../lib/pdfOps';
import * as forms from '../lib/forms';
import { allowCancel, annotationsByPage, hasSignatures, reportProgress, uid, useStore, whenIdle } from './store';
import { rememberRecent, type RecentFile } from './session';
import { baseName, downloadBlob, fileBytes, pickFile, readAsDataUrl } from '../lib/download';
import { viewRectToPdf, viewSize } from '../lib/geometry';
import { ops, opsForOutput, org, secForOutput } from '../lib/worker';
import { OPEN_ACCEPT, TEXT_ACCEPT, isPdfFile, pdfNameFor, textKind } from '../lib/textImport';
import { requirePermission } from './permissions';
import { formDisplay } from './formScriptState';
import { tf, tr, useLang } from '../lib/i18n';
import { defaultDateFormat } from '../lib/formDates';
import { ask, askText, choose } from '../lib/ask';
import { checkSavedFile, describeProblemForReport, fieldNames, type SaveExpectation, type SaveProblem } from '../lib/saveCheck';
import { crashReport } from '../lib/crashReport';
import { currentStamp, diskState, droppedHandles, ensureWritable, pickPdfHandles, pickSaveHandle, stampOf, writeToHandle } from '../lib/fileAccess';
import type { SignOptions } from '../lib/signature';
import { closePdf, countFields, openPdf, renderToCanvas, type PDFPageProxy } from '../lib/pdfjs';
import { encodeTiff } from '../lib/tiff';
import { zip, type ZipEntry } from '../lib/zip';
import { IMAGE_MAX_AREA_BYTES } from '../lib/render/protocol';
import type { Annotation, Rect } from '../lib/types';

const S = () => useStore.getState();

/** Indices that page commands act on: the thumbnail selection, else the current page. */
export function targetPages(): number[] {
  const s = S();
  return s.selectedPages.length ? [...s.selectedPages].sort((a, b) => a - b) : [s.currentPage];
}

/** A Markdown or text file as a new PDF document (pages of `pageSize`, A4 by default). */
export async function textFileToPdf(f: File, pageSize?: [number, number]): Promise<Uint8Array> {
  const text = await f.text();
  const title = f.name.replace(/\.[^.]+$/, '');
  return textKind(f) === 'markdown' ? org.markdownToPdf(text, { pageSize }) : org.textToPdf(text, { pageSize, title });
}

/** Open PDF files, each in its own tab (like PDF-XChange). Markdown and text files are converted to new PDFs. */
export async function openFiles(files: File[], handles: (FileSystemFileHandle | null)[] = []) {
  const usable = files.map((file, i) => ({ file, handle: handles[i] ?? null })).filter(({ file: f }) => isPdfFile(f) || textKind(f));
  if (!usable.length) return S().notify('Please choose a PDF, Markdown or text file.', 'error');
  for (const { file: f, handle } of usable) {
    // Files can arrive while a command runs (dropped, or opened from the system): wait for it.
    await whenIdle();
    if (!isPdfFile(f)) {
      // A new document: Save must not write the PDF into the Markdown file, so no handle.
      await S().run('Converting…', async () => S().openInNewTab(await textFileToPdf(f), pdfNameFor(f.name)));
      continue;
    }
    await S().run('Opening…', async () => S().openInNewTab(await fileBytes(f), f.name, { handle, stamp: handle ? stampOf(f) : null }));
    if (S().fileName === f.name && S().pdf) rememberRecent(f.name, handle);
  }
}

/** Reopen a file from the recent list (with its handle where the browser keeps one). */
export async function openRecent(r: RecentFile) {
  const h = r.handle as (FileSystemFileHandle & { requestPermission?(o: { mode: 'read' }): Promise<PermissionState> }) | undefined;
  if (h) {
    try {
      if (h.requestPermission && (await h.requestPermission({ mode: 'read' })) !== 'granted') return;
      return await openFiles([await h.getFile()], [h]);
    } catch {
      // Moved or deleted: fall through to choosing it again.
    }
  }
  S().notify(tf('Choose “{name}” again: this browser cannot reopen files by itself.', { name: r.name }));
  await openFromDialog();
}

/** Open dropped files, keeping their file handles where the browser provides them. Call from the drop event itself. */
export function openDropped(dt: DataTransfer) {
  const files = Array.from(dt.files);
  void droppedHandles(dt).then((handles) => openFiles(files, handles.length === files.length ? handles : []));
}

export async function openFromDialog() {
  const picked = await pickPdfHandles();
  if (picked) {
    if (picked.length) await openFiles(picked.map((p) => p.file), picked.map((p) => p.handle));
    return;
  }
  const files = await pickFile(OPEN_ACCEPT, true);
  if (files.length) await openFiles(files);
}

/** Open a downloaded PDF in a new tab (File › Open › From web address; no file to save back to, so Save asks where). */
export async function openDownloadedPdf(bytes: Uint8Array, name: string) {
  await whenIdle();
  await S().run('Opening…', () => S().openInNewTab(bytes, name));
}

/** A pasted PDF link: the file is downloaded and opened in a new tab. */
export async function openPdfFromUrl(url: URL) {
  const { fetchPdfFromUrl, pdfUrlMessage } = await import('../lib/pdfUrl');
  const { ImageUrlError } = await import('../lib/imageUrl');
  const file = await S().run('Downloading…', async (signal) => {
    allowCancel();
    try {
      return await fetchPdfFromUrl(url, { signal });
    } catch (e) {
      if (signal.aborted) throw e;
      S().notify(tf(pdfUrlMessage(e), { status: e instanceof ImageUrlError ? (e.status ?? '') : '' }), 'error');
      return undefined;
    }
  });
  if (file) await openDownloadedPdf(file.bytes, file.name);
}

/** File › New › From Markdown or Text: convert files into new documents. */
export async function newFromTextFiles() {
  const files = await pickFile(TEXT_ACCEPT, true);
  if (files.length) await openFiles(files);
}

export async function newDocument() {
  await S().run('Creating…', async () => S().openInNewTab(await ops.createBlankDocument(), tr('Untitled') + '.pdf'));
}

/** The document bytes with pending form edits applied (annotations not included). */
export async function currentBytes(): Promise<Uint8Array> {
  const s = S();
  return Object.keys(s.formValues).length ? ops.setFormValues(s.bytes!, s.formValues, { display: formDisplay(s.formValues) }) : s.bytes!;
}

/** The document with annotations and form values, unencrypted (for print, export, extract…). */
export async function buildOutput(flatten = false, forOutput = false): Promise<Uint8Array> {
  return (forOutput ? opsForOutput : ops).exportWithAnnotations(await currentBytes(), annotationsByPage(S()), { flatten, author: S().author, privateData: S().privateData });
}

/**
 * The bytes to write when saving. An unchanged document is written back
 * byte-for-byte, so signatures and encryption survive; otherwise the
 * document is rebuilt and the security settings applied.
 *
 * The last step runs with opsForOutput or secForOutput: the editing worker keeps no
 * copy of a file that only leaves the editor. Steps before it keep theirs, so the next
 * step finds the file in the worker instead of getting a copy.
 */
export async function buildFileForSave(): Promise<Uint8Array> {
  const s = S();
  if (unchangedSinceOpen()) return s.originalBytes!;
  // The user agreed to break the signatures (confirmBreakingSignatures): they are cleared
  // rather than left behind as broken ones.
  const dropSignatures = await hasSignatures(s);
  // Untouched security: encrypt exactly like the opened file (works without the owner password).
  const encrypt = s.securityChanged ? !!s.security : !!(s.keepEncryption && s.originalBytes);
  let out = await buildOutput(false, !dropSignatures && !encrypt);
  if (dropSignatures) out = await (encrypt ? ops : opsForOutput).dropStaleSignatures(out);
  if (s.securityChanged) return s.security ? secForOutput.encrypt(out, s.security) : out;
  if (s.keepEncryption && s.originalBytes) return secForOutput.reencryptLike(out, s.originalBytes, s.keepEncryption.password);
  return out;
}

/** Ask before a save that would invalidate digital signatures. */
async function confirmBreakingSignatures(): Promise<boolean> {
  const s = S();
  if (!s.dirty) return true;
  // A save right after opening may come before the signature check has ended: wait for it.
  if (!(await hasSignatures(s))) return true;
  return ask({ title: 'Signed document', message: tr('This document is digitally signed. Saving your changes rewrites the file, which invalidates the existing signatures: they are removed, and their fields can be signed again. Continue?'), ok: 'Save anyway', danger: true });
}

/** The opened bytes are still exactly the document (nothing edited or saved since). */
function unchangedSinceOpen(): boolean {
  const s = S();
  return !s.dirty && !s.savedOnce && !!s.originalBytes;
}

/**
 * PDF/A-1 forbids transparency, which highlights and see-through comments need. The file
 * still claims PDF/A-1, so validators reject it: say so instead of failing silently.
 */
function warnPdfA1Transparency() {
  const s = S();
  if (s.pdfA !== '1') return;
  const all = Object.values(s.annotations).flat();
  if (!all.some((a) => a.type === 'highlight' || a.opacity < 1)) return;
  s.notify(tr('This file claims PDF/A-1, which does not allow transparency: its highlights and see-through comments make it fail PDF/A-1 validation.'), 'error');
}

/** What the saved file must hold: the editor's pages, comments and form fields. */
async function saveExpectation(): Promise<SaveExpectation> {
  const s = S();
  const fields = s.pdf ? await fieldNames(s.pdf).catch(() => []) : [];
  const passwords = [s.security?.userPassword, s.keepEncryption?.password, s.lock?.userPassword].filter((p): p is string => typeof p === 'string');
  return { pages: s.pageIds.length, commentsPerPage: annotationsByPage(s).map((l) => l.length), fields, passwords };
}

/** The problem in the user's language. */
function problemMessage(p: SaveProblem): string {
  switch (p.kind) {
    case 'unreadable':
      return tr('The new file could not be read back.');
    case 'password':
      return tr('The new file does not open with its password.');
    case 'pages':
      return tf('The new file has {found} pages instead of {expected}.', { found: p.found, expected: p.expected });
    case 'comments':
      return tf('Comments are missing on page {page} of the new file.', { page: p.page });
    case 'fields': {
      const names = p.missing.slice(0, 5).join(', ') + (p.missing.length > 5 ? ', …' : '');
      return tf('Form fields are missing from the new file: {names}.', { names });
    }
  }
}

/**
 * The new file failed its check: nothing was written or downloaded. Say so, offer the new
 * file as a separate download (to look at, or to keep anyway) and an error report to copy.
 */
async function saveCheckFailed(out: Uint8Array, problem: SaveProblem, handle: FileSystemFileHandle | null, name: string) {
  console.warn('The saved file failed its check', problem);
  const report = crashReport({
    area: `save check (${handle ? 'write to file' : 'download'})`,
    error: { name: 'SaveCheckError', message: describeProblemForReport(problem) },
  });
  const kept = handle
    ? tf('“{name}” was left unchanged.', { name: handle.name })
    : tr('The file was not downloaded.');
  const download = await ask({
    title: 'Save check failed',
    message: `${tr('PDF-Xploder reads every file back before saving it, and this one did not pass:')} ${problemMessage(problem)}\n\n${kept} ${tr('Your changes are still open here. You can download the new file separately to look at it.')}`,
    ok: 'Download new file',
    cancel: 'Close',
    extra: {
      label: 'Copy error report',
      done: 'Copied',
      run: () => navigator.clipboard.writeText(report).then(() => true, () => false),
    },
  });
  if (download) downloadBlob(out, `${baseName(name)}-${tr('unchecked')}.pdf`);
}

/** Build the file and write it to `handle`, or download it as `name` when there is none or writing fails. */
async function writeOut(handle: FileSystemFileHandle | null, name: string) {
  let failed: { out: Uint8Array; problem: SaveProblem } | null = null;
  await S().run('Saving…', async () => {
    // The file as opened goes back byte for byte: there is nothing new to check.
    const verbatim = unchangedSinceOpen();
    const expect = verbatim ? null : await saveExpectation();
    const out = await buildFileForSave();
    if (expect) {
      const problem = await checkSavedFile(out, expect).catch((e): SaveProblem => ({ kind: 'unreadable', error: String(e) }));
      if (problem) {
        failed = { out, problem };
        return;
      }
    }
    warnPdfA1Transparency();
    if (handle) {
      try {
        await writeToHandle(handle, out);
        // What the file looks like now: a later Save compares with this to notice changes made elsewhere.
        useStore.setState({ fileHandle: handle, fileName: handle.name, fileStamp: await currentStamp(handle) });
        rememberRecent(handle.name, handle);
        S().markSaved();
        S().notify(tf('Saved to {name}', { name: handle.name }));
        return;
      } catch (e) {
        console.warn('Writing to the file failed', e);
        S().notify('Could not write to the file, so a copy was downloaded instead.', 'error');
      }
    }
    useStore.setState({ fileName: name });
    downloadBlob(out, name);
    S().markSaved();
  });
  const f = failed as { out: Uint8Array; problem: SaveProblem } | null;
  if (f) await saveCheckFailed(f.out, f.problem, handle, name);
}

/** Save: write back to the opened file where the browser allows it (Chrome, Edge), else download. */
export async function save() {
  const s = S();
  if (!s.bytes || !(await confirmBreakingSignatures())) return;
  // Ask for write access first, while the key press or click still counts as a user gesture.
  const handle = s.fileHandle && (await ensureWritable(s.fileHandle)) ? s.fileHandle : null;
  if (handle && !(await confirmOverwrite(handle))) return;
  await writeOut(handle, S().fileName || 'document.pdf');
}

/**
 * Before Save writes back to the opened file: when it was changed (by another program, or this
 * document open in another window) or moved since it was opened or last saved here, ask instead
 * of silently replacing it. Returns true to go on writing; false when the user cancelled or
 * chose Save As instead (which then runs).
 */
async function confirmOverwrite(handle: FileSystemFileHandle): Promise<boolean> {
  const state = await diskState(handle, S().fileStamp);
  if (state === 'same') return true;
  const name = handle.name;
  if (state === 'missing') {
    // The handle points to where the file was: the browser cannot write there any more
    // (createWritable fails with NotFoundError), so the only way on is to pick a place.
    const again = await ask({
      title: 'File not found',
      message: tf('“{name}” was moved, renamed or deleted since you opened it, so it cannot be saved in its old place. Choose where to save it.', { name }),
      ok: 'Save as',
    });
    if (again) await saveAs();
    return false;
  }
  const answer = await choose({
    title: 'File changed on disk',
    message: tf('“{name}” was changed outside this window since you opened it (by another program, or in another PDF-Xploder window). Saving replaces those changes with your version. Use Save As to keep both.', { name }),
    ok: 'Overwrite',
    alt: 'Save as',
    danger: true,
  });
  if (answer === 'alt') await saveAs();
  return answer === 'ok';
}

/** Save a copy with all comments burnt into the pages (keeps the editing session as is). */
export async function saveFlattenedCopy() {
  if (!S().bytes) return;
  await S().run('Saving…', async () => {
    downloadBlob(await buildOutput(true), `${baseName(S().fileName || 'document')}-flattened.pdf`);
  });
}

/** Save As: a save dialog where available (later saves go to the new file), else ask for a name and download. */
export async function saveAs() {
  if (!S().bytes) return;
  const suggested = S().fileName || 'document.pdf';
  const handle = await pickSaveHandle(suggested);
  if (handle === undefined) return;
  if (handle) {
    if (!(await confirmBreakingSignatures())) return;
    return writeOut(handle, handle.name);
  }
  const name = (await askText({ title: 'Save as', message: tr('File name'), value: suggested, ok: 'Save' }))?.trim();
  if (!name) return;
  if (!(await confirmBreakingSignatures())) return;
  // A downloaded copy: later saves must not overwrite the file opened before.
  useStore.setState({ fileHandle: null });
  await writeOut(null, /\.pdf$/i.test(name) ? name : `${name}.pdf`);
}

/** Print: open the print dialog (pages, paper, scaling, pages per sheet). */
export async function print() {
  if (!S().pdf || !requirePermission('print')) return;
  // Loaded lazily: the dialogs import this module.
  (await import('../components/Dialogs')).useDialog.getState().show('print');
}

// ---------------------------------------------------------------- pages

export async function rotate(delta: number, pages = targetPages()) {
  if (!requirePermission('assemble')) return;
  await S().run('Rotating…', async () => S().commitBytes(await ops.rotatePages(S().bytes!, pages, delta)));
}

export async function deletePages(pages = targetPages()) {
  if (!requirePermission('assemble')) return;
  if (pages.length >= S().pageIds.length) return S().notify('A document must keep at least one page.', 'error');
  // No question first: the message that follows offers Undo.
  const done = await S().run('Deleting…', async () => {
    const ids = S().pageIds.filter((_, i) => !pages.includes(i));
    await S().commitBytes(await ops.deletePages(S().bytes!, pages), ids);
    S().setSelectedPages([]);
    return true;
  });
  if (done) S().notify(tf('Deleted {n} page(s).', { n: pages.length }), 'info', { undo: true });
}

export async function insertBlank(after = S().currentPage) {
  if (!requirePermission('assemble')) return;
  await S().run('Inserting…', async () => {
    const ids = [...S().pageIds];
    ids.splice(after + 1, 0, uid('page'));
    await S().commitBytes(await ops.insertBlankPage(S().bytes!, after + 1), ids);
    S().goToPage(after + 1);
  });
}

export async function duplicate(pages = targetPages()) {
  if (!requirePermission('assemble')) return;
  await S().run('Duplicating…', async () => {
    const s = S();
    const ids: string[] = [];
    const annotations = { ...s.annotations };
    s.pageIds.forEach((id, i) => {
      ids.push(id);
      if (pages.includes(i)) {
        const copy = uid('page');
        ids.push(copy);
        annotations[copy] = (s.annotations[id] ?? []).map((a) => ({ ...a, id: uid('annot') }));
      }
    });
    await S().commitBytes(await ops.duplicatePages(s.bytes!, pages), ids, annotations);
  });
}

/** Move the given pages so they sit before position `to` (in the original numbering). */
export async function movePages(pages: number[], to: number) {
  if (!requirePermission('assemble')) return;
  const n = S().pageIds.length;
  const moving = [...new Set(pages)].sort((a, b) => a - b);
  const rest = Array.from({ length: n }, (_, i) => i).filter((i) => !moving.includes(i));
  const insertAt = rest.filter((i) => i < to).length;
  const order = [...rest.slice(0, insertAt), ...moving, ...rest.slice(insertAt)];
  if (order.every((v, i) => v === i)) return;
  await S().run('Moving pages…', async () => {
    const ids = order.map((i) => S().pageIds[i]);
    await S().commitBytes(await ops.reorderPages(S().bytes!, order), ids);
    S().setSelectedPages(moving.map((_, k) => insertAt + k));
  });
}

export async function reverseOrder() {
  const n = S().pageIds.length;
  if (!requirePermission('assemble') || n < 2) return;
  await S().run('Reversing…', async () => {
    const order = Array.from({ length: n }, (_, i) => n - 1 - i);
    await S().commitBytes(await ops.reorderPages(S().bytes!, order), order.map((i) => S().pageIds[i]));
  });
}

async function insertPdfBytes(other: Uint8Array, at: number) {
  const { bytes, count } = await ops.insertDocument(S().bytes!, other, at);
  const ids = [...S().pageIds];
  ids.splice(at, 0, ...Array.from({ length: count }, () => uid('page')));
  await S().commitBytes(bytes, ids);
}

export async function insertFromFile(at = S().currentPage + 1) {
  if (!requirePermission('assemble')) return;
  const files = await pickFile('application/pdf,.pdf', true);
  if (!files.length) return;
  await S().run('Inserting pages…', async () => {
    let pos = at;
    for (const f of files) {
      const before = S().pageIds.length;
      await insertPdfBytes(await fileBytes(f), pos);
      pos += S().pageIds.length - before;
    }
  });
}

export async function extract(pages = targetPages()) {
  if (!requirePermission('copy')) return;
  await S().run('Extracting…', async () => {
    const s = S();
    const output = await ops.exportWithAnnotations(await currentBytes(), annotationsByPage(s), { author: s.author, privateData: s.privateData });
    const out = await ops.extractPages(output, pages);
    const label = pages.length === 1 ? `p${pages[0] + 1}` : `p${pages[0] + 1}-${pages[pages.length - 1] + 1}`;
    downloadBlob(out, `${baseName(s.fileName)}-${label}.pdf`);
  });
}

export async function split(every: number) {
  if (every < 1 || !requirePermission('copy')) return;
  await S().run('Splitting…', async () => {
    const s = S();
    const output = await ops.exportWithAnnotations(await currentBytes(), annotationsByPage(s), { author: s.author, privateData: s.privateData });
    const parts = await ops.splitEvery(output, every);
    // Browsers ask to allow (or silently drop) every download but the first: pack several parts into one ZIP.
    const base = baseName(s.fileName);
    if (parts.length === 1) downloadBlob(parts[0], `${base}-part1.pdf`);
    else downloadBlob(zip(parts.map((p, i) => ({ name: `${base}-part${i + 1}.pdf`, data: p }))), `${base}-parts.zip`, 'application/zip');
  });
}

export async function crop(m: OpsT.Margins, pages: number[]) {
  if (!requirePermission('modify')) return;
  await S().run('Cropping…', async () => S().commitBytes(await ops.cropPages(S().bytes!, pages, m)));
}

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'tiff';

const MIME: Record<ImageFormat, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', tiff: 'image/tiff' };
const EXT: Record<ImageFormat, string> = { png: 'png', jpeg: 'jpg', webp: 'webp', tiff: 'tiff' };

/**
 * The scale for rendering at `dpi`, at most as many pixels as a canvas may hold — the
 * same limit the renderer enforces on images it decodes (IMAGE_MAX_AREA_BYTES in
 * render/protocol.ts): 600 dpi on A3 would otherwise be 70 megapixels, which browsers
 * refuse to hand out as one canvas.
 */
export function scaleFor(page: PDFPageProxy, dpi: number): number {
  const v = page.getViewport({ scale: 1 });
  return Math.min(dpi / 72, Math.sqrt(IMAGE_MAX_AREA_BYTES / 4 / (v.width * v.height)));
}

/**
 * Save pages as image files: PNG, JPEG, WebP or TIFF, one file or a ZIP of several.
 * The pages are rendered exactly as the user sees them, comments included: their
 * annotations are flattened into the picture first. `quality` is a percentage and only
 * reaches JPEG and WebP.
 */
export async function exportPageImages(o: { pages: number[]; format: ImageFormat; dpi: number; quality?: number }) {
  if (!requirePermission('copy')) return;
  await S().run('Rendering image…', async () => {
    const s = S();
    const output = await ops.exportWithAnnotations(await currentBytes(), annotationsByPage(s), { author: s.author, privateData: s.privateData });
    const { pdf } = await openPdf(output, () => null);
    const entries: ZipEntry[] = [];
    // The resolution that had to come down to fit the browser's canvas limit, if any.
    let capped = Infinity;
    try {
      for (const [k, p] of o.pages.entries()) {
        reportProgress(k, o.pages.length);
        const page = await pdf.getPage(p + 1);
        const scale = scaleFor(page, o.dpi);
        if (scale < o.dpi / 72) capped = Math.min(capped, scale * 72);
        const canvas = await renderToCanvas(page, scale);
        // The browser encodes PNG, JPEG and WebP; TIFF is written from the pixels directly.
        const bytes =
          o.format === 'tiff'
            ? encodeTiff(canvas.width, canvas.height, canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data, { dpi: Math.round(scale * 72) })
            : new Uint8Array(
                await (await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), MIME[o.format], o.quality === undefined ? undefined : o.quality / 100))).arrayBuffer(),
              );
        if (o.pages.length === 1) downloadBlob(bytes, `${baseName(s.fileName)}-p${p + 1}.${EXT[o.format]}`, MIME[o.format]);
        else entries.push({ name: `page${String(p + 1).padStart(3, '0')}.${EXT[o.format]}`, data: bytes });
      }
    } finally {
      closePdf(pdf);
    }
    if (entries.length) downloadBlob(zip(entries), `${baseName(s.fileName)}-images.zip`, 'application/zip');
    if (capped !== Infinity) S().notify(tf('The resolution was reduced to {n} dpi: the browser limits the size of an image.', { n: Math.floor(capped) }));
  });
}

/** File and snapshot menus: the current page as a PNG, as before. */
export function exportPageImage(page = S().currentPage, dpi = 150) {
  return exportPageImages({ pages: [page], format: 'png', dpi });
}

// ---------------------------------------------------------------- document

export async function watermark(o: OpsT.WatermarkOptions) {
  if (!requirePermission('modify')) return;
  await S().run('Adding watermark…', async () => S().commitBytes(await ops.addWatermark(S().bytes!, o)));
}

export async function headerFooter(o: OpsT.HeaderFooterOptions) {
  if (!requirePermission('modify')) return;
  await S().run('Adding header/footer…', async () => S().commitBytes(await ops.addHeaderFooter(S().bytes!, o)));
}

export async function setMetadata(m: OpsT.Metadata) {
  if (!requirePermission('modify')) return;
  await S().run('Updating properties…', async () => S().commitBytes(await ops.setMetadata(S().bytes!, m)));
}

/** Write the pending form values into the document, optionally flattening the form. */
export async function fillForm(flatten = false) {
  if (!requirePermission(flatten ? 'modify' : 'fillForms')) return;
  // Without fields there is nothing to paint: say so, rather than seem to do nothing (and
  // quietly drop the data of an XFA form, whose fields the app cannot draw).
  if (flatten && S().pdf && !(await countFields(S().pdf!).catch(() => 1))) {
    return S().notify(S().xfa === 'pure' ? 'This XFA form cannot be flattened here: only Adobe programs can draw its fields.' : 'This document has no form fields to flatten.');
  }
  await S().run(flatten ? 'Flattening form…' : 'Updating form…', async () =>
    S().commitBytes(await ops.setFormValues(S().bytes!, S().formValues, { flatten, display: formDisplay(S().formValues) }), undefined, undefined, {}),
  );
}

export function resetFormEdits() {
  const s = S();
  if (!Object.keys(s.formValues).length) return;
  s.checkpoint();
  useStore.setState({ formValues: {} });
}

/** Flatten the current annotations into page content (cannot be edited afterwards, except via undo). */
export async function flattenAnnotations() {
  if (!requirePermission('modify')) return;
  const s = S();
  const byPage = annotationsByPage(s).map((l) => l.filter((a) => a.type !== 'redact'));
  if (byPage.every((l) => !l.length)) return s.notify('There are no annotations to flatten.');
  await s.run('Flattening…', async () => {
    const out = await ops.exportWithAnnotations(s.bytes!, byPage, { flatten: true });
    const remaining: Record<string, Annotation[]> = {};
    for (const [id, list] of Object.entries(s.annotations)) remaining[id] = list.filter((a) => a.type === 'redact');
    await S().commitBytes(out, undefined, remaining);
  });
}

/**
 * Secure redaction: each page carrying redaction marks is flattened (with its
 * other annotations) and rasterised, so the text and graphics underneath are
 * really removed from the file, not just covered up.
 */
export async function applyRedactions() {
  if (!requirePermission('modify')) return;
  const s = S();
  const byPage = annotationsByPage(s);
  const pages = byPage.flatMap((l, i) => (l.some((a) => a.type === 'redact') ? [i] : []));
  if (!pages.length) return s.notify('Mark the areas to redact first: Protect › Mark area.');
  if (!(await ask({ title: 'Apply redactions', message: tf('Apply redactions on {n} page(s)? Those pages will be converted to images: their text will no longer be selectable or searchable.', { n: pages.length }), ok: 'Apply', danger: true }))) return;
  await s.run('Applying redactions…', async () => {
    const flat = await ops.exportWithAnnotations(await currentBytes(), byPage.map((l, i) => (pages.includes(i) ? l : [])), { flatten: true, burnRedactions: true });
    const { pdf } = await openPdf(flat, () => null);
    const images: { index: number; png: Uint8Array }[] = [];
    try {
      for (const [k, i] of pages.entries()) {
        reportProgress(k, pages.length);
        const page = await pdf.getPage(i + 1);
        const canvas = await renderToCanvas(page, scaleFor(page, 200));
        const blob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
        images.push({ index: i, png: new Uint8Array(await blob.arrayBuffer()) });
      }
    } finally {
      closePdf(pdf);
    }
    const { bytes: out, removedFields } = await ops.replacePagesWithImages(s.bytes!, images);
    const annotations = { ...s.annotations };
    for (const i of pages) delete annotations[s.pageIds[i]];
    // Pending values of removed fields must not be written back on save.
    const formValues = Object.fromEntries(Object.entries(S().formValues).filter(([k]) => !removedFields.includes(k)));
    await S().commitBytes(out, undefined, annotations, formValues);
    s.notify(tf('Redacted {n} page(s).', { n: pages.length }));
  });
}

/**
 * Turn the given pages into pictures of themselves: content, form fields and comments
 * become one image each (the machinery of Apply redactions, minus the marks), so nothing
 * on them can be selected, searched or filled in any more.
 */
export async function rasterizePages(indices: number[] = targetPages(), dpi = 200) {
  if (!requirePermission('modify')) return;
  const s = S();
  if (!(await ask({ title: 'Rasterize pages', message: tf('Rasterize {n} page(s)? They become images: their text will no longer be selectable or searchable, and form fields on them are removed. Comments on those pages are burnt into the image.', { n: indices.length }), ok: 'Rasterize', danger: true }))) return;
  await s.run('Rasterizing…', async () => {
    // The comments of the rasterised pages are burnt into the picture first: the replaced
    // pages keep none of their annotations, and losing them silently would be worse.
    const byPage = annotationsByPage(S());
    const flat = await ops.exportWithAnnotations(await currentBytes(), byPage.map((l, i) => (indices.includes(i) ? l : [])), { flatten: true });
    const { pdf } = await openPdf(flat, () => null);
    const images: { index: number; png: Uint8Array }[] = [];
    try {
      for (const [k, i] of indices.entries()) {
        reportProgress(k, indices.length);
        // A blank page rasterises to a blank image, so pages without content need no special case.
        const page = await pdf.getPage(i + 1);
        const canvas = await renderToCanvas(page, scaleFor(page, dpi));
        const blob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
        images.push({ index: i, png: new Uint8Array(await blob.arrayBuffer()) });
      }
    } finally {
      closePdf(pdf);
    }
    const { bytes: out, removedFields } = await ops.replacePagesWithImages(s.bytes!, images);
    const annotations = { ...s.annotations };
    for (const i of indices) delete annotations[s.pageIds[i]];
    // Pending values of removed fields must not be written back on save.
    const formValues = Object.fromEntries(Object.entries(S().formValues).filter(([k]) => !removedFields.includes(k)));
    await S().commitBytes(out, undefined, annotations, formValues);
    s.notify(tf('Rasterized {n} page(s).', { n: indices.length }));
  });
}

// ---------------------------------------------------------------- images & signatures

/** Longest side of a re-encoded image, in pixels. */
const MAX_IMAGE_SIDE = 8000;

/** Load any browser-decodable image as a PNG/JPEG data URL plus its natural size. */
export async function normaliseImage(src: string): Promise<{ src: string; width: number; height: number }> {
  const img = new Image();
  img.src = src;
  await img.decode();
  // PNG and JPEG are kept as they are, without their metadata (EXIF with GPS, XMP…).
  let rotated = false;
  if (/^data:image\/(png|jpe?g)/.test(src)) {
    const { cleanImageDataUrl } = await import('../lib/imageMeta');
    const clean = cleanImageDataUrl(src);
    if (!clean.rotated) return { src: clean.src, width: img.naturalWidth, height: img.naturalHeight };
    rotated = true;
  }
  // Other formats, and photos stored sideways (the browser draws them upright): re-encoded.
  // SVG is drawn at twice its size (1000 px wide without one); the long side stays within
  // what every browser's canvas can hold.
  const svg = /^data:image\/svg/.test(src);
  let w = img.naturalWidth || (svg ? 500 : 0);
  let h = img.naturalHeight || (svg ? Math.round((500 * (img.height || 1)) / (img.width || 1)) : 0);
  if (!w || !h) throw new Error('Image without a size');
  const k = Math.min(svg ? 2 : 1, MAX_IMAGE_SIDE / Math.max(w, h));
  [w, h] = [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d')!.drawImage(img, 0, 0, w, h);
  return { src: rotated ? c.toDataURL('image/jpeg', 0.92) : c.toDataURL('image/png'), width: c.width, height: c.height };
}

/** Place an image centred on the current page, fitted within `maxW` x `maxH` points. */
export function placeImage(src: string, natW: number, natH: number, opts: { signature?: boolean; maxW?: number; maxH?: number } = {}) {
  if (!requirePermission('annotate')) return;
  const s = S();
  const index = s.currentPage;
  const g = s.geoms[index];
  const vs = viewSizeOf(index);
  const maxW = Math.min(opts.maxW ?? vs.width * 0.6, vs.width * 0.9);
  const maxH = Math.min(opts.maxH ?? vs.height * 0.6, vs.height * 0.9);
  const k = Math.min(maxW / natW, maxH / natH, 1);
  const w = natW * k;
  const h = natH * k;
  const rect = viewRectToPdf(g, { left: (vs.width - w) / 2, top: (vs.height - h) / 2, width: w, height: h });
  s.addAnnotation(index, {
    id: uid('annot'), type: 'image', rect, rot: g.rotation, src, signature: opts.signature,
    color: '#000000', opacity: 1, author: s.author, createdAt: Date.now(),
  });
  s.setTool('select');
}

function viewSizeOf(index: number) {
  return viewSize(S().geoms[index]);
}

export async function insertImageFromFile() {
  if (!requirePermission('annotate')) return;
  const [f] = await pickFile('image/*');
  if (!f) return;
  await S().run('Loading image…', () => holdImage(f, f.name));
}

/** An image that hangs on the pointer like a stamp until a click places it (at most 60% of the page). */
export async function holdImage(blob: Blob, name: string) {
  const img = await normaliseImage(await readAsDataUrl(blob));
  const vs = viewSizeOf(S().currentPage);
  const k = Math.min(0.75, (vs.width * 0.6) / img.width, (vs.height * 0.6) / img.height);
  const { placeCustomStamp } = await import('./contentActions');
  placeCustomStamp({ id: uid('image'), name, src: img.src, width: img.width * k, height: img.height * k });
}

// ---------------------------------------------------------------- security

/** Apply a digital signature, download the signed file and reopen it. */
export async function signDocument(o: SignOptions) {
  const s = S();
  if (!s.bytes) return;
  const willEncrypt = s.securityChanged ? !!s.security : !!s.keepEncryption;
  if (willEncrypt) return s.notify('Remove password protection before signing (signing encrypted files is not supported yet).', 'error');
  if (!requirePermission('fillForms') || !(await confirmBreakingSignatures())) return;
  await s.run('Signing…', async () => {
    const base = unchangedSinceOpen() ? s.originalBytes! : await buildOutput();
    const { signPdf } = await import('../lib/signature');
    const signed = await signPdf(base, o);
    const name = /-signed\.pdf$/i.test(s.fileName) ? s.fileName : `${baseName(s.fileName || 'document')}-signed.pdf`;
    downloadBlob(signed, name);
    await S().openDocument(signed, name);
    S().setSidebar('signatures');
    S().notify('Signed and saved. Further changes will invalidate the signature unless you sign again.');
  });
}

// ---------------------------------------------------------------- form design

/** Pending (unsaved) form values follow renamed fields and are dropped for deleted ones. */
function moveFormValue(from: string, to: string | null): Record<string, OpsT.FieldValue> {
  const values = { ...S().formValues };
  if (from in values) {
    if (to) values[to] = values[from];
    delete values[from];
  }
  return values;
}

export async function addField(kind: forms.NewFieldKind, page: number, rect: Rect) {
  if (!requirePermission('designForms')) return;
  await S().run('Adding field…', async () => {
    const { bytes, name } = await forms.createField(S().bytes!, kind, page, rect, undefined, { dateFormat: defaultDateFormat(useLang.getState().lang) });
    await S().commitBytes(bytes);
    useStore.setState({ formDesign: true, selectedField: { name, widget: 0 }, selected: null });
  });
}

/** Fill & Sign › Placeholder: a sign-here, initials, date or name box for whoever receives the file. */
export async function addPlaceholder(kind: import('../lib/placeholders').PlaceholderKind, page: number, rect: Rect) {
  if (!requirePermission('designForms')) return;
  await S().run('Adding placeholder…', async () => {
    const ph = await import('../lib/placeholders');
    const lang = useLang.getState().lang;
    const { bytes, name } = await ph.addPlaceholder(S().bytes!, kind, page, rect, { label: tr(ph.PLACEHOLDER_LABEL[kind]), dateFormat: defaultDateFormat(lang) });
    await S().commitBytes(bytes);
    S().notify(tf('Added the form field “{name}”. To move, resize or delete it: Form › Edit form.', { name }));
  });
}

export async function updateFieldProps(name: string, patch: forms.FieldPatch) {
  if (!requirePermission('designForms')) return;
  await S().run('Updating field…', async () => {
    const bytes = await forms.updateField(S().bytes!, name, patch);
    const parent = name.includes('.') ? name.slice(0, name.lastIndexOf('.') + 1) : '';
    const newName = patch.name && patch.name !== name ? parent + patch.name.trim() : name;
    await S().commitBytes(bytes, undefined, undefined, newName !== name ? moveFormValue(name, newName) : undefined);
    const sel = S().selectedField;
    if (sel?.name === name) useStore.setState({ selectedField: { ...sel, name: newName } });
  });
}

export async function deleteField(name: string) {
  if (!requirePermission('designForms')) return;
  if (!(await ask({ title: 'Delete form field', message: tf('Delete the form field “{name}”?', { name }), ok: 'Delete', danger: true }))) return;
  await S().run('Deleting field…', async () => {
    await S().commitBytes(await forms.deleteField(S().bytes!, name), undefined, undefined, moveFormValue(name, null));
    useStore.setState({ selectedField: null });
  });
}

export async function moveFieldWidget(name: string, widget: number, rect: Rect) {
  if (!requirePermission('designForms')) return;
  await S().run('Moving field…', async () => S().commitBytes(await forms.setWidgetRect(S().bytes!, name, widget, rect)));
}

/** Put an image into an image field: from a picked file, or out of it (null). */
export async function setFieldImage(name: string, file: Blob | null) {
  if (!requirePermission('fillForms')) return;
  let image: { bytes: Uint8Array; png: boolean } | null = null;
  if (file) {
    const { imageBytes } = await import('./content');
    image = imageBytes((await normaliseImage(await readAsDataUrl(file))).src);
  }
  await S().run(file ? 'Adding image…' : 'Removing image…', async () => S().commitBytes(await forms.setFieldImage(S().bytes!, name, image)));
}

/** Form › Image field: choose the picture to put in it. */
export async function chooseFieldImage(name: string) {
  const [f] = await pickFile('image/*');
  if (f) await setFieldImage(name, f);
}

/** Set the tab order of a page (Form › Tab order). */
export async function setTabOrder(page: number, mode: forms.TabMode, order?: string[]) {
  if (!requirePermission('designForms')) return;
  await S().run('Changing tab order…', async () => S().commitBytes(await forms.setTabOrder(S().bytes!, page, mode, order)));
}

export async function addRadioButton(name: string) {
  if (!requirePermission('designForms')) return;
  await S().run('Adding button…', async () => S().commitBytes(await forms.addRadioOption(S().bytes!, name)));
}

// ---------------------------------------------------------------- page content

/** Add an image to the page content (not as an annotation), centred on the current page. */
export async function addContentImage() {
  if (!requirePermission('modify')) return;
  const [f] = await pickFile('image/*');
  if (!f) return;
  await placeContentImage(await normaliseImage(await readAsDataUrl(f)));
}

/** Add a normalised image to the current page's content, centred and selected for moving/resizing. */
export async function placeContentImage(img: { src: string; width: number; height: number }) {
  if (!requirePermission('modify')) return;
  const s = S();
  const index = s.currentPage;
  const g = s.geoms[index];
  const vs = viewSize(g);
  const k = Math.min((vs.width * 0.6) / img.width, (vs.height * 0.6) / img.height, 0.75);
  const w = img.width * k;
  const h = img.height * k;
  const rect = viewRectToPdf(g, { left: (vs.width - w) / 2, top: (vs.height - h) / 2, width: w, height: h });
  const { applyContentEdits, imageBytes } = await import('./content');
  s.setTool('content');
  await applyContentEdits(index, [{ type: 'addImage', rect, image: imageBytes(img.src) }]);
}

/** Lock or unlock all form fields (Acrobat's "Locked" field property). */
export async function setAllFieldsLocked(locked: boolean) {
  if (!requirePermission('designForms')) return;
  await S().run(locked ? 'Locking fields…' : 'Unlocking fields…', async () => {
    const { bytes, changed } = await forms.setFieldsLocked(S().bytes!, locked);
    if (!changed) return S().notify(locked ? 'All fields are already locked.' : 'No fields are locked.');
    await S().commitBytes(bytes);
    S().notify(tf(locked ? 'Locked {n} field widget(s).' : 'Unlocked {n} field widget(s).', { n: changed }));
  });
}

/** Clear read-only, value locks and Locked on every field so the form can be filled and edited. */
export async function makeAllFieldsEditable() {
  if (!requirePermission('designForms')) return;
  await S().run('Updating fields…', async () => {
    const { bytes, changed } = await forms.makeFieldsEditable(S().bytes!);
    if (!changed) return S().notify('All fields are already editable.');
    await S().commitBytes(bytes);
    S().notify(tf('Made {n} field(s) editable.', { n: changed }));
  });
}
