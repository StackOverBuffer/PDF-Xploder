import { describe, expect, it } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFStream, PDFButton, PDFTextField, decodePDFRawStream, PDFRawStream } from '@cantoo/pdf-lib';
import * as forms from '../src/lib/forms';
import { setFormValues } from '../src/lib/pdfOps';
import { dateFormatOfScript, formatDate, normaliseDate, parseDate, pickerFits } from '../src/lib/formDates';

async function blank(pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([400, 400]);
  return doc.save();
}
const field = async (bytes: Uint8Array, name: string) => (await forms.getFormFields(bytes)).find((f) => f.name === name)!;
// 4×2 grey PNG
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAAAAACVnAgoAAAADklEQVR4nGNgYGBgYAAAAAYAAZ0YMiQAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));

function script(d: PDFDict | undefined, key: string): string {
  const a = d?.lookup(PDFName.of(key));
  if (!(a instanceof PDFDict)) return '';
  const js = a.lookup(PDFName.of('JS'));
  return js && 'decodeText' in js ? (js as { decodeText(): string }).decodeText() : '';
}

describe('date formats', () => {
  it('reads the format of Acrobat date scripts', () => {
    expect(dateFormatOfScript('AFDate_FormatEx("dd.mm.yyyy");')).toBe('dd.mm.yyyy');
    expect(dateFormatOfScript("AFDate_KeystrokeEx('mm/dd/yyyy')")).toBe('mm/dd/yyyy');
    expect(dateFormatOfScript('AFDate_Format(2);')).toBe('mm/dd/yy');
    expect(dateFormatOfScript('AFNumber_Format(2, 0, 0, 0, "", true);')).toBe('');
  });

  it('formats and reads dates in a format', () => {
    const d = { y: 2026, m: 3, d: 7 };
    expect(formatDate(d, 'dd.mm.yyyy')).toBe('07.03.2026');
    expect(formatDate(d, 'mm/dd/yyyy')).toBe('03/07/2026');
    expect(formatDate(d, 'd. mmmm yyyy')).toBe('7. March 2026');
    expect(formatDate(d, 'mmm d, yy')).toBe('Mar 7, 26');
    expect(parseDate('7.3.26', 'dd.mm.yyyy')).toEqual(d);
    expect(parseDate('03/07/2026', 'mm/dd/yyyy')).toEqual(d);
    expect(parseDate('2026-03-07', 'dd.mm.yyyy')).toEqual(d);
    expect(parseDate('7. März 2026', 'd. mmmm yyyy')).toEqual(d);
    expect(parseDate('31.02.2026', 'dd.mm.yyyy')).toBeNull();
    expect(parseDate('soon', 'dd.mm.yyyy')).toBeNull();
    expect(normaliseDate('7/3/2026', 'dd.mm.yyyy')).toBe('07.03.2026');
    expect(normaliseDate('next week', 'dd.mm.yyyy')).toBe('next week');
  });

  it('offers a picker only for formats with day, month and year and no time', () => {
    expect(pickerFits('dd.mm.yyyy')).toBe(true);
    expect(pickerFits('mm/yy')).toBe(false);
    expect(pickerFits('m/d/yy h:MM tt')).toBe(false);
  });
});

