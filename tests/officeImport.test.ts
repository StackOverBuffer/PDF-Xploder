import { expect, it } from 'vitest';
import { zip } from '../src/lib/zip';
import { readZip } from '../src/lib/office/zipRead';

const enc = new TextEncoder();
const u8 = (s: string) => enc.encode(s);
const decoder = new TextDecoder();

it('reads stored entries written by our own zip writer', async () => {
  const m = await readZip(zip([{ name: 'a.txt', data: u8('hello') }, { name: 'dir/b.txt', data: u8('welt') }]));
  expect(decoder.decode(m.get('a.txt'))).toBe('hello');
  expect(decoder.decode(m.get('dir/b.txt'))).toBe('welt');
});

it('rejects an archive whose entry is flagged encrypted', async () => {
  const z = zip([{ name: 'a.txt', data: u8('x') }]);
  const view = new DataView(z.buffer);
  for (let i = 0; i < z.length - 4; i++) if (view.getUint32(i, true) === 0x04034b50) view.setUint16(i + 6, view.getUint16(i + 6, true) | 1, true);
  await expect(readZip(z)).rejects.toThrow('encrypted');
});

it('rejects an entry that declares an implausible uncompressed size', async () => {
  const z = zip([{ name: 'a.txt', data: u8('x') }]);
  const view = new DataView(z.buffer);
  for (let i = 0; i < z.length - 4; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 0xffffffff, true);
  await expect(readZip(z)).rejects.toThrow('implausible');
});

/** A minimal ZIP with one entry of the given compression method, for the inflate test. */
function zipWith(method: number, name: string, data: Uint8Array): Uint8Array {
  const nameBytes = u8(name);
  const out = (n: number) => new Uint8Array(n);
  const put = (into: Uint8Array, at: number, bytes: Uint8Array) => into.set(bytes, at);
  const u16 = (v: number) => new Uint8Array([v & 255, (v >> 8) & 255]);
  const u32 = (v: number) => new Uint8Array([v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255]);
  const localLength = 30 + nameBytes.length + data.length;
  const local = out(localLength);
  put(local, 0, u32(0x04034b50)); put(local, 4, u16(20)); put(local, 6, u16(0)); put(local, 8, u16(method));
  put(local, 10, u16(0)); put(local, 12, u16(0)); put(local, 14, u32(0)); put(local, 18, u32(data.length));
  put(local, 22, u32(data.length)); put(local, 26, u16(nameBytes.length)); put(local, 28, u16(0));
  put(local, 30, nameBytes); put(local, 30 + nameBytes.length, data);
  const centralLength = 46 + nameBytes.length;
  const central = out(centralLength);
  put(central, 0, u32(0x02014b50)); put(central, 4, u16(20)); put(central, 6, u16(20)); put(central, 8, u16(0));
  put(central, 10, u16(method)); put(central, 12, u16(0)); put(central, 14, u16(0)); put(central, 16, u32(0));
  put(central, 20, u32(data.length)); put(central, 24, u32(data.length)); put(central, 28, u16(nameBytes.length));
  put(central, 30, u16(0)); put(central, 32, u16(0)); put(central, 34, u16(0)); put(central, 36, u16(0));
  put(central, 38, u32(0)); put(central, 42, u32(0)); put(central, 46, nameBytes);
  const eocd = out(22);
  put(eocd, 0, u32(0x06054b50)); put(eocd, 8, u16(1)); put(eocd, 10, u16(1)); put(eocd, 12, u32(centralLength));
  put(eocd, 16, u32(localLength)); put(eocd, 20, u16(0));
  const all = out(localLength + centralLength + 22);
  put(all, 0, local); put(all, localLength, central); put(all, localLength + centralLength, eocd);
  return all;
}

const hasCompression = typeof CompressionStream !== 'undefined';

