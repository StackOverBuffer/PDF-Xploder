/**
 * Text lines assembled from pdf.js's text content: one entry per line with font size and
 * position. Shared by the bookmark tools and the Office export — a pure pdf.js reading,
 * no store involvement.
 */
import type { PDFDocumentProxy } from './pdfjs';
import type { TextLine } from './bookmarkTools';

export type PositionedLine = TextLine & { x: number };

/** Text lines of `pages` (0-based) with font size and position, from the renderer. */
export async function textLines(pdf: PDFDocumentProxy, pages: number[], onProgress?: (done: number, total: number) => void): Promise<PositionedLine[]> {
  const out: PositionedLine[] = [];
  for (const [k, p] of pages.entries()) {
    onProgress?.(k, pages.length);
    const tc = await (await pdf.getPage(p + 1)).getTextContent();
    let cur: PositionedLine | null = null;
    for (const it of tc.items) {
      if (!('str' in it)) continue;
      const [a, b, , , x, y] = it.transform as number[];
      const size = Math.hypot(a, b) || it.height;
      if (cur && Math.abs(cur.y - y) < Math.max(cur.size, size) * 0.4 && Math.abs(cur.size - size) < 0.6) {
        cur.text += (/\s$/.test(cur.text) || /^\s/.test(it.str) ? '' : ' ') + it.str;
      } else {
        if (cur) out.push(cur);
        cur = { page: p, text: it.str, size, y: y + size * 0.8, x };
      }
      if (it.hasEOL && cur) {
        out.push(cur);
        cur = null;
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}
