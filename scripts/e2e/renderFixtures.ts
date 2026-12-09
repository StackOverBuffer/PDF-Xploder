/**
 * The documents renderSave.e2e.ts saves through the app and compares page by page. Each is
 * made here with pdf-lib (no stored binary files) and holds something a save can get wrong:
 * fonts, images, transparency, page boxes and rotation, comments and filled fields drawn by
 * another program, and the app's own sample document.
 */
import { readFile } from 'node:fs/promises';
import {
  PDFDict,
  PDFDocument,
  PDFName,
  PDFStream,
  PDFString,
  StandardFonts,
  degrees,
  rgb,
  LineCapStyle,
  type PDFPage,
  type PDFRef,
} from '@cantoo/pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { createSampleDocument } from '../../src/lib/sample';

const asset = async (path: string) => new Uint8Array(await readFile(path));

/** The app's sample document (seven pages: forms, comments, a scan, a plan in landscape). */
export const samplePdf = () => createSampleDocument('en', (name) => asset(`public/sample/${name}`));

/**
 * Drawings and pictures: an embedded TrueType font, the 14 standard fonts, a JPEG scan, a PNG
 * with a palette, see-through shapes, dashed and curved lines, a landscape page, a page turned
 * by /Rotate and a page whose crop box cuts off part of it.
 */
export async function drawingPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle('Render check: drawings and pictures');
  const noto = await doc.embedFont(await asset('public/fonts/NotoSans-Regular.ttf'));
  const fonts = await Promise.all([StandardFonts.Helvetica, StandardFonts.TimesRomanBold, StandardFonts.CourierOblique, StandardFonts.Symbol].map((f) => doc.embedFont(f)));
  const jpg = await doc.embedJpg(await asset('public/sample/receipt-en.jpg'));
  const icon = await doc.embedPng(await asset('public/icons/icon-192.png'));

  const shapes = (page: PDFPage, label: string) => {
    const { height } = page.getSize();
    page.drawText(label, { x: 40, y: height - 60, size: 22, font: noto, color: rgb(0.1, 0.2, 0.4) });
    page.drawText('Grüße, naïve café — “quotes” – €12,50 · ½ ✓', { x: 40, y: height - 90, size: 13, font: noto });
    ['Helvetica 0123456789', 'Times Bold ABCDEFG', 'Courier Oblique {}[]()'].forEach((s, i) => page.drawText(s, { x: 40, y: height - 120 - i * 18, size: 12, font: fonts[i] }));
    page.drawText('abgdp', { x: 300, y: height - 120, size: 14, font: fonts[3] });
    page.drawRectangle({ x: 40, y: height - 300, width: 160, height: 100, color: rgb(0.9, 0.3, 0.2), borderColor: rgb(0, 0, 0), borderWidth: 2 });
    page.drawRectangle({ x: 120, y: height - 340, width: 160, height: 100, color: rgb(0.2, 0.4, 0.9), opacity: 0.5, borderOpacity: 0.5, borderColor: rgb(0, 0.3, 0), borderWidth: 4 });
    page.drawCircle({ x: 360, y: height - 260, size: 50, color: rgb(1, 0.8, 0), borderColor: rgb(0.4, 0.2, 0), borderWidth: 3, borderDashArray: [6, 4] });
    page.drawLine({ start: { x: 40, y: height - 370 }, end: { x: 500, y: height - 400 }, thickness: 5, color: rgb(0.3, 0.6, 0.3), lineCap: LineCapStyle.Round, dashArray: [12, 8] });
    page.drawSvgPath('M 0 0 C 40 -80 120 -80 160 0 S 280 80 320 0 L 320 40 Z', { x: 40, y: height - 440, color: rgb(0.6, 0.2, 0.7), opacity: 0.7, borderColor: rgb(0.2, 0, 0.3), borderWidth: 1.5 });
    page.drawImage(icon, { x: 400, y: height - 520, width: 96, height: 96, rotate: degrees(15) });
  };

  const portrait = doc.addPage([595, 842]);
  shapes(portrait, 'Portrait page');
  portrait.drawImage(jpg, { x: 40, y: 40, width: 248, height: 351 });
  portrait.drawImage(jpg, { x: 320, y: 60, width: 200, height: 283, opacity: 0.4 });

  const landscape = doc.addPage([842, 595]);
  shapes(landscape, 'Landscape page');

  const turned = doc.addPage([595, 842]);
  shapes(turned, 'Turned by /Rotate 90');
  turned.setRotation(degrees(90));

  const cropped = doc.addPage([595, 842]);
  shapes(cropped, 'Cropped page');
  cropped.setCropBox(20, 300, 500, 520);

  return doc.save({ useObjectStreams: false });
}