describe('date fields', () => {
  it('are text fields with AFDate Format and Keystroke actions', async () => {
    let { bytes, name } = await forms.createField(await blank(), 'date', 0, { x: 20, y: 300, w: 120, h: 20 }, undefined, { dateFormat: 'dd.mm.yyyy' });
    expect(name).toBe('Date1');
    let f = await field(bytes, 'Date1');
    expect(f.kind).toBe('text');
    expect(f.props.dateFormat).toBe('dd.mm.yyyy');
    expect(forms.kindLabel(f)).toBe('Date field');

    const doc = await PDFDocument.load(bytes);
    const aa = (doc.getForm().getField('Date1') as PDFTextField).acroField.dict.lookup(PDFName.of('AA')) as PDFDict;
    expect(script(aa, 'F')).toBe('AFDate_FormatEx("dd.mm.yyyy");');
    expect(script(aa, 'K')).toBe('AFDate_KeystrokeEx("dd.mm.yyyy");');

    // Filled in, then given another format: the value follows.
    bytes = await setFormValues(bytes, { Date1: '07.03.2026' });
    bytes = await forms.updateField(bytes, 'Date1', { dateFormat: 'yyyy-mm-dd' });
    f = await field(bytes, 'Date1');
    expect(f.props.dateFormat).toBe('yyyy-mm-dd');
    expect(f.kind === 'text' && f.value).toBe('2026-03-07');

    // And a plain text field again.
    bytes = await forms.updateField(bytes, 'Date1', { dateFormat: '' });
    f = await field(bytes, 'Date1');
    expect(f.props.dateFormat).toBeUndefined();
    expect(forms.kindLabel(f)).toBe('Text field');
  });

  it('keeps other actions of the field', async () => {
    const { bytes } = await forms.createField(await blank(), 'text', 0, { x: 20, y: 300, w: 120, h: 20 }, 'Total');
    const doc = await PDFDocument.load(bytes);
    const tf = doc.getForm().getTextField('Total');
    tf.acroField.dict.set(PDFName.of('AA'), doc.context.obj({ C: { S: 'JavaScript', JS: 'AFSimple_Calculate("SUM", ["a"]);' } }));
    let out = await forms.updateField(await doc.save(), 'Total', { dateFormat: 'dd/mm/yyyy' });
    out = await forms.updateField(out, 'Total', { dateFormat: '' });
    const aa = (await PDFDocument.load(out)).getForm().getTextField('Total').acroField.dict.lookup(PDFName.of('AA')) as PDFDict;
    expect(aa.lookup(PDFName.of('C'))).toBeInstanceOf(PDFDict);
    expect(aa.lookup(PDFName.of('F'))).toBeUndefined();
  });
});

describe('image fields', () => {
  it('are push buttons that import an icon, as Acrobat makes them', async () => {
    const { bytes, name } = await forms.createField(await blank(), 'image', 0, { x: 50, y: 50, w: 100, h: 80 });
    expect(name).toBe('Image1');
    const f = await field(bytes, name);
    expect(f.kind).toBe('image');
    expect(f.kind === 'image' && f.hasImage).toBe(false);
    expect(forms.fillBlockers(f)).toEqual([]);

    const doc = await PDFDocument.load(bytes);
    const btn = doc.getForm().getField(name);
    expect(btn).toBeInstanceOf(PDFButton);
    expect(script(btn.acroField.dict, 'A')).toContain('buttonImportIcon');
    const mk = btn.acroField.getWidgets()[0].dict.lookup(PDFName.of('MK')) as PDFDict;
    expect(mk.lookup(PDFName.of('TP'))?.toString()).toBe('1');
  });

  it('take an image as icon and appearance, keep it when moved, and let it go again', async () => {
    let { bytes } = await forms.createField(await blank(), 'image', 0, { x: 50, y: 50, w: 100, h: 80 }, 'Photo');
    bytes = await forms.setFieldImage(bytes, 'Photo', { bytes: PNG, png: true });
    expect((await field(bytes, 'Photo')).kind === 'image' && ((await field(bytes, 'Photo')) as { hasImage: boolean }).hasImage).toBe(true);

    const check = async (b: Uint8Array, w: number, h: number) => {
      const doc = await PDFDocument.load(b);
      const widget = doc.getForm().getField('Photo').acroField.getWidgets()[0];
      const icon = (widget.dict.lookup(PDFName.of('MK')) as PDFDict).get(PDFName.of('I'));
      expect(icon).toBeInstanceOf(PDFRef);
      const ap = (widget.dict.lookup(PDFName.of('AP')) as PDFDict).lookup(PDFName.of('N')) as PDFStream;
      expect(ap.dict.lookup(PDFName.of('BBox'))?.toString()).toBe(`[ 0 0 ${w} ${h} ]`);
      const ops = new TextDecoder().decode(ap instanceof PDFRawStream ? decodePDFRawStream(ap).decode() : ap.getContents());
      expect(ops).toContain('/Icon Do');
    };
    await check(bytes, 100, 80);
    // pdf-lib would draw a plain button over the image if it regenerated the appearance.
    bytes = await forms.setWidgetRect(bytes, 'Photo', 0, { x: 10, y: 10, w: 200, h: 100 });
    await check(bytes, 200, 100);
    // Filling other fields leaves the image alone.
    bytes = (await forms.createField(bytes, 'text', 0, { x: 10, y: 300, w: 100, h: 20 }, 'Name')).bytes;
    bytes = await setFormValues(bytes, { Name: 'Jo' });
    await check(bytes, 200, 100);

    bytes = await forms.setFieldImage(bytes, 'Photo', null);
    const f = await field(bytes, 'Photo');
    expect(f.kind === 'image' && f.hasImage).toBe(false);
  });

  it('refuse a new image when read-only', async () => {
    let { bytes } = await forms.createField(await blank(), 'image', 0, { x: 50, y: 50, w: 100, h: 80 }, 'Photo');
    bytes = await forms.updateField(bytes, 'Photo', { readOnly: true });
    await expect(forms.setFieldImage(bytes, 'Photo', { bytes: PNG, png: true })).rejects.toThrow('read-only');
  });
});

