import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as real from 'html-entities';
import { decode, encode } from '../src/lib/vendor/xmlEntities';
import { lazyStandardFonts } from '../scripts/vite/standardFonts';
import { loadStandardFontMetrics, metrics } from 'virtual:standard-font-metrics';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';

describe('XML entity stand-in for html-entities', () => {
  it('encodes like the package with its defaults', () => {
    for (const s of ['', 'plain', `a<b>&"c'`, 'Grüße & €', '😀 <x/>']) expect(encode(s)).toBe(real.encode(s));
    expect(encode(undefined)).toBe('');
  });

  it('decodes XML entities and numeric references', () => {
    for (const s of ['&lt;a&gt; &amp;amp; &quot;q&quot; &apos;', '&#228;&#xE4;&#X1F600;', 'no entities', '&#65;&#x42;'])
      expect(decode(s)).toBe(real.decode(s));
    expect(decode('&#1114112;')).toBe('�');
    // Not an XML entity: left as written.
    expect(decode('&nbsp;')).toBe('&nbsp;');
  });
});

describe('standard font metrics on first use', () => {
  const plugin = lazyStandardFonts();
  const transform = plugin.transform as (code: string, id: string) => string | undefined;
  const fontJs = require.resolve('@cantoo/pdf-lib').replace(/cjs[\\/]index\.js$/, 'es/packages/standard-fonts/Font.js');

  it("rewrites pdf-lib's Font.js to read the tables from the on-demand module", () => {
    const out = transform(readFileSync(fontJs, 'utf8'), fontJs)!;
    expect(out).not.toMatch(/\.compressed\.json/);
    expect(out).toContain("from \"virtual:standard-font-metrics\"");
    expect(transform('const x = 1;', '/other/Font.js')).toBeUndefined();
  });

  it('fails the build if pdf-lib changes Font.js', () => {
    expect(() => transform('export class Font {}', fontJs)).toThrow(/changed/);
  });

  it('loads all 14 tables before a document exists', async () => {
    await PDFDocument.create();
    expect(Object.keys(metrics).sort()).toEqual(Object.values(StandardFonts).sort());
    await loadStandardFontMetrics();
    const doc = await PDFDocument.create();
    const font = doc.embedStandardFont(StandardFonts.Helvetica);
    expect(font.widthOfTextAtSize('Hello', 10)).toBeGreaterThan(20);
  });
});
