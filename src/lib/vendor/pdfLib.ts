/**
 * @cantoo/pdf-lib as the app imports it (vite.config.ts points `@cantoo/pdf-lib` here).
 *
 * The metrics of the 14 standard fonts load on first use (scripts/vite/standardFonts.ts), not at
 * startup. pdf-lib reads them synchronously when a document embeds a standard font, and only a
 * document can do that: so PDFDocument.load() and create() wait for them first.
 */
import { PDFDocument } from '@cantoo/pdf-lib';
import { loadStandardFontMetrics } from 'virtual:standard-font-metrics';

export * from '@cantoo/pdf-lib';

const { load, create } = PDFDocument;
PDFDocument.load = (async (...args: Parameters<typeof load>) => {
  await loadStandardFontMetrics();
  return load.apply(PDFDocument, args);
}) as typeof load;
PDFDocument.create = (async (...args: Parameters<typeof create>) => {
  await loadStandardFontMetrics();
  return create.apply(PDFDocument, args);
}) as typeof create;