it.skipIf(!hasCompression)('inflates a deflate entry', async () => {
  const stream = new Blob([u8('compressed payload')]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const deflated = new Uint8Array(await new Response(stream).arrayBuffer());
  const m = await readZip(zipWith(8, 'c.bin', deflated));
  expect(decoder.decode(m.get('c.bin'))).toBe('compressed payload');
});

import { blocksToMarkdown, type Block } from '../src/lib/office/blocks';

it('renders headings, lists, paragraphs and tables to Markdown', () => {
  const blocks: Block[] = [
    { kind: 'heading', level: 2, text: 'Terms' },
    { kind: 'para', text: 'Payment net 30.' },
    { kind: 'list', marker: 'bullet', text: 'first' },
    { kind: 'list', marker: 'bullet', text: 'second' },
    { kind: 'table', rows: [['a|b', '2'], ['c', '3']] },
  ];
  const md = blocksToMarkdown(blocks);
  expect(md).toContain('## Terms');
  expect(md).toContain('Payment net 30.');
  expect(md).toContain('- first');
  expect(md).toContain('- second');
  expect(md).toContain('a\\|b | 2');
  expect(md).toContain('| --- |');
});

it('renders an empty block list as an empty document', () => {
  expect(blocksToMarkdown([])).toBe('');
});

import { docxBlocks } from '../src/lib/office/docxRead';

const P = (style: string | null, text: string) =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

it('maps styles, lists and tables to blocks, decoding entities', () => {
  const xml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`
    + P('Heading1', 'Invoice') + P(null, 'Net &lt; 30 &amp; more') + P(null, '')
    + `<w:p><w:pPr><w:numPr><w:numFmt w:val="decimal"/></w:numPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p>`
    + `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    + `</w:body></w:document>`;
  const b = docxBlocks(xml);
  expect(b[0]).toEqual({ kind: 'heading', level: 1, text: 'Invoice' });
  expect(b[1]).toEqual({ kind: 'para', text: 'Net < 30 & more' });
  expect(b[2]).toEqual({ kind: 'list', marker: 'number', text: 'one' });
  expect(b[3]).toEqual({ kind: 'table', rows: [['a', '1']] });
});

it('reads a bullet list and joins the runs of a paragraph', () => {
  const xml = `<w:document xmlns:w="u"><w:body>`
    + `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>star</w:t></w:r><w:r><w:t>ted</w:t></w:r></w:p>`
    + `</w:body></w:document>`;
  expect(docxBlocks(xml)).toEqual([{ kind: 'list', marker: 'bullet', text: 'started' }]);
});

it('returns no blocks for an empty body', () => {
  expect(docxBlocks('<w:document xmlns:w="u"><w:body/></w:document>')).toEqual([]);
});

import { sheetsToMarkdown, xlsxSheets } from '../src/lib/office/xlsxRead';

const XMLDECL = '<?xml version="1.0"?>';
const CT = `${XMLDECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
const Workbook = `${XMLDECL}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Prices" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>`;
const Rels = `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`;
const Sheet1 = `${XMLDECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
  + '<row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Price</t></is></c></row>'
  + '<row r="2"><c r="A2" t="inlineStr"><is><t>Hammer &amp; Co</t></is></c><c r="B2"><v>2.5</v></c></row>'
  + '<row r="3"><c r="A3" t="s"><v>0</v></c></row>'
  + '</sheetData></worksheet>';
const Sheet2 = `${XMLDECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`;
const Shared = `${XMLDECL}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>Shared item</t></si></sst>`;

const XLSX = zip([
  { name: '[Content_Types].xml', data: u8(CT) },
  { name: 'xl/workbook.xml', data: u8(Workbook) },
  { name: 'xl/_rels/workbook.xml.rels', data: u8(Rels) },
  { name: 'xl/worksheets/sheet1.xml', data: u8(Sheet1) },
  { name: 'xl/worksheets/sheet2.xml', data: u8(Sheet2) },
  { name: 'xl/sharedStrings.xml', data: u8(Shared) },
]);

it('reads sheet names, inline strings, numbers and shared strings', async () => {
  const sheets = await xlsxSheets(XLSX);
  expect(sheets.map((s) => s.name)).toEqual(['Prices', 'Empty']);
  expect(sheets[0].rows).toEqual([['Item', 'Price'], ['Hammer & Co', '2.5'], ['Shared item']]);
  expect(sheets[1].rows).toEqual([]);
});

it('renders non-empty sheets as Markdown and skips empty ones', async () => {
  const md = sheetsToMarkdown(await xlsxSheets(XLSX));
  expect(md).toContain('# Prices');
  expect(md).toContain('| --- |');
  expect(md).toContain('Hammer & Co');
  expect(md).not.toContain('# Empty');
});

import { textKind } from '../src/lib/textImport';

it('names word and sheet files', () => {
  expect(textKind({ name: 'offer.docx', type: '' })).toBe('word');
  expect(textKind({ name: 'offer.xlsx', type: '' })).toBe('sheet');
  expect(textKind({ name: 'notes.md', type: '' })).toBe('markdown');
  expect(textKind({ name: 'notes.txt', type: 'text/plain' })).toBe('text');
  expect(textKind({ name: 'scan.pdf', type: 'application/pdf' })).toBeNull();
});

it('collapses letter-spaced text from converted documents', () => {
  const xml = `<w:document xmlns:w="u"><w:body>`
    + P(null, 'WU1 5 4 5 -GDG')
    + P(null, 'Revision Date : 1 8 / 0 9 / 2 3 done')
    + P(null, 'Emergency telephone : 0 2 0 8 8 8 4 0 0 9 9 (8.00– 17.00 Monday to Friday)')
    + P(null, 'Normal text with real words stays untouched.')
    + `</w:body></w:document>`;
  const texts = docxBlocks(xml).map((b) => (b as { text: string }).text);
  expect(texts[0]).toBe('WU1545-GDG');
  expect(texts[1]).toBe('Revision Date : 18/09/23 done');
  expect(texts[2]).toContain('02088840099 (8.00– 17.00');
  expect(texts[3]).toBe('Normal text with real words stays untouched.');
});
