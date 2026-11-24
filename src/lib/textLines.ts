/**
 * Text lines assembled from pdf.js's text content: one entry per line with font size and
 * position. Shared by the bookmark tools and the Office export — a pure pdf.js reading,
 * no store involvement.
 */
import type { PDFDocumentProxy } from './pdfjs';
import type { TextLine } from './bookmarkTools';

export type PositionedLine = TextLine & { x: number; w: number; family?: string; color?: string; bold?: boolean; italic?: boolean };

/** Text lines of `pages` (0-based) with font size, position and width, from the renderer. */
export async function textLines(pdf: PDFDocumentProxy, pages: number[], onProgress?: (done: number, total: number) => void): Promise<PositionedLine[]> {
  const out: PositionedLine[] = [];
  for (const [k, p] of pages.entries()) {
    onProgress?.(k, pages.length);
    const page = await pdf.getPage(p + 1);
    const tc = await page.getTextContent();
    // pdf.js maps each run's fontName to a style with the real font family.
    const styles = tc.styles as Record<string, { fontFamily?: string }> | undefined;
    const familyOf = (fontName: string) => {
      const family = styles?.[fontName]?.fontFamily;
      return family ? family.replace(/^[A-Z]{6}\+/, '') : undefined;
    };
    let cur: PositionedLine | null = null;
    let right = 0;
    for (const it of tc.items) {
      if (!('str' in it)) continue;
      const [a, b, , , x, y] = it.transform as number[];
      const size = Math.hypot(a, b) || it.height;
      if (cur && Math.abs(cur.y - y) < Math.max(cur.size, size) * 0.4 && Math.abs(cur.size - size) < 0.6) {
        cur.text += (/\s$/.test(cur.text) || /^\s/.test(it.str) ? '' : ' ') + it.str;
        right = Math.max(right, x + (it.width ?? 0));
      } else {
        if (cur) {
          cur.w = right - cur.x;
          out.push(cur);
        }
        cur = { page: p, text: it.str, size, y: y + size * 0.8, x, w: 0, family: familyOf(it.fontName) };
        right = x + (it.width ?? 0);
      }
      if (it.hasEOL && cur) {
        cur.w = right - cur.x;
        out.push(cur);
        cur = null;
      }
    }
    if (cur) {
      cur.w = right - cur.x;
      out.push(cur);
    }
  }
  return out;
}
