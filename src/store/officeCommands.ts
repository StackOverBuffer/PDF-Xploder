/**
 * Export to Word and Excel: the text layer becomes a .docx (headings, paragraphs, lists),
 * tables detected by the OCR rulings engine on rendered pages become an .xlsx workbook.
 * The Office libraries load on demand — this module is imported by the ribbon, which is
 * start-up code, so no static import of src/lib/office may appear here.
 */
import { reportProgress, useStore } from './store';
import { baseName, downloadBlob } from '../lib/download';
import { tf } from '../lib/i18n';
import type { Sheet } from '../lib/office/xlsxRead';
import type { PDFDocumentProxy } from '../lib/pdfjs';
import type { PositionedLine } from '../lib/textLines';
import type { TableHit } from '../lib/office/tables';
import type { ArtPage } from '../lib/office/docxWrite';

const S = useStore.getState;

/** Ruling-line tables of one page, filled with that page's text lines (geometry at 150 dpi). */
async function tablesOfPage(pdf: PDFDocumentProxy, pageIndex: number, lines: PositionedLine[]): Promise<TableHit[]> {
  const [{ fillTables }, ocrRaster, ocrTables, { renderToCanvas }] = await Promise.all([
    import('../lib/office/tables'),
    import('../lib/ocr/raster'),
    import('../lib/ocr/tables'),
    import('../lib/pdfjs'),
  ]);
  const scale = 150 / 72;
  const page = await pdf.getPage(pageIndex + 1);
  const canvas = await renderToCanvas(page, scale);
  const image = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
  const raster = ocrRaster.createRaster(canvas.width, canvas.height);
  raster.data.set(image.data);
  const gray = ocrRaster.toGray(raster);
  const bin = ocrRaster.binarize(gray, ocrRaster.otsu(gray));
  const tables = ocrTables.detectTables(ocrTables.detectRulings(bin, { dpi: 72 * scale }, raster), 72 * scale);
  if (!tables.length) return [];
  const pageHeight = canvas.height / scale;
  return fillTables(lines.filter((l) => l.page === pageIndex), tables, scale, pageHeight);
}

/** The whole document as a best-effort .docx: sizes, spacing, alignment, page breaks and tables. */
export async function exportDocx(): Promise<void> {
  const s = S();
  if (!s.pdf) return;
  await s.run('Exporting…', async () => {
    const [{ textLines }, { docxFromBlocks }, { renderToCanvas }] = await Promise.all([
      import('../lib/textLines'),
      import('../lib/office/docxWrite'),
      import('../lib/pdfjs'),
    ]);
    const { layoutBlocks } = await import('../lib/office/layout');
    const content = await import('../lib/content/page');
    const { decorateLines, artFromPage } = await import('../lib/office/art');
    const name = baseName(s.fileName || 'document');
    const lines = await textLines(s.pdf!, s.pageIds.map((_, i) => i), reportProgress);
    // The content parser (Edit Objects' model) supplies colours, weights and the artwork.
    const editDoc = await content.loadForEditing(s.bytes!);
    const { drawingLike } = await import('../lib/office/art');
    const pageSizes: [number, number][] = [];
    const art: ArtPage[] = [];
    const perPage: typeof lines[] = [];
    const imagePages = new Set<number>();
    const n = s.pageIds.length;
    for (const [i] of s.pageIds.entries()) {
      reportProgress(i, n);
      const page = await s.pdf!.getPage(i + 1);
      const viewport = page.getViewport({ scale: 1 });
      pageSizes.push([viewport.width, viewport.height]);
      const editPage = editDoc.getPages()[i];
      const pc = content.readPage(editPage);
      const infos = content.describeObjects(pc);
      // A drawing-heavy page (plans, diagrams) reconstructs as garbage in Word; such a
      // page goes out as its rendered image with the text hidden but selectable instead.
      if (drawingLike(infos, viewport.width * viewport.height)) {
        imagePages.add(i);
        const scale = 150 / 72;
        const canvas = await renderToCanvas(page, scale);
        const img = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        const { pngFromRgba } = await import('../lib/office/art');
        const data = await pngFromRgba(new Uint8Array(img.data), canvas.width, canvas.height);
        art.push({ page: i, shapes: [], images: [{ id: 0, rect: { x: 0, y: 0, w: viewport.width, h: viewport.height }, data, png: true, name: '' }] });
        perPage.push(lines.filter((l) => l.page === i));
        continue;
      }
      perPage.push(decorateLines(lines.filter((l) => l.page === i), infos));
      const { shapes, images } = await artFromPage(pc, editPage);
      art.push({ page: i, shapes, images: images.map((img) => ({ ...img, name: '' })) });
    }
    const blocks = layoutBlocks(perPage.flat(), [], { pageWidth: pageSizes[0]?.[0], pageHeight: pageSizes[0]?.[1] });
    // The text of image pages is hidden: the page image carries what is visible.
    for (const b of blocks) if (b.page !== undefined && imagePages.has(b.page)) b.vanish = true;
    downloadBlob(
      docxFromBlocks(blocks, { title: name, pageSizes, art }),
      `${name}.docx`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });
}

/** Design copy: every page as a full-bleed image, the text invisible but selectable on top. */
export async function exportDocxDesign(): Promise<void> {
  const s = S();
  if (!s.pdf) return;
  await s.run('Exporting…', async () => {
    const [{ textLines }, { designDocx }, { pngFromRgba }, { renderToCanvas }] = await Promise.all([
      import('../lib/textLines'),
      import('../lib/office/design'),
      import('../lib/office/art'),
      import('../lib/pdfjs'),
    ]);
    const name = baseName(s.fileName || 'document');
    const lines = await textLines(s.pdf!, s.pageIds.map((_, i) => i), reportProgress);
    const pages: { lines: typeof lines; png: Uint8Array; size: [number, number] }[] = [];
    const n = s.pageIds.length;
    for (const [i] of s.pageIds.entries()) {
      reportProgress(i, n);
      const page = await s.pdf!.getPage(i + 1);
      const viewport = page.getViewport({ scale: 1 });
      const scale = 150 / 72;
      const canvas = await renderToCanvas(page, scale);
      const image = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      pages.push({
        lines: lines.filter((l) => l.page === i),
        png: await pngFromRgba(new Uint8Array(image.data), canvas.width, canvas.height),
        size: [viewport.width, viewport.height],
      });
    }
    downloadBlob(
      await designDocx(pages, { title: name }),
      `${name}.docx`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });
}

/** Tables of the document (ruling-line detection on rendered pages) as an .xlsx workbook. */
export async function exportXlsx(): Promise<void> {
  const s = S();
  if (!s.pdf) return;
  await s.run('Exporting…', async () => {
    const [{ textLines }, { xlsxFromSheets }] = await Promise.all([
      import('../lib/textLines'),
      import('../lib/office/xlsxWrite'),
    ]);
    const name = baseName(s.fileName || 'document');
    const lines = await textLines(s.pdf!, s.pageIds.map((_, i) => i), reportProgress);
    const sheets: Sheet[] = [];
    const n = s.pageIds.length;
    for (const [i] of s.pageIds.entries()) {
      reportProgress(i, n);
      for (const hit of await tablesOfPage(s.pdf!, i, lines)) {
        if (hit.rows.some((row) => row.some((cell) => cell !== ''))) sheets.push({ name: tf('Table {n}', { n: sheets.length + 1 }), rows: hit.rows });
      }
    }
    if (!sheets.length) {
      S().notify('No tables found.');
      return;
    }
    downloadBlob(
      xlsxFromSheets(sheets),
      `${name}.xlsx`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  });
}
