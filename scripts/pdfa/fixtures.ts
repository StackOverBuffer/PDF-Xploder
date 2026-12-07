/**
 * Documents with the things PDF/A forbids or requires, to convert and validate
 * (run.ts, tests/pdfa.test.ts). Each is built with pdf-lib and the app's own code, so the
 * set covers what users make here as well as what other programs write.
 */
import { readFile } from 'node:fs/promises';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFString,
  StandardFonts,
  rgb,
} from '@cantoo/pdf-lib';
import { exportWithAnnotations } from '../../src/lib/pdfOps';
import { createSampleDocument } from '../../src/lib/sample';
import type { Annotation } from '../../src/lib/types';

const N = (k: string) => PDFName.of(k);

/** Text in the standard fonts (not embedded), the way many programs write it. */
async function standardFonts(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Standard fonts');
  const page = doc.addPage();
  const fonts = [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.TimesRoman, StandardFonts.TimesRomanItalic, StandardFonts.Courier, StandardFonts.Symbol, StandardFonts.ZapfDingbats];
  for (const [i, f] of fonts.entries()) {
    const font = await doc.embedFont(f);
    const text = f === StandardFonts.Symbol ? 'αβγδ' : f === StandardFonts.ZapfDingbats ? '✓✔✗' : `${f}: Grüße, naïve café – 25 € “quoted”`;
    page.drawText(text, { x: 40, y: 780 - i * 32, size: 16, font, color: rgb(0.1, 0.2, 0.5) });
  }
  return doc.save();
}

/** Comments of every kind the app draws, with popups. */
async function comments(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawText('Commented page', { x: 40, y: 780, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
  const base = { color: '#d03020', opacity: 1, author: 'Reviewer', createdAt: 0 };
  const annots: Annotation[] = [
    { ...base, id: '1', type: 'highlight', rects: [{ x: 40, y: 50, w: 150, h: 18 }], opacity: 0.4, comment: 'Check this' },
    { ...base, id: '2', type: 'underline', rects: [{ x: 40, y: 80, w: 150, h: 12 }] },
    { ...base, id: '3', type: 'ink', width: 2, paths: [[{ x: 300, y: 100 }, { x: 340, y: 140 }, { x: 380, y: 100 }]] },
    { ...base, id: '4', type: 'rect', rect: { x: 50, y: 150, w: 80, h: 40 }, width: 2, fill: '#ffe08a' },
    { ...base, id: '5', type: 'ellipse', rect: { x: 150, y: 150, w: 80, h: 40 }, width: 2, fill: null },
    { ...base, id: '6', type: 'arrow', p1: { x: 260, y: 200 }, p2: { x: 360, y: 260 }, width: 2 },
    { ...base, id: '7', type: 'polygon', vertices: [{ x: 40, y: 300 }, { x: 90, y: 330 }, { x: 120, y: 300 }, { x: 80, y: 280 }], width: 2, fill: '#00aaff' },
    { ...base, id: '8', type: 'cloud', vertices: [{ x: 300, y: 300 }, { x: 380, y: 320 }, { x: 360, y: 360 }, { x: 290, y: 350 }], width: 2, fill: null },
    { ...base, id: '9', type: 'text', rect: { x: 40, y: 400, w: 220, h: 60 }, text: 'A text box – Grüße, ✓', fontSize: 12, border: true },
    { ...base, id: '10', type: 'note', at: { x: 400, y: 420 }, text: 'A sticky note', popup: { open: true, rect: { x: 420, y: 300, w: 160, h: 100 } } },
    { ...base, id: '11', type: 'stamp', rect: { x: 300, y: 500, w: 140, h: 44 }, label: 'Approved' },
  ] as Annotation[];
  return exportWithAnnotations(await doc.save(), [annots], { author: 'Reviewer' });
}

/** A form with fields, a script, a reset button, hidden fields and additional actions. */
async function form(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const f = doc.getForm();
  const name = f.createTextField('name');
  name.setText('Jane Example');
  name.addToPage(page, { x: 40, y: 740, width: 220, height: 24 });
  const agree = f.createCheckBox('agree');
  agree.addToPage(page, { x: 40, y: 700, width: 16, height: 16 });
  agree.check();
  const pick = f.createDropdown('pick');
  pick.addOptions(['One', 'Two']);
  pick.select('Two');
  pick.addToPage(page, { x: 40, y: 660, width: 120, height: 22 });
  const radio = f.createRadioGroup('choice');
  radio.addOptionToPage('a', page, { x: 40, y: 620, width: 14, height: 14 });
  radio.addOptionToPage('b', page, { x: 70, y: 620, width: 14, height: 14 });
  radio.select('b');
  const button = f.createButton('send');
  button.addToPage('Send', page, { x: 200, y: 660, width: 80, height: 22 });
  const hidden = f.createTextField('hidden');
  hidden.addToPage(page, { x: 300, y: 740, width: 100, height: 20 });
  const ctx = doc.context;
  // Scripts and actions PDF/A does not allow.
  const widget = hidden.acroField.getWidgets()[0].dict;
  widget.set(N('F'), PDFNumber.of(2));
  name.acroField.dict.set(N('AA'), ctx.obj({ K: { S: 'JavaScript', JS: PDFString.of('event.value = event.value.toUpperCase();') } }));
  doc.catalog.set(N('OpenAction'), ctx.obj({ S: 'JavaScript', JS: PDFString.of('app.alert("hi")') }));
  page.node.set(N('AA'), ctx.obj({ O: { S: 'Launch', F: PDFString.of('calc.exe') } }));
  const reset = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 560, 140, 580], Border: [0, 0, 0], A: { S: 'ResetForm' } });
  const link = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 520, 140, 540], Border: [0, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.org/') } });
  page.node.addAnnot(ctx.register(reset));
  page.node.addAnnot(ctx.register(link));
  (f.acroForm.dict as PDFDict).set(N('NeedAppearances'), ctx.obj(true));
  return doc.save();
}

