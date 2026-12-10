/**
 * pdf.js keeps everything it decoded to draw a page (its pictures, fonts and drawing
 * instructions) with the page until the page is cleaned up, which nothing did. A scanned
 * A4 page at 300 dpi is a 35 MB picture once decoded, so scrolling through a long scan
 * kept growing by that much per page: about 1.5 GB after 40 pages. Like pdf.js's own
 * viewer (its page buffer), only the pages drawn last keep theirs; an older page is
 * cleaned up and decodes again if it is drawn again.
 */
import type { PDFPageProxy } from 'pdfjs-dist';

/** Pages that keep what they decoded: those on screen and a few around them, with their thumbnails. */
export const KEEP_DECODED_PAGES = 6;

/** A buffer of recently drawn pages: `drawn(page)` after each drawing; older pages are cleaned up. */
export function pageBuffer(keep = KEEP_DECODED_PAGES) {
  const recent: PDFPageProxy[] = [];
  return {
    drawn(page: PDFPageProxy) {
      const i = recent.indexOf(page);
      if (i >= 0) recent.splice(i, 1);
      recent.push(page);
      while (recent.length > keep) {
        // A page still being drawn is cleaned up by pdf.js once it is done.
        try {
          recent.shift()!.cleanup();
        } catch {
          // Its document was closed meanwhile: nothing left to free.
        }
      }
    },
    /** How many pages keep what they decoded (for tests). */
    get size() {
      return recent.length;
    },
  };
}
