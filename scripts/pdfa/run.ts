/**
 * Convert test documents to PDF/A, for veraPDF to validate (CI job "pdfa", see README.md).
 *
 *   npm run pdfa [-- <folder of PDFs>]
 *
 * Without a folder, the fixtures (fixtures.ts) are converted, each to PDF/A-2b and -3b.
 * The files go to .pdfa/out/<name>.<level>.pdf, the conversion reports to
 * .pdfa/out/reports.json.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setFontSource } from '../../src/lib/fonts';
import { setSubsetWasmLoader } from '../../src/lib/subset';
import { load } from '../../src/lib/pdfOps';
import { convertToPdfA, savePdfA, type PdfALevel, type PdfAReport } from '../../src/lib/pdfa/convert';
import { FIXTURES, type Fixture } from './fixtures';

const FONTS: Record<string, string> = {
  sans: 'public/fonts/NotoSans-Regular.ttf',
  sansBold: 'public/fonts/NotoSans-Bold.ttf',
  symbols: 'public/fonts/NotoSansSymbols2-Regular.ttf',
};
setFontSource(async (key) => (FONTS[key] ? new Uint8Array(readFileSync(FONTS[key])) : null));
setSubsetWasmLoader(async () => readFileSync('node_modules/harfbuzzjs/dist/harfbuzz-subset.wasm'));

const out = '.pdfa/out';
mkdirSync(out, { recursive: true });

const folder = process.argv[2];
const inputs: Fixture[] = folder
  ? readdirSync(folder).filter((f) => f.toLowerCase().endsWith('.pdf')).sort().map((f) => ({ name: basename(f, '.pdf'), bytes: async () => new Uint8Array(readFileSync(join(folder, f))) }))
  : FIXTURES;
const levels: PdfALevel[] = ['2B', '3B'];

const reports: Record<string, PdfAReport | { error: string }> = {};
let failed = 0;
for (const input of inputs) {
  const bytes = await input.bytes();
  for (const level of levels) {
    const file = `${input.name}.${level.toLowerCase()}.pdf`;
    try {
      const doc = await load(bytes);
      const report = await convertToPdfA(doc, level);
      writeFileSync(join(out, file), await savePdfA(doc));
      reports[file] = report;
      const problems = report.problems.length ? `  problems: ${JSON.stringify(report.problems)}` : '';
      console.log(`${file}: fonts embedded ${report.fontsEmbedded.length}, actions removed ${report.actionsRemoved + report.scriptsRemoved}, CMYK converted ${report.cmykConverted}${problems}`);
    } catch (e) {
      failed++;
      reports[file] = { error: String(e) };
      console.error(`${file}: conversion failed: ${e instanceof Error ? e.stack : e}`);
    }
  }
}
writeFileSync(join(out, 'reports.json'), JSON.stringify(reports, null, 2));
if (failed) process.exit(1);
