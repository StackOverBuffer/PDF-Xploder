/**
 * Commands behind the PDF-XChange style ribbon that are not page or form
 * operations: snapshots and the clipboard, sharing, attachments, reading
 * aloud and the accessibility check.
 */
import { create } from 'zustand';
import { annotationsByPage, useStore } from './store';
import { requirePermission } from './permissions';
import { tf, tr, useLang } from '../lib/i18n';
import { ops, org } from '../lib/worker';
import { ANNOT_LABELS } from '../lib/annotGeom';
import { buildFileForSave, currentBytes, normaliseImage, placeContentImage, placeImage } from './commands';
import { baseName, downloadBlob, fileBytes, pickFile, readAsDataUrl } from '../lib/download';
import { pageGeom, pdfRectToView, viewSize } from '../lib/geometry';
import { closePdf, openPdf, renderToCanvas, type PDFDocumentProxy } from '../lib/pdfjs';
import * as att from '../lib/attachments';
// The accessibility check and the comment summary load on first use: they are not needed to start the app.
import type { CheckResult, FixId } from '../lib/accessibility';
import type { Rect } from '../lib/types';
import { ask, askText } from '../lib/ask';

const S = () => useStore.getState();

/** UI state of these extras that other components react to. */
export const useExtras = create<{ reading: boolean; invert: boolean; showText: boolean; attachmentsVersion: number }>()(() => ({
  reading: false,
  invert: false,
  showText: false,
  attachmentsVersion: 0,
}));

const toBlob = (c: HTMLCanvasElement) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), 'image/png'));

/** Render a page as the user sees it: with comments and form values. */
async function withPageRendered<T>(page: number, scale: number, fn: (canvas: HTMLCanvasElement) => T | Promise<T>): Promise<T> {
  const s = S();
  const hasComments = Object.values(annotationsByPage(s)).some((l) => l.length) || Object.keys(s.formValues).length > 0;
  let doc: PDFDocumentProxy = s.pdf!;
  let own = false;
  if (hasComments) {
    doc = (await openPdf(await ops.exportWithAnnotations(await currentBytes(), annotationsByPage(s), { author: s.author, privateData: s.privateData }), () => null)).pdf;
    own = true;
  }
  try {
    return await fn(await renderToCanvas(await doc.getPage(page + 1), scale));
  } finally {
    if (own) closePdf(doc);
  }
}

/**
 * Copy a PNG to the clipboard. The blob is passed as a promise so the copy
 * still counts as part of the click that started it. Falls back to a download.
 */
async function copyImage(make: () => Promise<Blob>, fileName: string): Promise<void> {
  const blob = make();
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('no clipboard');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    S().notify('Image copied to the clipboard.');
  } catch {
    downloadBlob(await blob, fileName, 'image/png');
    S().notify('The browser does not allow copying images here, so the image was downloaded instead.');
  }
}

/** Snapshot tool: copy a region of a page (user-space rect) as a 150 dpi image. */
export function snapshotRegion(page: number, rect: Rect) {
  if (!requirePermission('copy')) return;
  const s = S();
  const g = pageGeom(s.geoms[page]);
  const name = `${baseName(s.fileName || 'document')}-p${page + 1}-snapshot.png`;
  return copyImage(
    () =>
      withPageRendered(page, 150 / 72, (canvas) => {
        const v = pdfRectToView(g, rect);
        const k = canvas.width / viewSize(g).width;
        const out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(v.width * k));
        out.height = Math.max(1, Math.round(v.height * k));
        out.getContext('2d')!.drawImage(canvas, v.left * k, v.top * k, out.width, out.height, 0, 0, out.width, out.height);
        return toBlob(out);
      }),
    name,
  );
}

export function copyPageImage(page = S().currentPage) {
  if (!requirePermission('copy')) return;
  return copyImage(() => withPageRendered(page, 150 / 72, toBlob), `${baseName(S().fileName || 'document')}-p${page + 1}.png`);
}

export async function copySelectedText() {
  if (!requirePermission('copy')) return;
  const text = window.getSelection()?.toString() ?? '';
  if (!text.trim()) return S().notify('Select some text with the Select Text tool first.');
  try {
    await navigator.clipboard.writeText(text);
    S().notify('Text copied to the clipboard.');
  } catch {
    S().notify('The browser blocked clipboard access; use Ctrl+C instead.', 'error');
  }
}

/** Paste an image from the clipboard onto the current page (Clipboard → Paste image as comment). */
export async function pasteImage() {
  if (!requirePermission('annotate')) return;
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (!type) continue;
      await insertImageBlob(await item.getType(type), 'comment');
      return;
    }
    S().notify('The clipboard does not contain an image.');
  } catch {
    S().notify('The browser blocked clipboard access. Press Ctrl+V on the page or insert the image from a file instead.', 'error');
  }
}

