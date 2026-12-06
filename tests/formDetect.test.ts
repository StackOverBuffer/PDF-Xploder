import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream, rgb, type PDFFont, type PDFPage } from '@cantoo/pdf-lib';
import { createProposedFields, detectFields, type Proposal } from '../src/lib/formDetect';
import { assignNames, detectPage, nameFromLabel, tokenize } from '../src/lib/formDetect/detect';
import { rasterVectors } from '../src/lib/formDetect/raster';
import { createRaster, fillBox } from '../src/lib/ocr/raster';
import * as forms from '../src/lib/forms';

async function openPdfjs(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
}

async function detect(bytes: Uint8Array, pages = [0]): Promise<Proposal[]> {
  const pdf = await openPdfjs(bytes);
  try {
    return await detectFields(bytes, pdf as never, { pages, fields: await forms.getFormFields(bytes) });
  } finally {
    await pdf.loadingTask.destroy();
  }
}

type Draw = (page: PDFPage, font: PDFFont) => void;
async function make(...draws: Draw[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const draw of draws) draw(doc.addPage([595, 842]), font);
  return doc.save();
}

const text = (page: PDFPage, font: PDFFont, s: string, x: number, y: number, size = 10) => page.drawText(s, { x, y, size, font });
const hline = (page: PDFPage, x0: number, x1: number, y: number, thickness = 0.75) => page.drawLine({ start: { x: x0, y }, end: { x: x1, y }, thickness });
const vline = (page: PDFPage, x: number, y0: number, y1: number, thickness = 0.75) => page.drawLine({ start: { x, y: y0 }, end: { x, y: y1 }, thickness });
const box = (page: PDFPage, x: number, y: number, w: number, h: number) => page.drawRectangle({ x, y, width: w, height: h, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });

const summary = (ps: Proposal[]) => ps.map((p) => [p.name, p.kind]);
const inside = (p: Proposal, x: number, y: number) => x >= p.rect.x && x <= p.rect.x + p.rect.w && y >= p.rect.y && y <= p.rect.y + p.rect.h;

describe('text tokens', () => {
  it('splits underscore runs and box glyphs from labels', () => {
    const { phrases, marks } = tokenize([{ str: 'Name: ____________ Date: ______', x: 50, y: 700, w: 200, size: 10 }]);
    expect(phrases.map((p) => p.text)).toEqual(['Name:', 'Date:']);
    expect(marks.map((m) => m.kind)).toEqual(['underscores', 'underscores']);
    expect(marks[0].x0).toBeGreaterThan(phrases[0].x1 - 1);
    expect(marks[0].x1).toBeLessThan(phrases[1].x0 + 1);
    expect(marks[1].x1).toBeCloseTo(250, 3);
  });

  it('names fields from labels: sanitised, unique, dates marked', () => {
    expect(nameFromLabel('First name:', 'text')).toBe('First name');
    expect(nameFromLabel('Ort, Datum:', 'date')).toBe('Ort, Datum_date');
    expect(nameFromLabel('Date of birth', 'date')).toBe('Date of birth');
    expect(nameFromLabel('e.g. Mr.', 'text')).toBe('e g Mr');
    expect(nameFromLabel('', 'checkbox')).toBe('Check Box');
    const named = assignNames(
      [
        { page: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, kind: 'text', label: 'Name:', source: 'line' },
        { page: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, kind: 'text', label: 'Name', source: 'line' },
        { page: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, kind: 'radio', label: 'Yes', group: 'Member', source: 'circle' },
        { page: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, kind: 'radio', label: 'No', group: 'Member', source: 'circle' },
      ],
      ['Name'],
    );
    expect(named.map((n) => n.name)).toEqual(['Name_2', 'Name_3', 'Member', 'Member']);
  });
});

