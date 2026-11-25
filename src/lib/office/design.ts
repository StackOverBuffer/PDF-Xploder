/**
 * The design copy: every page as a full-bleed image, the document's text on top as
 * hidden positioned frames (w:vanish — selectable and copyable, never drawn). The single
 * implementation used by the export command and the pipeline tests, so they cannot drift.
 */
import type { PositionedLine } from '../textLines';
import type { ArtPage } from './docxWrite';
import { docxFromBlocks } from './docxWrite';
import { layoutBlocks } from './layout';

export interface DesignPage {
  /** The page's text lines (from the text layer). */
  lines: PositionedLine[];
  /** The rendered page, as PNG bytes. */
  png: Uint8Array;
  /** The page size in points. */
  size: [number, number];
}

export async function designDocx(pages: DesignPage[], o: { title?: string } = {}): Promise<Uint8Array> {
  const art: ArtPage[] = [];
  const pageSizes: [number, number][] = [];
  const hidden: PositionedLine[] = [];
  for (const [i, page] of pages.entries()) {
    pageSizes.push(page.size);
    hidden.push(...page.lines.map((l) => ({ ...l, vanish: true })));
    art.push({
      page: i,
      shapes: [],
      images: [{ id: 0, rect: { x: 0, y: 0, w: page.size[0], h: page.size[1] }, data: page.png, png: true, name: '' }],
    });
  }
  return docxFromBlocks(
    layoutBlocks(hidden, [], {
      pageWidth: pageSizes[0]?.[0],
      pageHeight: pageSizes[0]?.[1],
      noProof: true,
      vanish: true,
    }),
    { ...o, pageSizes, art },
  );
}