/** The first image in pasted data: a copied picture or screenshot, or an image file copied in a file manager. */
export function imageFromClipboard(data: DataTransfer | null): File | null {
  for (const item of Array.from(data?.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const f = item.getAsFile();
    if (f) return f;
  }
  return null;
}

/** A pasted image address (copied image link or web content): the image is downloaded and inserted like a pasted picture. */
export async function insertImageFromUrl(url: URL) {
  const content = S().tool === 'content';
  if (!requirePermission(content ? 'modify' : 'annotate')) return;
  const { fetchImageFromUrl, imageUrlMessage, ImageUrlError } = await import('../lib/imageUrl');
  let blob: Blob;
  try {
    blob = await fetchImageFromUrl(url);
  } catch (e) {
    return S().notify(tf(imageUrlMessage(e), { status: e instanceof ImageUrlError ? (e.status ?? '') : '' }), 'error');
  }
  try {
    await insertImageBlob(blob);
  } catch {
    S().notify('This address does not lead to an image. In your browser, right-click the image and choose “Copy image address”.', 'error');
  }
}

/**
 * Put an image on the current page, centred and selected so it can be moved
 * and resized: as page content with the Edit Content tool (or `as: 'content'`),
 * otherwise as an image comment.
 */
export async function insertImageBlob(blob: Blob, as: 'auto' | 'comment' | 'content' = 'auto') {
  const content = as === 'content' || (as === 'auto' && S().tool === 'content');
  if (!requirePermission(content ? 'modify' : 'annotate')) return;
  const img = await normaliseImage(await readAsDataUrl(blob));
  if (content) await placeContentImage(img);
  else placeImage(img.src, img.width * 0.75, img.height * 0.75);
}

// ---------------------------------------------------------------- comments

/** The comments as a generated PDF document (Review › Summarize comments). */
export async function summarizeComments(o: { includeReplies: boolean }) {
  const s = S();
  const byPage = s.pageIds.flatMap((id, i) => (s.annotations[id]?.length ? [{ page: i + 1, list: s.annotations[id] }] : []));
  if (!byPage.length) return s.notify('There are no comments to summarize.');
  await s.run('Summarizing…', async () => {
    const name = baseName(s.fileName || 'document');
    const { commentSummaryMarkdown } = await import('../lib/commentSummary');
    const md = commentSummaryMarkdown(name, byPage, o, useLang.getState().lang);
    await s.openInNewTab(await org.markdownToPdf(md, { title: `${tr('Comments')} – ${name}` }), `${name}-comments.pdf`);
  });
}

/** The comments as a CSV file for spreadsheets (Review › Export comments CSV). */
export async function exportCommentsCsv() {
  const s = S();
  const { commentBody, commentsCsv } = await import('../lib/commentSummary');
  const rows = s.pageIds.flatMap((id, i) => (s.annotations[id] ?? []).map((a) => ({
    page: i + 1,
    type: ANNOT_LABELS[a.type],
    author: a.author,
    date: new Date(a.createdAt).toISOString(),
    status: a.status ?? '',
    text: commentBody(a),
  })));
  if (!rows.length) return s.notify('There are no comments to export.');
  // A byte order mark, so spreadsheet programs read the umlauts correctly (like the measurements CSV).
  const csv = '\ufeff' + commentsCsv(rows, useLang.getState().lang);
  downloadBlob(new Blob([csv], { type: 'text/csv' }), `${baseName(s.fileName || 'document')}-comments.csv`, 'text/csv');
}

// ---------------------------------------------------------------- sharing

/** Hand the document to the system share sheet (mail, messengers…); download where unsupported. */
export async function shareFile() {
  const s = S();
  if (!s.pdf) return;
  await s.run('Preparing file…', async () => {
    const bytes = await buildFileForSave();
    const file = new File([bytes as BlobPart], s.fileName || 'document.pdf', { type: 'application/pdf' });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: file.name });
      } catch (e) {
        if ((e as Error).name !== 'AbortError') throw e;
      }
    } else {
      downloadBlob(file, file.name, 'application/pdf');
      S().notify('This browser cannot share files directly, so the PDF was downloaded for you to send.');
    }
  });
}

// ---------------------------------------------------------------- attachments

export const listAttachments = () => att.listAttachments(S().bytes!);

export async function saveAttachment(a: att.AttachmentInfo) {
  if (!requirePermission('copy')) return;
  const data = await att.readAttachment(S().bytes!, a.key);
  downloadBlob(new Blob([data as BlobPart], { type: a.mimeType || 'application/octet-stream' }), a.fileName, a.mimeType || 'application/octet-stream');
}

export async function attachFiles() {
  if (!requirePermission('modify')) return;
  const files = await pickFile('*/*', true);
  if (!files.length) return;
  await S().run('Attaching…', async () => {
    let bytes = S().bytes!;
    for (const f of files) bytes = await att.addAttachment(bytes, { name: f.name, type: f.type, bytes: await fileBytes(f), lastModified: f.lastModified });
    await S().commitBytes(bytes);
    useExtras.setState((x) => ({ attachmentsVersion: x.attachmentsVersion + 1 }));
    S().setSidebar('attachments');
  });
}