describe('form field recognition', () => {
  it('finds fields on underscores, after labels on rules and in small boxes', async () => {
    const bytes = await make((p, f) => {
      text(p, f, 'Name: ________________________', 50, 760);
      text(p, f, 'Email', 50, 730);
      hline(p, 120, 350, 728);
      text(p, f, 'Date', 380, 730);
      hline(p, 410, 540, 728);
      box(p, 50, 696, 10, 10);
      text(p, f, 'I agree to the terms', 66, 698);
      text(p, f, 'Newsletter', 66, 676); // a label without a box: nothing
      box(p, 300, 696, 10, 10);
      text(p, f, 'Send me a copy', 316, 698);
    });
    const ps = await detect(bytes);
    expect(summary(ps)).toEqual([
      ['Name', 'text'],
      ['Email', 'text'],
      ['Date', 'date'],
      ['I agree to the terms', 'checkbox'],
      ['Send me a copy', 'checkbox'],
    ]);
    const name = ps[0];
    // On the underscores, from the end of the label, about one line high.
    expect(name.rect.x).toBeGreaterThan(70);
    expect(name.rect.x + name.rect.w).toBeLessThan(225);
    expect(name.rect.h).toBeGreaterThanOrEqual(12);
    expect(inside(ps[1], 200, 733)).toBe(true);
    expect(ps[3].rect).toMatchObject({ w: expect.closeTo(10, 0), h: expect.closeTo(10, 0) });
  });

  it('makes a signature field from a line labelled below, and a date field next to it', async () => {
    const bytes = await make((p, f) => {
      hline(p, 50, 250, 200);
      text(p, f, 'Signature', 50, 188, 8);
      hline(p, 330, 500, 200);
      text(p, f, 'Datum', 330, 188, 8);
      text(p, f, 'Unterschrift: __________________', 50, 120);
    });
    const ps = await detect(bytes);
    expect(summary(ps)).toEqual([
      ['Signature', 'signature'],
      ['Datum_date', 'date'],
      ['Unterschrift', 'signature'],
    ]);
    expect(ps[0].rect.y).toBeGreaterThanOrEqual(200);
    expect(ps[0].rect.h).toBeGreaterThan(20);
  });

  it('does not make a field per rule of a ruled data table', async () => {
    const bytes = await make((p, f) => {
      const cols = [50, 200, 350, 500];
      const rows = [700, 680, 660, 640, 620, 600];
      for (const y of rows) hline(p, cols[0], cols[3], y);
      for (const x of cols) vline(p, x, rows[rows.length - 1], rows[0]);
      const data = [['Item', 'Quantity', 'Price'], ['Chain', '1', '24.90'], ['Brake pads', '2', '18.00'], ['Labour', '1.5 h', '60.00'], ['Total', '', '102.90']];
      data.forEach((row, r) => row.forEach((s, c) => s && text(p, f, s, cols[c] + 4, rows[r] - 14)));
      // A table ruled with horizontal lines only, every row filled.
      const ys = [500, 480, 460, 440];
      for (const y of ys) hline(p, 50, 500, y);
      ['Monday 9:00 to 17:00', 'Tuesday 9:00 to 17:00', 'Wednesday closed'].forEach((s, i) => text(p, f, s, 54, ys[i] - 14));
      // A decorative rule under a heading.
      text(p, f, 'Opening hours', 50, 520, 14);
      hline(p, 50, 545, 515, 1.5);
    });
    expect(await detect(bytes)).toEqual([]);
  });

  it('fills the empty cells of a form table, named after the row labels', async () => {
    const bytes = await make((p, f) => {
      const ys = [700, 676, 652, 628];
      for (const y of ys) hline(p, 50, 450, y);
      vline(p, 50, 628, 700);
      vline(p, 180, 628, 700);
      vline(p, 450, 628, 700);
      ['First name', 'Last name', 'Street'].forEach((s, i) => text(p, f, s, 54, ys[i] - 16));
    });
    const ps = await detect(bytes);
    expect(summary(ps)).toEqual([['First name', 'text'], ['Last name', 'text'], ['Street', 'text']]);
    expect(ps[0].rect.x).toBeGreaterThan(180);
    expect(ps[0].rect.x + ps[0].rect.w).toBeLessThan(450);
  });

  it('makes one comb field of a row of small boxes and skips existing fields', async () => {
    let bytes = await make((p, f) => {
      text(p, f, 'Postcode', 50, 703);
      for (let i = 0; i < 5; i++) box(p, 120 + i * 14, 700, 14, 14);
      text(p, f, 'Phone', 50, 663);
      hline(p, 120, 320, 660);
    });
    bytes = (await forms.createField(bytes, 'text', 0, { x: 120, y: 661, w: 200, h: 16 }, 'Phone')).bytes;
    const ps = await detect(bytes);
    expect(summary(ps)).toEqual([['Postcode', 'text']]);
    expect(ps[0].comb).toBe(5);
    expect(ps[0].rect.w).toBeGreaterThan(65);
  });

  it('finds check box glyphs in the text', async () => {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const sym = await doc.embedFont(await readFile('public/fonts/NotoSansSymbols2-Regular.ttf'));
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p = doc.addPage([595, 842]);
    p.drawText('☐', { x: 50, y: 700, size: 12, font: sym });
    text(p, font, 'Yes', 66, 700);
    p.drawText('☐', { x: 120, y: 700, size: 12, font: sym });
    text(p, font, 'No', 136, 700);
    const ps = await detect(await doc.save());
    expect(summary(ps)).toEqual([['Yes', 'checkbox'], ['No', 'checkbox']]);
    expect(ps[0].rect.x).toBeGreaterThanOrEqual(49);
    expect(ps[0].rect.x + ps[0].rect.w).toBeLessThan(64);
  });

  it('finds radio buttons, captions in boxes and lined writing areas', async () => {
    const bytes = await make((p, f) => {
      // Radio buttons: small circles with a group label left of the first.
      text(p, f, 'Pick-up', 50, 763);
      p.drawCircle({ x: 205, y: 766, size: 5, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });
      text(p, f, 'I will collect it', 216, 763);
      p.drawCircle({ x: 205, y: 746, size: 5, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });
      text(p, f, 'Deliver it', 216, 743);
      // A box with a caption at its top.
      box(p, 50, 640, 250, 40);
      text(p, f, 'Address', 54, 670, 7);
      // A label above three empty writing lines.
      text(p, f, 'Comments', 50, 600);
      for (const y of [580, 560, 540]) hline(p, 50, 400, y);
    });
    const ps = await detect(bytes);
    expect(summary(ps)).toEqual([
      ['Pick-up', 'radio'],
      ['Pick-up', 'radio'],
      ['Address', 'text'],
      ['Comments', 'text'],
    ]);
    expect(ps[3].multiline).toBe(true);
    expect(ps[3].rect.y).toBeLessThan(545);
    expect(ps[2].rect.y + ps[2].rect.h).toBeLessThan(670);
  });

  it('turns accepted proposals into real fields in one step', async () => {
    const bytes = await make((p, f) => {
      text(p, f, 'Name: ________________________', 50, 760);
      box(p, 50, 696, 10, 10);
      text(p, f, 'I agree', 66, 698);
      hline(p, 50, 250, 200);
      text(p, f, 'Signature', 50, 188, 8);
      text(p, f, 'Pick-up', 50, 563);
      p.drawCircle({ x: 205, y: 566, size: 5, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });
      text(p, f, 'Collect', 216, 563);
      p.drawCircle({ x: 205, y: 546, size: 5, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });
      text(p, f, 'Deliver', 216, 543);
    });
    const ps = await detect(bytes);
    const { bytes: out, names } = await createProposedFields(bytes, ps);
    expect(names.sort()).toEqual(['I agree', 'Name', 'Pick-up', 'Signature']);
    const fields = await forms.getFormFields(out);
    expect(fields.map((f) => [f.name, f.kind]).sort()).toEqual([['I agree', 'checkbox'], ['Name', 'text'], ['Pick-up', 'radio'], ['Signature', 'signature']]);
    expect(fields.find((f) => f.kind === 'radio')).toMatchObject({ options: ['Collect', 'Deliver'] });
    // Running again finds nothing new: the fields are there now.
    expect(await detect(out)).toEqual([]);
    // pdf.js sees the widgets.
    const pdf = await openPdfjs(out);
    const annots = await (await pdf.getPage(1)).getAnnotations();
    expect(annots.filter((a: { subtype: string }) => a.subtype === 'Widget').length).toBe(5);
    await pdf.loadingTask.destroy();
  });

  it('reads the rules and boxes of a scanned page', () => {
    const dpi = 100;
    const img = createRaster(827, 1169);
    const px = (pt: number) => Math.round((pt * dpi) / 72);
    // A rule 3 inches long and a 12 pt check box.
    fillBox(img, { x0: px(150), y0: px(100), x1: px(366), y1: px(100) + 2 }, [0, 0, 0]);
    const b = { x0: px(50), y0: px(200), x1: px(62), y1: px(212) };
    fillBox(img, { ...b, y1: b.y0 + 2 }, [0, 0, 0]);
    fillBox(img, { ...b, y0: b.y1 - 2 }, [0, 0, 0]);
    fillBox(img, { ...b, x1: b.x0 + 2 }, [0, 0, 0]);
    fillBox(img, { ...b, x0: b.x1 - 2 }, [0, 0, 0]);
    const { lines, shapes } = rasterVectors(img, dpi, 842);
    const rule = lines.find((l) => l.dir === 'h' && l.a1 - l.a0 > 200)!;
    expect(Math.abs(rule.at - (842 - 100))).toBeLessThan(1.5);
    expect(shapes).toHaveLength(1);
    expect(shapes[0].rect.w).toBeGreaterThan(9);
    // With labels from the (OCR) text layer, both become fields.
    const ps = detectPage({
      page: 0,
      box: { x: 0, y: 0, w: 595, h: 842 },
      text: [{ str: 'Name', x: 60, y: 744, w: 25, size: 10 }, { str: 'Insured', x: 68, y: 632, w: 35, size: 10 }],
      lines,
      shapes,
      existing: [],
    });
    expect(ps.map((p) => [p.label, p.kind])).toEqual([['Name', 'text'], ['Insured', 'checkbox']]);
  });
});

