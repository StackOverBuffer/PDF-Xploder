import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream, degrees } from '@cantoo/pdf-lib';
import * as forms from '../src/lib/forms';
import { addPlaceholder, type PlaceholderKind } from '../src/lib/placeholders';
import { createTestCertificate, readP12, signPdf, verifySignatures } from '../src/lib/signature';

async function blank(rotate = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]).setRotation(degrees(rotate));
  return doc.save();
}

const opts = (label: string) => ({ label, dateFormat: 'dd.mm.yyyy' });

async function withAll(bytes: Uint8Array): Promise<Uint8Array> {
  const kinds: [PlaceholderKind, string][] = [['signature', 'Sign here'], ['initials', 'Initials'], ['date', 'Date'], ['name', 'Name']];
  let y = 300;
  for (const [kind, label] of kinds) {
    bytes = (await addPlaceholder(bytes, kind, 0, { x: 40, y, w: 150, h: 30 }, opts(label))).bytes;
    y -= 60;
  }
  return bytes;
}

/** The decoded normal appearance of each widget, by field name. */
async function appearances(bytes: Uint8Array): Promise<Record<string, string>> {
  const doc = await PDFDocument.load(bytes);
  const out: Record<string, string> = {};
  for (const f of doc.getForm().getFields()) {
    const ap = f.acroField.getWidgets()[0].dict.lookup(PDFName.of('AP'));
    const n = ap && (ap as import('@cantoo/pdf-lib').PDFDict).lookup(PDFName.of('N'));
    out[f.getName()] = n instanceof PDFRawStream ? new TextDecoder('latin1').decode(decodePDFRawStream(n).decode()) : '';
  }
  return out;
}

async function pdfjsAnnotations(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
  return (await pdf.getPage(1)).getAnnotations();
}

describe('placeholders for others to fill', () => {
  it('adds sign-here, initials, date and name boxes as form fields', async () => {
    const bytes = await withAll(await blank());
    const fields = await forms.getFormFields(bytes);
    expect(fields.map((f) => [f.name, f.kind, f.hint])).toEqual([
      ['Signature1', 'signature', 'Sign here'],
      ['Initials1', 'text', 'Initials'],
      ['Date1', 'text', 'Date'],
      ['Name1', 'text', 'Name'],
    ]);
    const [sig, initials, date, name] = fields;
    expect(sig).toMatchObject({ signed: false, widgets: [{ page: 0, rect: { x: 40, y: 300, w: 150, h: 30 } }] });
    expect(initials.props).toMatchObject({ required: true, alignment: 'center', tooltip: 'Initials' });
    expect(date.props).toMatchObject({ required: true, dateFormat: 'dd.mm.yyyy' });
    expect(name.props).toMatchObject({ required: true, alignment: 'left' });
    // Exactly where it was drawn (pdf-lib would grow it by half the border).
    expect(name.widgets[0].rect).toEqual({ x: 40, y: 120, w: 150, h: 30 });
    // A second one of a kind gets the next number.
    const more = (await addPlaceholder(bytes, 'name', 0, { x: 200, y: 20, w: 100, h: 20 }, opts('Name'))).bytes;
    expect((await forms.getFormFields(more)).map((f) => f.name)).toContain('Name2');
  });

  it('shows what goes in each box while it is empty, and readers see the fields', async () => {
    const bytes = await withAll(await blank());
    const ap = await appearances(bytes);
    expect(ap.Signature1).toMatch(/\(Sign here\) Tj|<[0-9A-F]+> Tj/);
    for (const name of ['Signature1', 'Initials1', 'Date1', 'Name1']) expect(ap[name]).toMatch(/re f/);
    const annots = await pdfjsAnnotations(bytes);
    expect(annots.map((a: { fieldName: string; fieldType: string; required: boolean }) => [a.fieldName, a.fieldType, a.required])).toEqual([
      ['Signature1', 'Sig', false],
      ['Initials1', 'Tx', true],
      ['Date1', 'Tx', true],
      ['Name1', 'Tx', true],
    ]);
    const doc = await PDFDocument.load(bytes);
    expect(doc.catalog.lookup(PDFName.of('AcroForm'))!.toString()).toContain('/SigFlags 1');
  });

  it('turns with a rotated page, and draws the label again when resized', async () => {
    let bytes = (await addPlaceholder(await blank(90), 'name', 0, { x: 100, y: 100, w: 30, h: 150 }, opts('Name'))).bytes;
    const doc = await PDFDocument.load(bytes);
    const w = doc.getForm().getTextField('Name1').acroField.getWidgets()[0];
    expect(w.getAppearanceCharacteristics()?.getRotation()).toBe(90);
    const n = (w.dict.lookup(PDFName.of('AP')) as import('@cantoo/pdf-lib').PDFDict).lookup(PDFName.of('N')) as PDFRawStream;
    expect(n.dict.lookup(PDFName.of('Matrix'))!.toString()).toBe('[ 0 1 -1 0 0 0 ]');
    expect(n.dict.lookup(PDFName.of('BBox'))!.toString()).toBe('[ 0 0 150 30 ]');

    bytes = await forms.setWidgetRect(bytes, 'Name1', 0, { x: 100, y: 100, w: 40, h: 200 });
    const after = await PDFDocument.load(bytes);
    const n2 = (after.getForm().getTextField('Name1').acroField.getWidgets()[0].dict.lookup(PDFName.of('AP')) as import('@cantoo/pdf-lib').PDFDict).lookup(PDFName.of('N')) as PDFRawStream;
    expect(n2.dict.lookup(PDFName.of('BBox'))!.toString()).toBe('[ 0 0 200 40 ]');
    expect((await appearances(bytes)).Name1).toMatch(/Tj/);
  });

  it('takes the signature in the sign-here box', async () => {
    const bytes = await withAll(await blank());
    const id = await readP12(await createTestCertificate({ name: 'Ada', password: 'pw' }), 'pw');
    const signed = await signPdf(bytes, { identity: id, visible: { page: 0, rect: { x: 0, y: 0, w: 10, h: 10 }, field: 'Signature1' } });
    const [v] = await verifySignatures(signed);
    expect(v).toMatchObject({ fieldName: 'Signature1', status: 'valid', page: 0 });
    const fields = await forms.getFormFields(signed);
    // No second field: the placeholder was signed, where it is.
    expect(fields.filter((f) => f.kind === 'signature')).toMatchObject([{ name: 'Signature1', signed: true, widgets: [{ rect: { x: 40, y: 300, w: 150, h: 30 } }] }]);
  });
});
