import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFStream, decodePDFRawStream } from '@cantoo/pdf-lib';
import { load } from '../src/lib/pdfOps';
import { convertToPdfA, savePdfA, unembeddedFonts, type PdfALevel } from '../src/lib/pdfa/convert';
import { buildCodeFont, readCmap } from '../src/lib/pdfa/trueType';
import { cmykOps, cmykToRgb } from '../src/lib/pdfa/cmyk';
import { describePdfA } from '../src/store/pdfaCommands';
import { readSfnt } from '../src/lib/sfnt';
import { parseContent } from '../src/lib/content/syntax';
import { FIXTURES } from '../scripts/pdfa/fixtures';

const N = (k: string) => PDFName.of(k);
const fixture = (name: string) => FIXTURES.find((f) => f.name === name)!.bytes();

async function convert(name: string, level: PdfALevel = '2B') {
  const doc = await load(await fixture(name));
  const report = await convertToPdfA(doc, level);
  const out = await PDFDocument.load(await savePdfA(doc));
  return { report, out };
}

function text(s: unknown): string {
  if (s instanceof PDFRawStream) return new TextDecoder('latin1').decode(decodePDFRawStream(s).decode());
  if (s instanceof PDFStream) return new TextDecoder('latin1').decode(s.getContents());
  return '';
}

/** Every content stream's text (pages, forms, appearances). */
function allContent(doc: PDFDocument): string {
  let all = '';
  for (const page of doc.getPages()) {
    const c = page.node.Contents();
    for (const s of c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c]) all += text(s) + '\n';
  }
  for (const [, obj] of doc.context.enumerateIndirectObjects()) if (obj instanceof PDFStream && obj.dict.lookup(N('Subtype')) === N('Form')) all += text(obj) + '\n';
  return all;
}

describe('code font (fonts PDF/A needs embedded)', () => {
  const donor = new Uint8Array(readFileSync('public/fonts/NotoSans-Regular.ttf'));

  it('gives each code its own glyph with the PDF width, through a (3,0) cmap', async () => {
    const codes = [
      { code: 65, unicode: 'A', width: 667 },
      { code: 66, unicode: 'A', width: 500 }, // same character, another width
      { code: 1, unicode: '', width: 250 },
      { code: 200, unicode: '\u{1F600}', width: 1000 }, // not in the donor
    ];
    const font = await buildCodeFont(donor, codes);
    const { tables } = readSfnt(font.bytes);
    const get = (tag: string) => tables.find((t) => t.tag === tag)!.data;
    const cmap = get('cmap');
    expect(cmap[4] << 8 | cmap[5]).toBe(3); // platform 3
    expect(cmap[6] << 8 | cmap[7]).toBe(0); // encoding 0 (symbol)
    // A format 4 reader that reads the (3,0) table the same way as a Unicode one.
    const patched = cmap.slice();
    patched[7] = 1;
    const gid = readCmap(patched);
    const hmtx = get('hmtx');
    const adv = (g: number) => (hmtx[g * 4] << 8) | hmtx[g * 4 + 1];
    for (const c of codes) {
      const g = gid(0xf000 + c.code);
      expect(g, `code ${c.code}`).toBeGreaterThan(0);
      expect(gid(c.code)).toBe(g);
      expect(adv(g)).toBe(c.width);
    }
    expect(gid(0xf000 + 65)).not.toBe(gid(0xf000 + 66));
    expect(gid(0xf000 + 67)).toBe(0); // a code not asked for
    expect(font.missing).toEqual([200]);
    expect(tables.map((t) => t.tag)).not.toContain('GSUB');
  });
});

describe('CMYK to RGB', () => {
  it('rewrites operators and colour spaces of content', () => {
    const ops = parseContent(new TextEncoder().encode('0 0 0 1 k 1 0 0 0 K /DeviceCMYK cs 0 1 0 0 sc /CS1 CS 0 0 1 0 SCN /DeviceGray cs 0.5 sc'));
    const out = cmykOps(ops, (n) => n === 'CS1')!;
    expect(out.map((o) => o.op)).toEqual(['rg', 'RG', 'cs', 'sc', 'CS', 'SCN', 'cs', 'sc']);
    expect(out[0].args).toEqual([0, 0, 0]);
    expect(out[1].args).toEqual([0, 1, 1]);
    expect(out[3].args).toEqual([1, 0, 1]);
    expect(out[5].args).toEqual([1, 1, 0]);
    expect(out[7].args).toEqual([0.5]);
    expect(cmykToRgb(0, 0, 0, 0)).toEqual([1, 1, 1]);
  });
});

