import { describe, expect, it } from 'vitest';
import { PDFDocument } from '@cantoo/pdf-lib';
import { detectFormat, exportData, importData, type DataFormat } from '../src/lib/fdf';
import { exportWithAnnotations, setFormValues } from '../src/lib/pdfOps';
import { parseXml, childElements, textContent } from '../src/lib/xml';
import type { Annotation } from '../src/lib/types';

const base = { opacity: 1, author: 'Jo', createdAt: Date.UTC(2026, 0, 2, 3, 4, 5) };
const MODEL: Annotation[] = [
  { ...base, id: 'hl', type: 'highlight', color: '#ffeb3b', opacity: 0.4, rects: [{ x: 50, y: 700, w: 120, h: 14 }], comment: 'Check this' },
  { ...base, id: 'nt', type: 'note', color: '#fbc02d', at: { x: 300, y: 650 }, text: 'Ä note – with “quotes” & <tags>', status: 'Accepted',
    replies: [{ id: 'r1', author: 'Kim', text: 'Agreed', createdAt: Date.UTC(2026, 0, 3) }] },
  { ...base, id: 'sq', type: 'rect', color: '#e53935', rect: { x: 100, y: 400, w: 80, h: 40 }, width: 2, fill: '#90caf9' },
  { ...base, id: 'ln', type: 'arrow', color: '#1e88e5', p1: { x: 60, y: 300 }, p2: { x: 200, y: 340 }, width: 1.5 },
  { ...base, id: 'ink', type: 'ink', color: '#43a047', paths: [[{ x: 10, y: 10 }, { x: 20, y: 25 }, { x: 30, y: 12 }]], width: 3 },
  { ...base, id: 'pg', type: 'polygon', color: '#8e24aa', vertices: [{ x: 300, y: 100 }, { x: 350, y: 150 }, { x: 400, y: 100 }], width: 1, fill: null },
  { ...base, id: 'cl', type: 'cloud', color: '#8e24aa', vertices: [{ x: 300, y: 200 }, { x: 350, y: 250 }, { x: 400, y: 200 }], width: 1, fill: null },
  { ...base, id: 'ft', type: 'text', color: '#000000', rect: { x: 50, y: 500, w: 200, h: 40 }, text: 'Free text', fontSize: 14, border: true, rot: 0 },
  { ...base, id: 'st', type: 'stamp', color: '#c62828', rect: { x: 350, y: 500, w: 120, h: 40 }, label: 'APPROVED', rot: 0 },
];

async function sampleDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  doc.addPage([595, 842]);
  const form = doc.getForm();
  const page = doc.getPage(0);
  form.createTextField('person.name').addToPage(page, { x: 50, y: 100, width: 200, height: 20 });
  form.createCheckBox('agree').addToPage(page, { x: 50, y: 60, width: 15, height: 15 });
  const rg = form.createRadioGroup('size');
  rg.addOptionToPage('S', page, { x: 300, y: 60, width: 15, height: 15 });
  rg.addOptionToPage('L', page, { x: 330, y: 60, width: 15, height: 15 });
  const dd = form.createDropdown('country');
  dd.addOptions(['DE', 'AT', 'CH']);
  dd.addToPage(page, { x: 300, y: 100, width: 100, height: 20 });
  return doc.save();
}

const strip = (a: Annotation) => {
  const { id, foreign, ...rest } = a as Annotation & { foreign?: unknown };
  void id;
  void foreign;
  return rest;
};

