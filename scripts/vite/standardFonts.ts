/**
 * Loads pdf-lib's metrics of the 14 standard PDF fonts (Helvetica, Times, Courier…) on first use
 * instead of at startup: about 100 KB gzipped of compressed width tables that only matter when a
 * document embeds one of these fonts, which needs a document first.
 *
 * pdf-lib's Font.js imports all 14 tables statically and reads them synchronously in Font.load().
 * This plugin rewrites Font.js to read them from `virtual:standard-font-metrics`, which fetches
 * them as one on-demand chunk. src/lib/vendor/pdfLib.ts makes PDFDocument.load() and create()
 * wait for that chunk, so every document is created after the tables are there.
 */
import type { Plugin } from 'vite';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

const FONT_DIR = fileURLToPath(new URL('../../node_modules/@cantoo/pdf-lib/es/packages/standard-fonts/', import.meta.url));
const PDF_LIB = fileURLToPath(new URL('../../src/lib/vendor/pdfLib.ts', import.meta.url));
const METRICS = 'virtual:standard-font-metrics';
const DATA = 'virtual:standard-font-data';

export function lazyStandardFonts(): Plugin {
  return {
    name: 'lazy-standard-fonts',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === METRICS || id === DATA) return '\0' + id;
      // The app's `@cantoo/pdf-lib` is src/lib/vendor/pdfLib.ts, which itself imports the package.
      if (id === '@cantoo/pdf-lib' && importer !== PDF_LIB) return PDF_LIB;
    },
    load(id) {
      if (id === '\0' + METRICS)
        return [
          '/** Font name → compressed metrics, filled by loadStandardFontMetrics(). */',
          'export const metrics = {};',
          'let loading;',
          'export function loadStandardFontMetrics() {',
          `  return (loading ??= import(${JSON.stringify(DATA)}).then((m) => { Object.assign(metrics, m.default); }, (e) => { loading = undefined; throw e; }));`,
          '}',
        ].join('\n');
      if (id === '\0' + DATA) {
        // The font tables only: all-encodings.compressed.json stays with Encoding.js, which needs it at startup.
        const files = readdirSync(FONT_DIR).filter((f) => f.endsWith('.compressed.json') && !f.startsWith('all-encodings'));
        if (files.length !== 14) throw new Error(`lazy-standard-fonts: expected 14 font tables in ${FONT_DIR}, found ${files.length}`);
        return (
          files.map((f, i) => `import f${i} from ${JSON.stringify(FONT_DIR + f)};`).join('\n') +
          `\nexport default {${files.map((f, i) => `${JSON.stringify(f.replace('.compressed.json', ''))}: f${i}`).join(', ')}};\n`
        );
      }
    },
    transform(code, id) {
      if (id.replace(/\\/g, '/').split('?')[0] !== FONT_DIR.replace(/\\/g, '/') + 'Font.js') return;
      const imports = /^import \w+ from '\.\/[\w-]+\.compressed\.json'.*;\n/gm;
      const table = /const compressedJsonForFontName = \{[^}]*\};/;
      const read = 'const json = decompressJson(compressedJsonForFontName[fontName]);';
      if ((code.match(imports) ?? []).length !== 14 || !table.test(code) || !code.includes(read))
        throw new Error('lazy-standard-fonts: @cantoo/pdf-lib changed its standard-fonts/Font.js; update scripts/vite/standardFonts.ts');
      return code
        .replace(imports, '')
        .replace(table, `import { metrics as compressedJsonForFontName } from ${JSON.stringify(METRICS)};`)
        .replace(
          read,
          `const data = compressedJsonForFontName[fontName];\n    if (!data) throw new Error('The metrics of the standard font ' + fontName + ' are not loaded yet: create or load the document with PDFDocument.create() or load() from src/lib/vendor/pdfLib.ts.');\n    const json = decompressJson(data);`,
        );
    },
  };
}