/** Device CMYK in every common place: operators, a spot colour, a gradient, an image. */
async function cmyk(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  page.drawRectangle({ x: 20, y: 300, width: 100, height: 60, color: { type: 'CMYK', cyan: 0.8, magenta: 0.1, yellow: 0, key: 0.1 } as never });
  page.drawRectangle({ x: 140, y: 300, width: 100, height: 60, borderColor: { type: 'CMYK', cyan: 0, magenta: 0.9, yellow: 0.8, key: 0 } as never, borderWidth: 4 });
  const tint = ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0.6, 1, 0], N: 1 });
  const spot = ctx.obj([N('Separation'), N('Orange'), N('DeviceCMYK'), tint]);
  const shading = ctx.obj({ ShadingType: 2, ColorSpace: N('DeviceCMYK'), Coords: [20, 0, 380, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0, 0], C1: [0, 0, 1, 0], N: 1 } });
  const px = new Uint8Array(4 * 4 * 4).map((_, i) => (i % 4 === 1 ? 200 : 20));
  const image = ctx.register(ctx.flateStream(px, { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceCMYK', BitsPerComponent: 8 }));
  const res = page.node.Resources()!;
  res.set(N('ColorSpace'), ctx.obj({ CS0: spot, CS1: N('DeviceCMYK') }));
  res.set(N('Shading'), ctx.obj({ Sh0: shading }));
  const xo = res.lookup(N('XObject'));
  if (xo instanceof PDFDict) xo.set(N('Im0'), image);
  else res.set(N('XObject'), ctx.obj({ Im0: image }));
  const extra = ctx.stream(new TextEncoder().encode(
    'q /CS0 cs 0.8 scn 20 200 100 60 re f Q\nq /CS1 CS 0 0 0 1 SCN 3 w 140 200 100 60 re S Q\nq 20 120 360 60 re W n /Sh0 sh Q\nq 80 0 0 80 300 20 cm /Im0 Do Q\n',
  ));
  const contents = page.node.Contents();
  const list = contents instanceof PDFArray ? contents.asArray() : contents ? [page.node.get(N('Contents'))!] : [];
  page.node.set(N('Contents'), ctx.obj([...list, ctx.register(extra)]));
  return doc.save();
}

/** File attachments: removed for PDF/A-2b, kept as associated files for PDF/A-3b. */
async function attachments(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage().drawText('With attachments', { x: 40, y: 780, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
  await doc.attach(new TextEncoder().encode('a,b\n1,2\n'), 'data.csv', { mimeType: 'text/csv', description: 'Data' });
  await doc.attach(new TextEncoder().encode('<x/>'), 'invoice.xml', { mimeType: 'text/xml' });
  return doc.save();
}

/** Graphics-state and image entries PDF/A forbids, optional content, a hidden comment. */
async function graphics(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const gs = ctx.obj({ Type: 'ExtGState', TR: N('Identity'), CA: 0.5, ca: 0.5, BM: N('Multiply') });
  const px = new Uint8Array(2 * 2 * 3).fill(128);
  const image = ctx.register(ctx.flateStream(px, { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 2, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Interpolate: true }));
  const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Layer') }));
  doc.catalog.set(N('OCProperties'), ctx.obj({ OCGs: [ocg], D: { ON: [ocg], AS: [{ Event: 'View', Category: ['View'], OCGs: [ocg] }] } }));
  const res = page.node.Resources()!;
  res.set(N('ExtGState'), ctx.obj({ GS0: gs }));
  res.set(N('XObject'), ctx.obj({ Im0: image }));
  res.set(N('Properties'), ctx.obj({ OC0: ocg }));
  page.node.set(N('Contents'), ctx.register(ctx.stream(new TextEncoder().encode('q /GS0 gs 1 0 0 rg 20 20 200 200 re f Q\n/OC /OC0 BDC q 100 0 0 100 200 200 cm /Im0 Do Q EMC\n'))));
  const hidden = ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 50, 50], F: 2, C: [1, 0, 0] });
  const noAppearance = ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [60, 10, 90, 40], C: [0, 0, 1] });
  const sound = ctx.obj({ Type: 'Annot', Subtype: 'Sound', Rect: [100, 10, 120, 30] });
  page.node.addAnnot(ctx.register(hidden));
  page.node.addAnnot(ctx.register(noAppearance));
  page.node.addAnnot(ctx.register(sound));
  return doc.save();
}

export interface Fixture {
  name: string;
  bytes: () => Promise<Uint8Array>;
}

const fromDisk = async (name: string) => new Uint8Array(await readFile(`public/sample/${name}`));

export const FIXTURES: Fixture[] = [
  { name: 'standard-fonts', bytes: standardFonts },
  { name: 'comments', bytes: comments },
  { name: 'form', bytes: form },
  { name: 'cmyk', bytes: cmyk },
  { name: 'attachments', bytes: attachments },
  { name: 'graphics', bytes: graphics },
  { name: 'sample-en', bytes: () => createSampleDocument('en', fromDisk) },
  { name: 'sample-de', bytes: () => createSampleDocument('de', fromDisk) },
];
