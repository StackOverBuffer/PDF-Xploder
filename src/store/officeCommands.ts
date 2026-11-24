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
    const [{ textLines }, { docxFromBlocks }] = await Promise.all([
      import('../lib/textLines'),
      import('../lib/office/docxWrite'),
    ]);
    const { layoutBlocks } = await import('../lib/office/layout');
    const name = baseName(s.fileName || 'document');
    const lines = await textLines(s.pdf!, s.pageIds.map((_, i) => i), reportProgress);
    const tables: { page: number; y: number; x: number; w: number; rows: string[][] }[] = [];
    let pageSize: [number, number] | undefined;
    const n = s.pageIds.length;
    for (const [i] of s.pageIds.entries()) {
      reportProgress(i, n);
      const page = await s.pdf!.getPage(i + 1);
      const viewport = page.getViewport({ scale: 1 });
      pageSize ??= [viewport.width, viewport.height];
      for (const hit of await tablesOfPage(s.pdf!, i, lines)) tables.push({ page: i, y: hit.y, x: hit.x, w: hit.w, rows: hit.rows });
    }
    downloadBlob(
      docxFromBlocks(layoutBlocks(lines, tables, { pageWidth: pageSize?.[0], pageHeight: pageSize?.[1] }), { title: name, pageSize }),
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