describe('created fields', () => {
  it('have no border or background over the boxes the page draws', async () => {
    const bytes = await make((p, f) => {
      text(p, f, 'Name', 50, 705);
      box(p, 120, 700, 200, 18);
      text(p, f, 'Jo', 124, 705);
      box(p, 50, 670, 10, 10);
      text(p, f, 'I agree', 66, 672);
      text(p, f, 'Pick-up', 50, 563);
      p.drawCircle({ x: 205, y: 566, size: 5, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });
      text(p, f, 'Collect', 216, 563);
      p.drawCircle({ x: 205, y: 546, size: 5, borderWidth: 0.75, borderColor: rgb(0, 0, 0) });
      text(p, f, 'Deliver', 216, 543);
    });
    const { bytes: out } = await createProposedFields(bytes, await detect(bytes));
    const doc = await PDFDocument.load(out);
    const widgets = doc.getForm().getFields().flatMap((fl) => fl.acroField.getWidgets());
    expect(widgets).toHaveLength(4);
    for (const w of widgets) {
      expect(w.getAppearanceCharacteristics()?.getBackgroundColor()).toBeUndefined();
      expect(w.getBorderStyle()?.getWidth()).toBe(0);
      // The appearances (of an unchecked box) paint no white box or border over the page.
      const n = w.dict.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'));
      const streams = n instanceof PDFDict ? [n.lookup(PDFName.of('Off'))] : [n];
      expect(streams.length).toBeGreaterThan(0);
      for (const st of streams) {
        const ops = new TextDecoder().decode(decodePDFRawStream(st as PDFRawStream).decode());
        expect(ops).not.toMatch(/(^|\s)1 1 1 rg/);
        expect(ops).not.toMatch(/(^|\s)0 0 0 RG/);
      }
    }
  });
});
