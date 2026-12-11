import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { setFormValues } from '../src/lib/pdfOps';

/** A form with a field whose /MaxLen is 0 (as some real forms have: no limit in Acrobat and pdf.js) and one limited to 4. */
async function form(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const f = doc.getForm();
  const zero = f.createTextField('zero');
  zero.addToPage(page, { x: 10, y: 150, width: 200, height: 20 });
  zero.acroField.dict.set(PDFName.of('MaxLen'), PDFNumber.of(0));
  const four = f.createTextField('four');
  four.setMaxLength(4);
  four.addToPage(page, { x: 10, y: 100, width: 200, height: 20 });
  return doc.save();
}

describe('saving text fields with a maximum length', () => {
  it('saves a value in a field whose maximum length is 0, as other readers allow', async () => {
    const saved = await PDFDocument.load(await setFormValues(await form(), { zero: 'Delhi GPO' }));
    const field = saved.getForm().getTextField('zero');
    expect(field.getText()).toBe('Delhi GPO');
    expect(field.getMaxLength()).toBeUndefined();
  });

  it('cuts a value longer than a real limit instead of refusing the save', async () => {
    const saved = await PDFDocument.load(await setFormValues(await form(), { four: '123456' }));
    expect(saved.getForm().getTextField('four').getText()).toBe('1234');
    expect(saved.getForm().getTextField('four').getMaxLength()).toBe(4);
  });
});
