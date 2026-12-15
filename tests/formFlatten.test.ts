import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { PDFBool, PDFDict, PDFDocument, PDFStream, PDFHexString, PDFName, PDFNumber, StandardFonts, type PDFForm, type PDFPage } from '@cantoo/pdf-lib';
import * as ops from '../src/lib/pdfOps';
import { appearanceMissesResources } from '../src/lib/formFlatten';

/** The page's text as pdf.js reads it: each piece with where it starts (user space). */
async function words(bytes: Uint8Array): Promise<{ str: string; x: number; y: number }[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
  const tc = await (await pdf.getPage(1)).getTextContent();
  return tc.items.flatMap((i) => ('str' in i && i.str.trim() ? [{ str: i.str, x: i.transform[4], y: i.transform[5] }] : []));
}

/** A text field "name" (filled in, appearance drawn) at x 50…250, y 300…324, and a checked box. */
async function form(change: (doc: PDFDocument, form: PDFForm, page: PDFPage) => void = () => {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const f = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const t = f.createTextField('name');
  t.addToPage(page, { x: 50, y: 300, width: 200, height: 24, font });
  t.setText('Drawn value');
  const c = f.createCheckBox('box');
  c.addToPage(page, { x: 50, y: 250, width: 16, height: 16 });
  c.check();
  f.updateFieldAppearances();
  change(doc, f, page);
  // Saved as written: the appearances stay as the change left them.
  return doc.save({ updateFieldAppearances: false });
}

const flatten = (bytes: Uint8Array) => ops.setFormValues(bytes, {}, { flatten: true });

describe('flattening a form', () => {
  it('paints the values where the fields were and leaves no field', async () => {
    const flat = await flatten(await form());
    expect(await ops.getFormFields(flat)).toEqual([]);
    const [w] = (await words(flat)).filter((x) => x.str.includes('Drawn value'));
    expect(w.x).toBeGreaterThan(50);
    expect(w.x).toBeLessThan(60);
    expect(w.y).toBeGreaterThan(300);
    expect(w.y).toBeLessThan(324);
  });

  it('draws values another program filled in without appearances (NeedAppearances)', async () => {
    const bytes = await form((_doc, f) => {
      // As fill-in tools leave it: the new value in /V, the old appearance, and a request to redraw.
      f.getTextField('name').acroField.dict.set(PDFName.of('V'), PDFHexString.fromText('Filled elsewhere'));
      f.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
    });
    const text = (await words(await flatten(bytes))).map((w) => w.str).join(' ');
    expect(text).toContain('Filled elsewhere');
    expect(text).not.toContain('Drawn value');
  });

  it('leaves hidden fields out', async () => {
    const bytes = await form((_doc, f) => {
      f.getTextField('name').acroField.getWidgets()[0].dict.set(PDFName.of('F'), PDFNumber.of(2 | 4));
    });
    const flat = await flatten(bytes);
    expect(await ops.getFormFields(flat)).toEqual([]);
    expect((await words(flat)).map((w) => w.str).join(' ')).not.toContain('Drawn value');
  });

  it('fits an appearance turned by its /Matrix into the field (Acrobat, turned pages)', async () => {
    const bytes = await form((doc, f) => {
      const w = f.getTextField('name').acroField.getWidgets()[0];
      w.dict.set(PDFName.of('Rect'), doc.context.obj([50, 100, 74, 300]));
      const helv = doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' });
      const ap = doc.context.stream('/Tx BMC q BT /Helv 12 Tf 2 8 Td (Turned) Tj ET Q EMC', {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 24], Matrix: [0, 1, -1, 0, 0, 0], Resources: { Font: { Helv: helv } },
      });
      w.dict.set(PDFName.of('AP'), doc.context.obj({ N: doc.context.register(ap) }));
    });
    const [w] = (await words(await flatten(bytes))).filter((x) => x.str === 'Turned');
    // Read upwards inside x 50…74, y 100…300.
    expect(w.x).toBeGreaterThan(50);
    expect(w.x).toBeLessThan(74);
    expect(w.y).toBeGreaterThanOrEqual(100);
    expect(w.y).toBeLessThan(300);
  });

  it('paints an appearance its writer left without /Subtype /Form', async () => {
    const bytes = await form((_doc, f) => {
      const ap = f.getTextField('name').acroField.getWidgets()[0].getNormalAppearance();
      (f.doc.context.lookup(ap) as PDFStream).dict.delete(PDFName.of('Subtype'));
    });
    expect((await words(await flatten(bytes))).map((w) => w.str).join(' ')).toContain('Drawn value');
  });

  it('draws a field anew from its value when its appearance uses a font it does not carry', async () => {
    const bytes = await form((doc, f) => {
      const w = f.getTextField('name').acroField.getWidgets()[0];
      const ap = doc.context.stream('/Tx BMC q BT /TT7 1 Tf 12 0 0 12 2 4 Tm (Drawn value) Tj ET Q EMC', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 24], Resources: {} });
      w.dict.set(PDFName.of('AP'), doc.context.obj({ N: doc.context.register(ap) }));
    });
    const flat = await flatten(bytes);
    const [w] = (await words(flat)).filter((x) => x.str.includes('Drawn value'));
    expect(w.y).toBeGreaterThan(300);
    expect(w.y).toBeLessThan(324);
    // Drawn with the field's own font, which the page now carries.
    const doc = await PDFDocument.load(flat);
    const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
    const drawn = xobjects.keys().map((k) => doc.context.lookup(xobjects.get(k)) as PDFStream);
    expect(drawn.some((s) => !appearanceMissesResources(s) && s.dict.lookup(PDFName.of('BBox')) !== undefined)).toBe(true);
  });

  it('for printing, draws a field anew when its appearance uses a font it does not carry', async () => {
    const bytes = await form((doc, f) => {
      const w = f.getTextField('name').acroField.getWidgets()[0];
      const ap = doc.context.stream('/Tx BMC BT /TT7 12 Tf 2 4 Td (Drawn value) Tj ET EMC', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 24], Resources: {} });
      w.dict.set(PDFName.of('AP'), doc.context.obj({ N: doc.context.register(ap) }));
    });
    const doc = await PDFDocument.load(await ops.flattenFormFields(bytes));
    const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
    const drawn = xobjects.keys().map((k) => doc.context.lookup(xobjects.get(k)) as PDFStream);
    expect(drawn.length).toBe(2);
    expect(drawn.every((s) => !appearanceMissesResources(s))).toBe(true);
  });

  it('paints and removes widgets the form does not list', async () => {
    const bytes = await form((doc) => {
      doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict).set(PDFName.of('Fields'), doc.context.obj([]));
    });
    const flat = await flatten(bytes);
    expect((await words(flat)).map((w) => w.str).join(' ')).toContain('Drawn value');
    const page = (await PDFDocument.load(flat)).getPage(0);
    expect(page.node.Annots()?.size() ?? 0).toBe(0);
  });
});
