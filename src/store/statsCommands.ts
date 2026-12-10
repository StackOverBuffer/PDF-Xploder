/** Document statistics (File › Statistics) and Convert › To text. */
import type { PDFDocumentProxy } from '../lib/pdfjs';
import { allowCancel, checkCancelled, reportProgress, useStore } from './store';
import { requirePermission } from './permissions';
import { load } from '../lib/pdfOps';
import { countText, imageIdsByPage, pageTextFromItems, sumStatistics, textFile, type PageCounts, type Statistics, type TextItemLike } from '../lib/docStats';
import { baseName, downloadBlob } from '../lib/download';
import { tf, tr } from '../lib/i18n';

const S = () => useStore.getState();

/** Page texts already read, per open document (a changed document is a new pdf.js document). */
const texts = new WeakMap<PDFDocumentProxy, Map<number, string>>();
/** Image ids per page, per saved state of the file. */
const images = new WeakMap<Uint8Array, Promise<string[][] | null>>();

/** The text of a page (0-based), one line per line of the page. A page that cannot be read has none. */
export async function pageText(pdf: PDFDocumentProxy, page: number): Promise<string> {
  let cache = texts.get(pdf);
  if (!cache) texts.set(pdf, (cache = new Map()));
  const known = cache.get(page);
  if (known !== undefined) return known;
  let text = '';
  try {
    const tc = await (await pdf.getPage(page + 1)).getTextContent();
    text = pageTextFromItems(tc.items.filter((it) => 'str' in it) as TextItemLike[]);
  } catch {
    /* a damaged page has no text */
  }
  cache.set(page, text);
  return text;
}

function imageIds(bytes: Uint8Array): Promise<string[][] | null> {
  let p = images.get(bytes);
  if (!p) {
    p = load(bytes).then(imageIdsByPage).catch(() => null);
    images.set(bytes, p);
  }
  return p;
}

/**
 * Count words, characters, lines, images and comments on the given pages (0-based).
 * `progress` hears how many pages are done; `stopped` ends the count early (dialog closed).
 * Images are left out (null) when the file's structure cannot be read.
 */
export async function collectStatistics(pages: readonly number[], progress?: (done: number, total: number) => void, stopped?: () => boolean): Promise<(Statistics & { imagesKnown: boolean }) | null> {
  const s = S();
  if (!s.pdf || !s.bytes) return null;
  const pdf = s.pdf;
  const counts: PageCounts[] = [];
  for (let i = 0; i < pages.length; i++) {
    if (stopped?.()) return null;
    const page = pages[i];
    const text = await pageText(pdf, page);
    counts.push({ page, ...countText(text), comments: s.annotations[s.pageIds[page]]?.length ?? 0 });
    progress?.(i + 1, pages.length);
  }
  const ids = await imageIds(s.bytes);
  const stats = sumStatistics(counts, ids ? pages.map((p) => ids[p] ?? []) : []);
  return { ...stats, imagesKnown: !!ids };
}

/** Save the text of the given pages (0-based) as a plain text file (UTF-8). */
export async function exportText(pages: readonly number[], o: { pageNumbers: boolean }) {
  if (!requirePermission('copy')) return;
  await S().run('Exporting text…', async () => {
    allowCancel();
    const pdf = S().pdf!;
    const list: { page: number; text: string }[] = [];
    for (let i = 0; i < pages.length; i++) {
      reportProgress(i, pages.length);
      list.push({ page: pages[i], text: await pageText(pdf, pages[i]) });
    }
    checkCancelled();
    if (!list.some((p) => p.text)) {
      S().notify(tr('The chosen pages have no text. Scanned pages get their text with OCR (Convert › OCR Pages).'), 'error');
      return;
    }
    const content = textFile(list, { pageNumbers: o.pageNumbers, pageLabel: (n) => tf('Page {n}', { n }) });
    downloadBlob(new Blob([content], { type: 'text/plain;charset=utf-8' }), `${baseName(S().fileName || 'document')}.txt`, 'text/plain');
  });
}