export async function deleteAttachment(a: att.AttachmentInfo) {
  if (!requirePermission('modify') || !(await ask({ title: 'Remove attachment', message: tf('Remove the attachment “{name}”?', { name: a.fileName }), ok: 'Remove', danger: true }))) return;
  await S().run('Removing attachment…', async () => {
    await S().commitBytes(await att.removeAttachment(S().bytes!, a.key));
    useExtras.setState((x) => ({ attachmentsVersion: x.attachmentsVersion + 1 }));
  });
}

// ---------------------------------------------------------------- accessibility

async function pageText(pdf: PDFDocumentProxy, page: number): Promise<string> {
  const tc = await (await pdf.getPage(page + 1)).getTextContent();
  return tc.items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : ' ') : '')).join('');
}

/** Read the document aloud from the current page on; calling again stops. */
export async function toggleReadAloud() {
  const synth = window.speechSynthesis;
  if (!synth) return S().notify('This browser cannot read text aloud.', 'error');
  if (useExtras.getState().reading) {
    useExtras.setState({ reading: false });
    synth.cancel();
    return;
  }
  const perm = S().permissions;
  if (!perm.contentAccessibility && !perm.copying) return S().notify('This document’s security settings do not allow text extraction for accessibility.', 'error');
  const s = S();
  const pdf = s.pdf!;
  const lang = await documentLanguage();
  useExtras.setState({ reading: true });
  for (let p = s.currentPage; p < pdf.numPages && useExtras.getState().reading; p++) {
    const text = (await pageText(pdf, p)).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (S().currentPage !== p) S().goToPage(p, undefined, { record: false });
    // Long utterances get cut off in some browsers: speak sentence-sized chunks.
    for (const chunk of text.match(/[^.!?]{1,220}[.!?]*/g) ?? [text]) {
      if (!useExtras.getState().reading) break;
      await new Promise<void>((res) => {
        const u = new SpeechSynthesisUtterance(chunk);
        if (lang) u.lang = lang;
        u.onend = u.onerror = () => res();
        synth.speak(u);
      });
    }
  }
  useExtras.setState({ reading: false });
}

async function documentLanguage(): Promise<string> {
  try {
    const doc = await ops.load(S().bytes!);
    const l = doc.catalog.lookup((await import('@cantoo/pdf-lib')).PDFName.of('Lang'));
    return l && 'decodeText' in l ? (l as { decodeText(): string }).decodeText() : '';
  } catch {
    return '';
  }
}

export function toggleInvert() {
  const invert = !useExtras.getState().invert;
  useExtras.setState({ invert });
  document.body.classList.toggle('invert-pages', invert);
}

/** Tint the text layer (typed text, or text found by OCR over a scan), to see what can be selected and searched. */
export function toggleShowText() {
  const showText = !useExtras.getState().showText;
  useExtras.setState({ showText });
  document.body.classList.toggle('show-text-layer', showText);
}

export async function runAccessibilityCheck(): Promise<CheckResult[]> {
  const s = S();
  const counts: number[] = [];
  for (let p = 0; p < s.pdf!.numPages; p++) counts.push((await pageText(s.pdf!, p)).trim().length);
  const noTip = s.fields.filter((f) => !f.props.tooltip?.trim()).map((f) => f.name);
  const { checkAccessibility } = await import('../lib/accessibility');
  return checkAccessibility(s.bytes!, counts, noTip, s.permissions.contentAccessibility);
}

export async function fixAccessibility(fix: FixId): Promise<boolean> {
  if (!requirePermission('modify')) return false;
  let value = '';
  if (fix === 'lang') {
    value = (await askText({ title: 'Document language', message: tr('Document language (e.g. de-DE, en-US):'), value: navigator.language || 'en-US' }))?.trim() ?? '';
    if (!value) return false;
  }
  if (fix === 'title') {
    value = (await askText({ title: 'Document title', message: tr('Document title:'), value: baseName(S().fileName || '') }))?.trim() ?? '';
    if (!value) return false;
  }
  await S().run('Updating document…', async () => {
    const { applyAccessibilityFix } = await import('../lib/accessibility');
    return S().commitBytes(await applyAccessibilityFix(S().bytes!, fix, value));
  });
  return true;
}

// ---------------------------------------------------------------- initials

/** The initials image the Signature dialog keeps ("Keep as initials"): the cropped picture as it was made there. */
export interface InitialsImage {
  src: string;
  width: number;
  height: number;
}

const INITIALS_KEY = 'awesome-pdf.initials';

/** The saved initials image, for the Initials tool to place, or null when there is none. */
export function savedInitials(): InitialsImage | null {
  try {
    const img = JSON.parse(localStorage.getItem(INITIALS_KEY) || 'null') as InitialsImage | null;
    return img && typeof img.src === 'string' && img.src ? img : null;
  } catch {
    return null;
  }
}

/** Keep the signature dialog's cropped image for reuse; it measures nothing itself. */
export function saveInitials(img: InitialsImage) {
  try {
    localStorage.setItem(INITIALS_KEY, JSON.stringify(img));
  } catch {
    S().notify(tr('The browser could not store the initials (storage full or disabled).'), 'error');
  }
}