/** An annotation dictionary with an appearance stream, written the way another editor would. */
function annot(doc: PDFDocument, page: PDFPage, subtype: string, rect: [number, number, number, number], ops: string, extra: Record<string, unknown> = {}, resources?: PDFRef) {
  const [x0, y0, x1, y1] = rect;
  const ap = doc.context.stream(ops, {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, x1 - x0, y1 - y0],
    ...(resources ? { Resources: { Font: { Helv: resources } } } : {}),
  });
  const ref = doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: subtype,
      Rect: rect,
      F: 4,
      T: PDFString.of('Another editor'),
      M: PDFString.of('D:20261101120000Z'),
      AP: { N: doc.context.register(ap) },
      ...extra,
    } as never),
  );
  page.node.addAnnot(ref);
  return ref;
}

/**
 * Comments and a filled form as another program wrote them: each comment carries its own
 * appearance stream (which the app keeps), the fields their values and appearances.
 */
export async function foreignCommentsPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Render check: comments and fields from another editor');
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('Comments and fields written by another editor', { x: 50, y: 780, size: 18, font: helv });
  const body = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.';
  for (let i = 0; i < 6; i++) page.drawText(body, { x: 50, y: 740 - i * 18, size: 11, font: helv });

  // A highlight over the second line, multiplied onto the text.
  annot(doc, page, 'Highlight', [48, 718, 500, 734], '/GS0 gs 1 0.9 0 rg 0 0 452 16 re f', {
    C: [1, 0.9, 0],
    QuadPoints: [48, 734, 500, 734, 48, 718, 500, 718],
    Contents: PDFString.of('Check this sentence'),
  });
  // That appearance needs its blend mode in its resources.
  const hl = page.node.Annots()!.asArray().at(-1)!;
  const n = doc.context.lookup(hl, PDFDict).lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFStream);
  n.dict.set(PDFName.of('Resources'), doc.context.obj({ ExtGState: { GS0: { BM: 'Multiply', CA: 1, ca: 1 } } }));

  annot(doc, page, 'Square', [60, 520, 260, 620], '0.8 0.1 0.1 RG 3 w 1.5 1.5 197 97 re S', { C: [0.8, 0.1, 0.1], BS: { W: 3 }, Contents: PDFString.of('A box') });
  annot(doc, page, 'Circle', [300, 520, 500, 620], '0 0.4 0.8 RG 0.85 0.92 1 rg 2 w 100 98 m 155 98 199 76 199 50 c 199 24 155 2 100 2 c 45 2 1 24 1 50 c 1 76 45 98 100 98 c b', {
    C: [0, 0.4, 0.8],
    IC: [0.85, 0.92, 1],
    BS: { W: 2 },
  });
  annot(doc, page, 'Ink', [60, 400, 300, 500], '0.1 0.5 0.1 RG 2.5 w 1 J 1 j 10 20 m 60 90 110 10 160 80 c 190 30 210 60 230 50 c S', { C: [0.1, 0.5, 0.1], InkList: [[70, 420, 120, 490, 170, 410, 220, 480, 290, 450]] });
  annot(doc, page, 'FreeText', [320, 420, 540, 490], 'q 1 1 0.85 rg 0 0 220 70 re f 0.3 G 1 w 0.5 0.5 219 69 re S BT /Helv 12 Tf 0 g 8 48 Td (A text box from another) Tj 0 -16 Td (editor, with its own look.) Tj ET Q', {
    DA: PDFString.of('/Helv 12 Tf 0 g'),
    Contents: PDFString.of('A text box from another editor, with its own look.'),
  }, helv.ref);
  annot(doc, page, 'Stamp', [60, 260, 280, 340], 'q 0.75 0.1 0.1 RG 0.98 0.9 0.9 rg 4 w 2 2 216 76 re b BT /Helv 30 Tf 0.75 0.1 0.1 rg 28 28 Td (APPROVED) Tj ET Q', { Name: PDFName.of('Approved') }, helv.ref);

  // A filled form: a text field, a ticked check box and a choice, with their appearances.
  const form = doc.getForm();
  const name = form.createTextField('name');
  name.setText('Jo Example');
  name.addToPage(page, { x: 320, y: 300, width: 220, height: 24, font: helv });
  const agree = form.createCheckBox('agree');
  agree.addToPage(page, { x: 320, y: 260, width: 18, height: 18 });
  agree.check();
  const colour = form.createDropdown('colour');
  colour.addOptions(['Red', 'Green', 'Blue']);
  colour.select('Green');
  colour.addToPage(page, { x: 320, y: 220, width: 120, height: 22, font: helv });
  form.updateFieldAppearances(helv);

  return doc.save({ useObjectStreams: false });
}
