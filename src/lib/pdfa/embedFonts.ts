/**
 * PDF/A requires every font to be embedded. Simple fonts (Type 1, TrueType) that the file
 * only names, such as the standard 14 fonts (Helvetica, Times…), get a font program built
 * from the bundled Noto fonts (trueType.ts): same widths, so the text keeps its layout,
 * and a /ToUnicode map, so it stays searchable and copyable.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFContext, type PDFDocument } from '@cantoo/pdf-lib';
import { readFont } from '../content/fonts';
import { loadFontBytes, type FontKey } from '../fonts';
import { buildCodeFont, type CodeGlyph } from './trueType';

const N = (k: string) => PDFName.of(k);
const FONT_FILES = ['FontFile', 'FontFile2', 'FontFile3'];

export interface FontReport {
  /** Fonts that were embedded. */
  embedded: string[];
  /** Fonts that could not be embedded (with why). */
  failed: { name: string; reason: string }[];
  /** Characters drawn empty because no bundled font has them. */
  missingGlyphs: number;
}

/** A font descriptor has a font program. */
const hasProgram = (fd: unknown) => fd instanceof PDFDict && FONT_FILES.some((k) => fd.has(N(k)));

/** The font dictionaries of the document, with their references. */
export function fontDicts(doc: PDFDocument): [PDFRef | undefined, PDFDict][] {
  const out: [PDFRef | undefined, PDFDict][] = [];
  const seen = new Set<PDFDict>();
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(N('Type')) === N('Font') && !seen.has(obj)) {
      seen.add(obj);
      out.push([ref, obj]);
    }
  }
  // Fonts written directly into a resource dictionary.
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const dicts = obj instanceof PDFStream ? [obj.dict] : obj instanceof PDFDict ? [obj] : [];
    for (const d of dicts) {
      const res = d.get(N('Resources'));
      const fonts = res instanceof PDFDict ? res.get(N('Font')) : undefined;
      const all = d.get(N('Font')) instanceof PDFDict ? [d.get(N('Font')) as PDFDict] : [];
      if (fonts instanceof PDFDict) all.push(fonts);
      for (const f of all) {
        for (const [, v] of f.entries()) {
          if (v instanceof PDFDict && !seen.has(v) && v.has(N('Subtype'))) {
            seen.add(v);
            out.push([undefined, v]);
          }
        }
      }
    }
  }
  return out;
}

/** Whether a font needs a font program: simple fonts without one, and Type 0 fonts whose descendant has none. */
export function isUnembedded(font: PDFDict): boolean {
  const sub = font.lookup(N('Subtype'))?.toString();
  if (sub === '/Type3') return false;
  if (sub === '/Type0') {
    const d = font.lookup(N('DescendantFonts'));
    const desc = d instanceof PDFArray ? d.lookup(0) : undefined;
    return !(desc instanceof PDFDict && hasProgram(desc.lookup(N('FontDescriptor'))));
  }
  return !hasProgram(font.lookup(N('FontDescriptor')));
}

const nameOf = (font: PDFDict) => font.lookup(N('BaseFont'))?.toString().slice(1).replace(/^[A-Z]{6}\+/, '') ?? 'Font';

function isBold(font: PDFDict, name: string): boolean {
  const fd = font.lookup(N('FontDescriptor'));
  const weight = fd instanceof PDFDict ? fd.lookup(N('FontWeight')) : undefined;
  const flags = fd instanceof PDFDict ? fd.lookup(N('Flags')) : undefined;
  if (weight instanceof PDFNumber && weight.asNumber() >= 600) return true;
  if (flags instanceof PDFNumber && flags.asNumber() & (1 << 18)) return true;
  return /bold|black|heavy|semibold|demi/i.test(name);
}

const isItalic = (name: string) => /italic|oblique/i.test(name);

