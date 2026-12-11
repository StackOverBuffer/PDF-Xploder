/**
 * Word count and document statistics (File › Statistics) and the text of pages as a
 * plain text file (Convert › To text). The counting is plain functions on strings, so
 * the same numbers come out for a page range, the whole document and selected text.
 */
import { PDFDict, PDFName, PDFRef, PDFStream, type PDFDocument, type PDFObject } from '@cantoo/pdf-lib';

/** A text item as pdf.js's getTextContent gives it (only what is used here). */
export interface TextItemLike {
  str: string;
  hasEOL?: boolean;
}

/**
 * A page's text from its text items, one line per line of the page. pdf.js puts the
 * spaces between words into the items itself and marks where a line ends.
 */
export function pageTextFromItems(items: readonly TextItemLike[]): string {
  let out = '';
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    out += it.str;
    if (it.hasEOL) out += '\n';
  }
  return out
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface TextCounts {
  words: number;
  /** Characters including spaces (line breaks not counted, as in word processors). */
  characters: number;
  charactersNoSpaces: number;
  /** Lines that hold text. */
  lines: number;
}

/** Chinese and Japanese characters: each one counts as a word, as word processors count them. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
/** A word: letters and digits, joined by an apostrophe, hyphen, dot or comma inside it ("don't", "1.000,50", "E-Mail"). */
const WORD = /[\p{L}\p{N}\p{M}]+(?:['’\-.,][\p{L}\p{N}\p{M}]+)*/gu;

export function countText(text: string): TextCounts {
  const flat = text.replace(/\r\n?/g, '\n');
  // A word split by a hyphen at the end of a line is still one word ("Doku-\nment").
  const joined = flat.replace(/(\p{L})[-­]\n(\p{Ll})/gu, '$1$2');
  const cjk = joined.match(CJK)?.length ?? 0;
  const words = cjk + (joined.replace(CJK, ' ').match(WORD)?.length ?? 0);
  const lines = flat.split('\n').filter((l) => l.trim()).length;
  const chars = (s: string) => [...s].length;
  return {
    words,
    characters: chars(flat.replace(/\n/g, '')),
    charactersNoSpaces: chars(flat.replace(/\s/g, '')),
    lines,
  };
}

/** What the statistics show for a set of pages. */
export interface PageCounts extends TextCounts {
  /** Page index (0-based). */
  page: number;
  /** Comments on the page. */
  comments: number;
}

export interface Statistics extends TextCounts {
  pages: number;
  /** Different images shown on the pages (an image on several pages counts once). */
  images: number;
  comments: number;
  /** Pages that hold no text at all: usually scans that have not been through OCR. */
  pagesWithoutText: number[];
  /** Minutes it takes to read the text, at about 230 words a minute (at least 1 when there is text). */
  readingMinutes: number;
}

export const WORDS_PER_MINUTE = 230;

/** Add up the counts of single pages. `imageIds` are the images of each page (any stable id). */
export function sumStatistics(pages: readonly PageCounts[], imageIds: readonly (readonly string[])[] = []): Statistics {
  const total: Statistics = { pages: pages.length, words: 0, characters: 0, charactersNoSpaces: 0, lines: 0, images: 0, comments: 0, pagesWithoutText: [], readingMinutes: 0 };
  for (const p of pages) {
    total.words += p.words;
    total.characters += p.characters;
    total.charactersNoSpaces += p.charactersNoSpaces;
    total.lines += p.lines;
    total.comments += p.comments;
    if (!p.charactersNoSpaces) total.pagesWithoutText.push(p.page);
  }
  total.images = new Set(imageIds.flat()).size;
  total.readingMinutes = total.words ? Math.max(1, Math.round(total.words / WORDS_PER_MINUTE)) : 0;
  return total;
}

const N = (k: string) => PDFName.of(k);

/**
 * The image XObjects each page shows (also inside form XObjects and patterns), as ids that
 * are the same wherever one image is reused. Images drawn inline in the page's content
 * are not counted.
 */
export function imageIdsByPage(doc: PDFDocument): string[][] {
  const ctx = doc.context;
  return doc.getPages().map((p) => {
    const ids = new Set<string>();
    const visited = new Set<PDFDict>();
    const walk = (res: PDFObject | undefined, depth: number) => {
      const r = res instanceof PDFRef ? ctx.lookup(res) : res;
      if (!(r instanceof PDFDict) || depth > 12 || visited.has(r)) return;
      visited.add(r);
      for (const key of ['XObject', 'Pattern']) {
        const d = r.lookup(N(key));
        if (!(d instanceof PDFDict)) continue;
        for (const [name, ref] of d.entries()) {
          const x = ctx.lookup(ref);
          if (!(x instanceof PDFStream)) continue;
          if (x.dict.lookup(N('Subtype')) === N('Image')) ids.add(ref instanceof PDFRef ? ref.toString() : `${name.toString()}@${ids.size}`);
          else walk(x.dict.get(N('Resources')), depth + 1);
        }
      }
    };
    walk(p.node.Resources() ?? p.node.getInheritableAttribute(N('Resources')), 0);
    return [...ids];
  });
}

export interface TextExportOptions {
  /** Start each page with a line naming it ("--- Page 3 ---"). */
  pageNumbers: boolean;
  /** The line for a page, already translated: `n` is the 1-based page number. */
  pageLabel: (n: number) => string;
}

/** The text of the pages as one plain text file. Pages are separated by a blank line. */
export function textFile(pages: readonly { page: number; text: string }[], o: TextExportOptions): string {
  const parts = pages.map(({ page, text }) => (o.pageNumbers ? `--- ${o.pageLabel(page + 1)} ---\n${text}` : text).trimEnd()).filter(Boolean);
  return parts.length ? parts.join('\n\n') + '\n' : '';
}