describe.each<DataFormat>(['xfdf', 'fdf'])('%s round trip', (format) => {
  it('carries comments, replies, review states and field values', async () => {
    const pdf = await sampleDoc();
    const filled = await setFormValues(pdf, { 'person.name': 'Jö Müller', agree: true, size: 'L', country: 'AT' });
    const withAnnots = await exportWithAnnotations(filled, [MODEL, []], { privateData: false });
    const out = await exportData(withAnnots, { format, fileName: 'contract.pdf' });
    expect(out.comments).toBe(MODEL.length);
    expect(out.fields).toBe(4);
    expect(detectFormat(out.data)).toBe(format);

    let n = 0;
    const back = await importData(pdf, out.data, () => `new-${++n}`);
    expect(back.count).toBe(MODEL.length);
    expect(back.skipped).toBe(0);
    expect(back.unknownFields).toEqual([]);
    expect(back.fields).toEqual({ 'person.name': 'Jö Müller', agree: true, size: 'L', country: 'AT' });
    const got = back.annotations[0];
    expect(back.annotations[1]).toEqual([]);
    // The names survive, so a second import can replace instead of duplicating.
    expect(got.map((a) => a.id).sort()).toEqual(MODEL.map((a) => a.id).sort());
    const byId = Object.fromEntries(got.map((a) => [a.id, a]));
    expect(byId.hl).toMatchObject({ type: 'highlight', comment: 'Check this', author: 'Jo', color: '#ffeb3b' });
    expect((byId.hl as { rects: unknown[] }).rects).toHaveLength(1);
    expect(byId.nt).toMatchObject({ type: 'note', text: MODEL[1].type === 'note' ? MODEL[1].text : '', status: 'Accepted' });
    expect(byId.nt.replies?.map((r) => [r.author, r.text])).toEqual([['Kim', 'Agreed']]);
    expect(byId.sq).toMatchObject({ type: 'rect', width: 2, fill: '#90caf9' });
    expect(byId.ln).toMatchObject({ type: 'arrow', p1: { x: 60, y: 300 }, p2: { x: 200, y: 340 } });
    expect(byId.ink).toMatchObject({ type: 'ink', width: 3 });
    expect((byId.ink as { paths: unknown[][] }).paths[0]).toHaveLength(3);
    expect(byId.pg).toMatchObject({ type: 'polygon' });
    expect(byId.cl).toMatchObject({ type: 'cloud' });
    expect(byId.ft).toMatchObject({ type: 'text', text: 'Free text', fontSize: 14, border: true });
    expect(byId.st).toMatchObject({ type: 'stamp', label: 'APPROVED' });
    expect(byId.hl.createdAt).toBe(base.createdAt);
    if (format === 'fdf') {
      // FDF keeps the stamp's own drawing.
      expect((byId.st as { appearance?: string }).appearance).toBeTruthy();
    }
    // Nothing points back into a scratch document.
    for (const a of got) expect(strip(a)).not.toHaveProperty('foreign');
  });

  it('exports only what is asked for', async () => {
    const pdf = await sampleDoc();
    const withAnnots = await exportWithAnnotations(pdf, [MODEL.slice(0, 1), []], { privateData: false });
    const onlyFields = await exportData(withAnnots, { format, fileName: 'a.pdf', comments: false });
    expect(onlyFields.comments).toBe(0);
    const back = await importData(pdf, onlyFields.data, () => 'x');
    expect(back.count).toBe(0);
    expect(Object.keys(back.fields).sort()).toEqual(['agree', 'country', 'person.name', 'size']);
    const onlyComments = await exportData(withAnnots, { format, fileName: 'a.pdf', fields: false });
    expect(onlyComments.fields).toBe(0);
    expect((await importData(pdf, onlyComments.data, () => 'x')).fields).toEqual({});
  });
});