/** A ToUnicode CMap for single-byte codes. */
export function toUnicodeCMap(map: Map<number, string>): Uint8Array {
  const hex = (s: string) => Array.from(s, (ch) => ch.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const entries = [...map].filter(([, u]) => u);
  const chunks: string[] = [];
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    chunks.push(`${part.length} beginbfchar\n${part.map(([c, u]) => `<${c.toString(16).padStart(2, '0')}> <${hex(u)}>`).join('\n')}\nendbfchar`);
  }
  const text = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
${chunks.join('\n')}
endcmap
CMapName currentdict /CIDResource defineresource pop
end
end`;
  return new TextEncoder().encode(text);
}

/** Six letters for the subset tag, from the font's name and the document's file. */
function tagFor(name: string, salt: number): string {
  let h = 0x811c9dc5 ^ salt;
  for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  let t = '';
  for (let i = 0; i < 6; i++) t += String.fromCharCode(65 + ((h >>> (i * 5)) & 31) % 26);
  return t;
}

/** Replace one simple font's dictionary entries with an embedded TrueType font. */
async function embedSimple(ctx: PDFContext, font: PDFDict, salt: number): Promise<{ missing: number }> {
  const name = nameOf(font);
  const info = readFont('F', font);
  const codes: CodeGlyph[] = [];
  const toUni = new Map<number, string>();
  for (let code = 0; code < 256; code++) {
    const unicode = info.unicode(code);
    codes.push({ code, unicode, width: Math.round(info.width(code) * 1000) });
    if (unicode) toUni.set(code, unicode);
  }
  const symbolic = /Symbol|Dingbats/i.test(name);
  const candidates: FontKey[] = symbolic ? ['symbols', 'sans'] : isBold(font, name) ? ['sansBold', 'sans', 'symbols'] : ['sans', 'symbols'];
  let built: Awaited<ReturnType<typeof buildCodeFont>> | undefined;
  for (const key of candidates) {
    const donor = await loadFontBytes(key);
    if (!donor) continue;
    const b = await buildCodeFont(donor, codes);
    if (!built || b.missing.length < built.missing.length) built = b;
    if (!b.missing.length) break;
  }
  if (!built) throw new Error('No bundled font could be loaded');

  const base = `${tagFor(name, salt)}+${name.replace(/[^\x21-\x7e]|[()<>[\]{}/%#]/g, '')}`;
  const file = ctx.flateStream(built.bytes, { Length1: built.bytes.length });
  const italic = isItalic(name);
  const descriptor = ctx.obj({
    Type: 'FontDescriptor',
    FontName: base,
    // Symbolic: the codes select glyphs through the font's own (3,0) cmap, not a character set.
    Flags: 4 | (italic ? 64 : 0),
    FontBBox: built.bbox,
    ItalicAngle: italic && !built.italicAngle ? -12 : built.italicAngle,
    Ascent: built.ascent,
    Descent: built.descent,
    CapHeight: built.capHeight,
    StemV: isBold(font, name) ? 120 : 80,
    FontFile2: ctx.register(file),
  });
  font.set(N('Subtype'), N('TrueType'));
  font.set(N('BaseFont'), N(base));
  font.delete(N('Encoding'));
  font.set(N('FirstChar'), PDFNumber.of(0));
  font.set(N('LastChar'), PDFNumber.of(255));
  font.set(N('Widths'), ctx.obj(codes.map((c) => c.width)));
  font.set(N('FontDescriptor'), ctx.register(descriptor));
  if (!font.has(N('ToUnicode')) && toUni.size) font.set(N('ToUnicode'), ctx.register(ctx.flateStream(toUnicodeCMap(toUni))));
  return { missing: built.missing.filter((c) => toUni.has(c)).length };
}

/** Embed every simple font the document only names. */
export async function embedMissingFonts(doc: PDFDocument): Promise<FontReport> {
  const report: FontReport = { embedded: [], failed: [], missingGlyphs: 0 };
  const salt = (Date.now() ^ (Math.random() * 0x7fffffff)) >>> 0;
  for (const [, font] of fontDicts(doc)) {
    if (!isUnembedded(font)) continue;
    const name = nameOf(font);
    const sub = font.lookup(N('Subtype'))?.toString();
    if (sub === '/Type0') {
      report.failed.push({ name, reason: 'cid' });
      continue;
    }
    try {
      const r = await embedSimple(doc.context, font, salt);
      report.embedded.push(name);
      report.missingGlyphs += r.missing;
    } catch (e) {
      report.failed.push({ name, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return report;
}