describe('tab order', () => {
  // Four fields placed out of reading order: B (top right), A (top left), D (bottom right), C (bottom left).
  async function grid() {
    let bytes = await blank();
    const at = { A: [20, 300], B: [200, 302], C: [20, 100], D: [200, 98] } as const;
    for (const n of ['B', 'A', 'D', 'C'] as const) bytes = (await forms.createField(bytes, 'text', 0, { x: at[n][0], y: at[n][1], w: 120, h: 20 }, n)).bytes;
    return bytes;
  }
  const seq = async (b: Uint8Array) => forms.tabSequence(await forms.getFormFields(b), 0).map((s) => s.name);

  it('follows the annotation order by default, rows and columns when set', async () => {
    let bytes = await grid();
    expect(await seq(bytes)).toEqual(['B', 'A', 'D', 'C']);
    bytes = await forms.setTabOrder(bytes, 0, 'row');
    expect((await forms.getFormFields(bytes))[0].widgets[0].tabs).toBe('row');
    expect(await seq(bytes)).toEqual(['A', 'B', 'C', 'D']);
    bytes = await forms.setTabOrder(bytes, 0, 'column');
    expect(await seq(bytes)).toEqual(['A', 'C', 'B', 'D']);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPage(0).node.get(PDFName.of('Tabs'))?.toString()).toBe('/C');
  });

  it('writes a manual order into the page’s annotation list, keeping other annotations in place', async () => {
    let bytes = await grid();
    // A link annotation between the fields stays where it is.
    const doc = await PDFDocument.load(bytes);
    const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10] }));
    doc.getPage(0).node.Annots()!.insert(1, link);
    bytes = await doc.save();

    const fields = await forms.getFormFields(bytes);
    const id = (n: string) => fields.find((f) => f.name === n)!.widgets[0].id;
    bytes = await forms.setTabOrder(bytes, 0, 'row');
    bytes = await forms.setTabOrder(bytes, 0, 'manual', ['D', 'C', 'B', 'A'].map(id));
    expect(await seq(bytes)).toEqual(['D', 'C', 'B', 'A']);
    const out = await PDFDocument.load(bytes);
    expect(out.getPage(0).node.get(PDFName.of('Tabs'))).toBeUndefined();
    const annots = out.getPage(0).node.Annots()!.asArray();
    expect((out.context.lookup(annots[1]) as PDFDict).get(PDFName.of('Subtype'))?.toString()).toBe('/Link');
  });
});