describe('PDF/A conversion', () => {
  it('embeds the standard fonts and keeps the text', async () => {
    const { report, out } = await convert('standard-fonts');
    expect(new Set(report.fontsEmbedded)).toEqual(new Set(['Helvetica', 'Helvetica-Bold', 'Times-Roman', 'Times-Italic', 'Courier', 'Symbol', 'ZapfDingbats']));
    expect(unembeddedFonts(out)).toEqual([]);
    expect(report.problems).toEqual([]);
    for (const [, obj] of out.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFDict) || obj.get(N('Type')) !== N('Font')) continue;
      expect(obj.get(N('Subtype'))).toBe(N('TrueType'));
      expect(obj.has(N('Encoding'))).toBe(false);
      expect(obj.lookup(N('ToUnicode'))).toBeInstanceOf(PDFStream);
      expect((obj.lookup(N('Widths')) as PDFArray).size()).toBe(256);
    }
  });

  it('writes the output intent, the PDF/A metadata and an /ID', async () => {
    for (const level of ['2B', '3B'] as const) {
      const { out } = await convert('comments', level);
      const intents = out.catalog.lookup(N('OutputIntents')) as PDFArray;
      expect(intents.size()).toBe(1);
      const intent = intents.lookup(0) as PDFDict;
      expect(intent.get(N('S'))).toBe(N('GTS_PDFA1'));
      expect(intent.lookup(N('DestOutputProfile'))).toBeInstanceOf(PDFStream);
      const xmp = text(out.catalog.lookup(N('Metadata')));
      expect(xmp).toMatch(new RegExp(`pdfaid:part(>|=")${level[0]}`));
      expect(xmp).toMatch(/pdfaid:conformance(>|=")B/);
      expect(out.context.trailerInfo.ID).toBeDefined();
      expect(out.context.trailerInfo.Encrypt).toBeUndefined();
    }
  });

  it('makes comments printable, with only a normal appearance', async () => {
    const { out } = await convert('comments');
    const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r) as PDFDict);
    expect(annots.length).toBeGreaterThan(5);
    for (const a of annots) {
      if (a.get(N('Subtype')) === N('Popup')) continue;
      expect(((a.lookup(N('F')) as PDFNumber).asNumber() & 4), String(a.get(N('Subtype')))).toBe(4);
      const ap = a.lookup(N('AP')) as PDFDict;
      expect(ap.keys().map(String)).toEqual(['/N']);
    }
  });

  it('removes scripts and forbidden actions, keeps links and fields', async () => {
    const { report, out } = await convert('form');
    expect(report.scriptsRemoved + report.actionsRemoved).toBeGreaterThanOrEqual(3);
    expect(out.catalog.has(N('OpenAction'))).toBe(false);
    expect(out.getPage(0).node.has(N('AA'))).toBe(false);
    const all = [...out.context.enumerateIndirectObjects()].map(([, o]) => o).filter((o): o is PDFDict => o instanceof PDFDict);
    expect(all.some((d) => d.has(N('AA')))).toBe(false);
    expect(all.some((d) => d.lookup(N('S')) === N('JavaScript') || d.lookup(N('S')) === N('ResetForm') || d.lookup(N('S')) === N('Launch'))).toBe(false);
    const links = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r) as PDFDict).filter((a) => a.get(N('Subtype')) === N('Link'));
    expect(links.map((l) => (l.lookup(N('A')) as PDFDict | undefined)?.get(N('S'))?.toString())).toEqual([undefined, '/URI']);
    const form = out.catalog.lookup(N('AcroForm')) as PDFDict;
    expect(form.lookup(N('NeedAppearances'))?.toString()).not.toBe('true');
    const names = out.getForm().getFields().map((f) => f.getName()).sort();
    expect(names).toEqual(['agree', 'choice', 'name', 'pick', 'send']); // the hidden one went
    const push = out.getForm().getButton('send').acroField.getWidgets()[0];
    expect((push.dict.lookup(N('AP')) as PDFDict).lookup(N('N'))).not.toBeInstanceOf(PDFStream); // states, as PDF/A wants
    expect(unembeddedFonts(out)).toEqual([]);
  });

  it('turns device CMYK into RGB', async () => {
    const { report, out } = await convert('cmyk');
    expect(report.problems).toEqual([]);
    expect(report.cmykConverted).toBeGreaterThan(0);
    const content = allContent(out);
    expect(content).not.toMatch(/\bk\b|\bK\b|DeviceCMYK/);
    for (const [, obj] of out.context.enumerateIndirectObjects()) {
      const dicts = obj instanceof PDFStream ? [obj.dict] : obj instanceof PDFDict ? [obj] : [];
      for (const d of dicts) for (const [, v] of d.entries()) expect(v === N('DeviceCMYK')).toBe(false);
      if (obj instanceof PDFArray) expect(obj.asArray().includes(N('DeviceCMYK'))).toBe(false);
    }
  });

  it('removes attachments for PDF/A-2b and declares them for PDF/A-3b', async () => {
    const two = await convert('attachments', '2B');
    expect(two.report.attachmentsRemoved).toBe(2);
    expect(two.out.catalog.lookup(N('Names'), PDFDict)?.has(N('EmbeddedFiles')) ?? false).toBe(false);
    const three = await convert('attachments', '3B');
    expect(three.report.attachmentsKept).toBe(2);
    const af = three.out.catalog.lookup(N('AF')) as PDFArray;
    expect(af.size()).toBe(2);
    for (let i = 0; i < 2; i++) {
      const spec = af.lookup(i) as PDFDict;
      expect(spec.has(N('AFRelationship'))).toBe(true);
      const file = (spec.lookup(N('EF')) as PDFDict).lookup(N('F')) as PDFStream;
      expect(file.dict.has(N('Subtype'))).toBe(true);
      expect((file.dict.lookup(N('Params')) as PDFDict).has(N('ModDate'))).toBe(true);
    }
  });

  it('fixes graphics states, images, layers and comments PDF/A forbids', async () => {
    const { report, out } = await convert('graphics');
    expect(report.annotationsRemoved).toBe(2); // the hidden square and the sound
    const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r) as PDFDict);
    expect(annots.length).toBe(1);
    expect(annots[0].lookup(N('AP'))).toBeInstanceOf(PDFDict);
    const dicts = [...out.context.enumerateIndirectObjects()].flatMap(([, o]) => (o instanceof PDFStream ? [o.dict] : o instanceof PDFDict ? [o] : []));
    const res = out.getPage(0).node.Resources()!;
    const gs = (res.lookup(N('ExtGState')) as PDFDict).lookup(N('GS0')) as PDFDict;
    expect(gs.has(N('TR'))).toBe(false);
    expect(gs.lookup(N('CA'))).toEqual(PDFNumber.of(0.5)); // transparency is allowed from PDF/A-2 on
    expect(dicts.some((d) => d.lookup(N('Interpolate'))?.toString() === 'true')).toBe(false);
    const d = (out.catalog.lookup(N('OCProperties')) as PDFDict).lookup(N('D')) as PDFDict;
    expect(d.has(N('AS'))).toBe(false);
    expect(d.has(N('Name'))).toBe(true);
  });

  it('converts the sample document without problems', async () => {
    const { report, out } = await convert('sample-en');
    expect(report.problems).toEqual([]);
    expect(unembeddedFonts(out)).toEqual([]);
    expect(out.getPageCount()).toBe(7);
  });

  it('describes the result for the message', () => {
    const base = { level: '2B' as const, fontsEmbedded: ['Helvetica', 'Helvetica'], missingGlyphs: 0, scriptsRemoved: 1, actionsRemoved: 1, annotationsRemoved: 0, attachmentsRemoved: 0, attachmentsKept: 0, cmykConverted: 0 };
    expect(describePdfA({ ...base, problems: [] })).toEqual({ ok: true, text: 'Saved a PDF/A-2b copy. 1 font(s) embedded, 2 script(s) or action(s) removed.' });
    const bad = describePdfA({ ...base, problems: [{ kind: 'font', name: 'MS-Mincho' }, { kind: 'cmykImage', count: 2 }] });
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain('will not pass validation: 1 font(s) could not be embedded, 2 CMYK image(s) could not be converted');
  });
});