describe('XFDF', () => {
  it('writes the structure Acrobat reads', async () => {
    const pdf = await sampleDoc();
    const withAnnots = await exportWithAnnotations(await setFormValues(pdf, { 'person.name': 'A & B' }), [MODEL.slice(0, 2), []], { privateData: false });
    const xml = new TextDecoder().decode((await exportData(withAnnots, { format: 'xfdf', fileName: 'x "1".pdf' })).data);
    const root = parseXml(xml);
    expect(root.name).toBe('xfdf');
    const annots = childElements(childElements(root, 'annots')[0]);
    const hl = annots.find((a) => a.name === 'highlight')!;
    expect(hl.attrs).toMatchObject({ page: '0', name: 'hl', title: 'Jo', color: '#FFEB3B' });
    expect(hl.attrs.coords.split(',')).toHaveLength(8);
    const reply = annots.find((a) => a.attrs.inreplyto === 'nt' && !a.attrs.state)!;
    expect(textContent(childElements(reply, 'contents')[0])).toBe('Agreed');
    expect(annots.some((a) => a.attrs.inreplyto === 'nt' && a.attrs.state === 'Accepted' && a.attrs.statemodel === 'Review')).toBe(true);
    const person = childElements(childElements(root, 'fields')[0]).find((f) => f.attrs.name === 'person')!;
    const name = childElements(person, 'field')[0];
    expect(name.attrs.name).toBe('name');
    expect(textContent(childElements(name, 'value')[0])).toBe('A & B');
    expect(childElements(root, 'f')[0].attrs.href).toBe('x "1".pdf');
  });

  it('reads an Acrobat-style file', async () => {
    const pdf = await sampleDoc();
    const xfdf = `<?xml version="1.0" encoding="UTF-8" ?>
<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">
  <annots>
    <square color="#FF0000" creationdate="D:20260101120000+01'00'" date="D:20260101120000+01'00'" flags="print" interior-color="#00FF00" name="sq-1" page="0" rect="100,100,200,150" subject="Rectangle" title="Ann" width="2">
      <contents-richtext><body xmlns="http://www.w3.org/1999/xhtml"><p>Line one</p><p>Line two</p></body></contents-richtext>
      <popup flags="print,nozoom,norotate" open="yes" page="0" rect="210,50,390,170"/>
    </square>
    <text color="#FFFF00" flags="print,nozoom,norotate" icon="Comment" name="r-1" page="0" rect="100,130,120,150" title="Ben" inreplyto="sq-1" date="D:20260102120000Z"><contents>Done &amp; dusted</contents></text>
    <text flags="nozoom,norotate,noview" name="s-1" page="0" rect="100,130,120,150" title="Ben" inreplyto="sq-1" state="Completed" statemodel="Review" date="D:20260102130000Z"/>
    <polyline color="#0000FF" page="0" rect="0,0,100,100" width="1" head="None" tail="OpenArrow"><vertices>10,10;50,80;90,20</vertices></polyline>
    <line color="#000000" page="0" rect="0,0,100,100" start="10,20" end="90,80" head="None" tail="ClosedArrow"/>
    <caret page="0" rect="10,10,20,20" name="c-1"/>
    <highlight page="7" rect="10,10,20,20" coords="10,20,20,20,10,10,20,10"/>
  </annots>
  <fields>
    <field name="person"><field name="name"><value>Ann</value></field></field>
    <field name="agree"><value>Yes</value></field>
    <field name="size"><value>Z</value></field>
    <field name="missing"><value>x</value></field>
  </fields>
  <f href="sample.pdf"/>
</xfdf>`;
    let n = 0;
    const res = await importData(pdf, new TextEncoder().encode(xfdf), () => `id-${++n}`);
    expect(res.count).toBe(3);
    // The caret (not handled) and the highlight on a page the document lacks.
    expect(res.skipped).toBe(2);
    expect(res.fields).toEqual({ 'person.name': 'Ann', agree: true });
    expect(res.unknownFields.sort()).toEqual(['missing', 'size']);
    const [sq, pl, ln] = res.annotations[0];
    expect(sq).toMatchObject({ id: 'sq-1', type: 'rect', author: 'Ann', comment: 'Line one\nLine two', fill: '#00ff00', width: 2, subject: 'Rectangle', status: 'Completed' });
    expect(sq.popup).toEqual({ open: true, rect: { x: 210, y: 50, w: 180, h: 120 } });
    expect(sq.replies).toEqual([{ id: 'r-1', author: 'Ben', text: 'Done & dusted', createdAt: Date.UTC(2026, 0, 2, 12) }]);
    expect(sq.createdAt).toBe(Date.UTC(2026, 0, 1, 11));
    expect(pl).toMatchObject({ type: 'polyline', vertices: [{ x: 10, y: 10 }, { x: 50, y: 80 }, { x: 90, y: 20 }] });
    expect(ln).toMatchObject({ type: 'arrow', p1: { x: 10, y: 20 }, p2: { x: 90, y: 80 } });
  });

  it('rejects files that are not XFDF', async () => {
    const pdf = await sampleDoc();
    await expect(importData(pdf, new TextEncoder().encode('hello'), () => 'x')).rejects.toThrow(/FDF or XFDF/);
    await expect(importData(pdf, new TextEncoder().encode('<?xml version="1.0"?><html/>'), () => 'x')).rejects.toThrow(/XFDF/);
    await expect(importData(pdf, new TextEncoder().encode('<?xml version="1.0"?><xfdf><annots>'), () => 'x')).rejects.toThrow('This XFDF file is damaged and cannot be read.');
  });
});

