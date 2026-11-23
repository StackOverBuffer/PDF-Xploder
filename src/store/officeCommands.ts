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

const S = useStore.getState;

/** The whole document as a best-effort .docx. */
export async function exportDocx(): Promise<void> {
  const s = S();
  if (!s.pdf) return;
  await s.run('Exporting…', async () => {
    const [{ textLines }, { docxFromBlocks }] = await Promise.all([
      import('../lib/textLines'),
      import('../lib/office/docxWrite'),
    ]);
    const { blocksFromLines } = await import('../lib/office/lines');
    const name = baseName(s.fileName || 'document');
    const lines = await textLines(s.pdf!, s.pageIds.map((_, i) => i), reportProgress);
    downloadBlob(
      docxFromBlocks(blocksFromLines(lines), { title: name }),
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
    const [{ textLines }, { fillTables }, { xlsxFromSheets }, ocrRaster, ocrTables, { renderToCanvas }] = await Promise.all([
      import('../lib/textLines'),
      import('../lib/office/tables'),
      import('../lib/office/xlsxWrite'),
      import('../lib/ocr/raster'),
      import('../lib/ocr/tables'),
      import('../lib/pdfjs'),
    ]);
    const name = baseName(s.fileName || 'document');
    const lines = await textLines(s.pdf!, s.pageIds.map((_, i) => i), reportProgress);
    // Table geometry in image pixels at 150 dpi; the text lines map in through the same scale.
    const scale = 150 / 72;
    const sheets: Sheet[] = [];
    const n = s.pageIds.length;
    for (const [i] of s.pageIds.entries()) {
      reportProgress(i, n);
      const page = await s.pdf!.getPage(i + 1);
      const canvas = await renderToCanvas(page, scale);
      const image = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      const raster = ocrRaster.createRaster(canvas.width, canvas.height);
      raster.data.set(image.data);
      const gray = ocrRaster.toGray(raster);
      const bin = ocrRaster.binarize(gray, ocrRaster.otsu(gray));
      const tables = ocrTables.detectTables(ocrTables.detectRulings(bin, { dpi: 72 * scale }, raster), 72 * scale);
      if (!tables.length) continue;
      const pageHeight = canvas.height / scale;
      for (const hit of fillTables(lines.filter((l) => l.page === i), tables, scale, pageHeight)) {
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