describe('field values', () => {
  it('cuts a text value to the field\'s maximum length', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const f = doc.getForm().createTextField('zip');
    f.setMaxLength(5);
    f.addToPage(page, { x: 10, y: 10, width: 80, height: 20 });
    const pdf = await doc.save();
    const xfdf = '<xfdf xmlns="http://ns.adobe.com/xfdf/"><fields><field name="zip"><value>1234567</value></field></fields></xfdf>';
    const res = await importData(pdf, new TextEncoder().encode(xfdf), () => 'x');
    expect(res.fields).toEqual({ zip: '12345' });
    // The store applies it at every save: that must not throw.
    await expect(setFormValues(pdf, res.fields)).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe('FDF', () => {
  it('reads a hand-written file without a cross-reference table', async () => {
    const pdf = await sampleDoc();
    const fdf = `%FDF-1.2
1 0 obj
<< /FDF << /F (sample.pdf) /Annots [2 0 R 3 0 R] /Fields [ << /T (person) /Kids [ << /T (name) /V (Zoe) >> ] >> << /T (agree) /V /Off >> << /T (country) /V (CH) >> ] >> >>
endobj
2 0 obj
<< /Type /Annot /Subtype /Text /Page 0 /Rect [10 10 30 30] /NM (note-1) /T (Zoe) /Contents (Hello) /C [1 1 0] /M (D:20260105000000Z) >>
endobj
3 0 obj
<< /Type /Annot /Subtype /Text /Page 0 /Rect [10 10 30 30] /IRT 2 0 R /T (Ann) /Contents (Hi back) /M (D:20260106000000Z) >>
endobj
trailer
<< /Root 1 0 R >>
%%EOF
`;
    const res = await importData(pdf, new TextEncoder().encode(fdf), () => 'gen');
    expect(res.count).toBe(1);
    expect(res.annotations[0][0]).toMatchObject({ id: 'note-1', type: 'note', text: 'Hello', author: 'Zoe' });
    expect(res.annotations[0][0].replies?.map((r) => r.text)).toEqual(['Hi back']);
    expect(res.fields).toEqual({ 'person.name': 'Zoe', agree: false, country: 'CH' });
  });

  it('starts with the FDF header and names its document', async () => {
    const pdf = await sampleDoc();
    const out = await exportData(await exportWithAnnotations(pdf, [MODEL.slice(0, 1), []], { privateData: false }), { format: 'fdf', fileName: 'doc.pdf' });
    const text = new TextDecoder('latin1').decode(out.data);
    expect(text.startsWith('%FDF-1.2\n')).toBe(true);
    expect(text).toMatch(/\/F <FEFF0064006F0063002E007000640066>/i);
    expect(text).toContain('/Page 0');
    expect(text).not.toMatch(/\/Type \/Page\b/);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
  });
});

describe('xml reader', () => {
  it('reads entities, CDATA, comments and prefixes', () => {
    const el = parseXml('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><!-- c --><p:x xmlns:p="u" a="1 &amp; &#x41;&#66;"><y><![CDATA[<raw>]]></y><z/></p:x>');
    expect(el.name).toBe('x');
    expect(el.attrs).toEqual({ a: '1 & AB' });
    expect(textContent(el)).toBe('<raw>');
    expect(childElements(el).map((c) => c.name)).toEqual(['y', 'z']);
  });
  it('rejects mismatched tags', () => {
    expect(() => parseXml('<a><b></a>')).toThrow(/Invalid XML/);
  });
});
