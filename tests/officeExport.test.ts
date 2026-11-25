import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import { docxBlocks, numberingMarkers } from '../src/lib/office/docxRead';
import { docxFromBlocks } from '../src/lib/office/docxWrite';
import { readZip } from '../src/lib/office/zipRead';
import type { Block } from '../src/lib/office/blocks';

const decoder = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const blocks: Block[] = [
  { kind: 'heading', level: 1, text: 'Report', size: 20, after: 6 },
  { kind: 'para', text: 'Tom & Jerry <fine>', size: 11.5, family: 'Calibri', align: 'right', after: 0 },
  { kind: 'list', marker: 'bullet', text: 'point', pageBreak: true },
  { kind: 'list', marker: 'number', text: 'step' },
  { kind: 'table', rows: [['a', '1'], ['b', '2']] },
];

it('round-trips blocks through our own writer and reader', async () => {
  const m = await readZip(docxFromBlocks(blocks));
  const numbering = numberingMarkers(new TextDecoder().decode(m.get('word/numbering.xml')!));
  const read = docxBlocks(new TextDecoder().decode(m.get('word/document.xml')!), numbering);
  expect(read).toEqual(blocks);
});

it('writes a complete minimal package', async () => {
  const m = await readZip(docxFromBlocks([{ kind: 'para', text: 'x' }], { pageSize: [595.28, 841.89] }));
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect(xml).toContain('<w:pgSz w:w="11906" w:h="16838"/>');
  expect(m.has('[Content_Types].xml')).toBe(true);
  expect(m.has('word/styles.xml')).toBe(true);
  expect(m.has('word/numbering.xml')).toBe(true);
  expect(decoder(m.get('_rels/.rels')!)).toContain('word/document.xml');
});

import { blocksFromLines } from '../src/lib/office/lines';

const line = (text: string, size = 11, page = 0, y = 700, x = 20, w = 0) => ({ text, size, page, y, x, w });

it('assigns heading levels by body size ratio and marks lists', () => {
  const blocks = blocksFromLines([
    line('Quarterly report', 20),
    line('Normal text follows here.'),
    line('- first bullet'),
    line('1. first step'),
    line('Another normal line.', 11, 0, 640),
  ]);
  expect(blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Quarterly report', size: 20, after: 0 });
  expect(blocks[1]).toEqual({ kind: 'para', text: 'Normal text follows here.', size: 11, after: 0 });
  expect(blocks[2]).toEqual({ kind: 'list', marker: 'bullet', text: 'first bullet', size: 11, after: 0 });
  expect(blocks[3]).toEqual({ kind: 'list', marker: 'number', text: 'first step', size: 11, after: 49 });
  expect(blocks[4]).toEqual({ kind: 'para', text: 'Another normal line.', size: 11 });
});

it('splices tables in before the lines that follow them', () => {
  const blocks = blocksFromLines(
    [line('before', 11, 0, 700), line('after', 11, 0, 100), line('next page', 11, 1, 700)],
    [{ page: 0, y: 650, rows: [['a', '1']] }],
  );
  expect(blocks.map((b) => (b.kind === 'table' ? 'TABLE' : (b as { text: string }).text))).toEqual(['before', 'TABLE', 'after', 'next page']);
});

it('returns nothing for empty input', () => {
  expect(blocksFromLines([])).toEqual([]);
});

import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { textLines } from '../src/lib/textLines';

it('carries each line width and font family from the text layer', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 200]);
  const text = 'Hello world';
  page.drawText(text, { x: 20, y: 180, size: 12, font });
  const bytes = await doc.save();
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
  const lines = await textLines(pdf, [0]);
  expect(lines).toHaveLength(1);
  expect(lines[0].w).toBeCloseTo(font.widthOfTextAtSize(text, 12), 0);
  // pdf.js maps standard fonts to generic CSS families; embedded fonts keep their real names.
  expect(lines[0].family).toBe('sans-serif');
});

it('carries noProof from the layout options', () => {
  const blocks = layoutBlocks([line('white overlay text')], [], { noProof: true });
  expect(blocks[0]).toMatchObject({ noProof: true });
});

it('aligns lines by position and spaces paragraphs by their gaps', () => {
  const blocks = blocksFromLines(
    [
      line('Centered headline', 18, 0, 700, 150, 300),
      line('Right at the edge', 11, 0, 660, 380, 200),
      line('Body line one.', 11, 0, 620, 20, 400),
      line('Body line two.', 11, 0, 500, 20, 400),
      line('Page two starts', 11, 1, 700, 20, 400),
    ],
    [],
    { pageWidth: 600 },
  );
  expect(blocks[0]).toMatchObject({ align: 'center', size: 18, after: 22 });
  expect(blocks[1]).toMatchObject({ align: 'right', after: 29 });
  expect(blocks[2]).toMatchObject({ after: 109 });
  expect(blocks[3]).toMatchObject({ after: 0 });
  expect(blocks[4]).toMatchObject({ pageBreak: true });
});

it('leaves alignment and spacing out without a page width', () => {
  const blocks = blocksFromLines([line('Only line', 11, 0, 700, 20, 500)]);
  expect(blocks[0]).toEqual({ kind: 'para', text: 'Only line', size: 11 });
});

it('keeps real font families and skips generic ones', async () => {
  const m = await readZip(docxFromBlocks([
    { kind: 'para', text: 'x', family: 'Calibri', size: 11 },
    { kind: 'para', text: 'y', family: 'sans-serif' },
  ]));
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect(xml).toContain('w:ascii="Calibri"');
  expect(xml).not.toContain('w:ascii="sans-serif"');
});

import { layoutBlocks } from '../src/lib/office/layout';

it('groups nearby lines into positioned blocks', () => {
  const blocks = layoutBlocks(
    [
      line('A headline', 20, 0, 700, 40, 300),
      line('Body text one.', 11, 0, 640, 40, 480),
      line('Body text two continues here.', 11, 0, 626, 40, 480),
      line('Far below, new block.', 11, 0, 400, 40, 200),
    ],
    [],
    { pageWidth: 595, pageHeight: 842 },
  );
  expect(blocks).toHaveLength(3);
  // The paragraph is one block: both lines joined, framed at its top-left, wrapped to its width.
  expect(blocks[1]).toMatchObject({
    kind: 'para',
    text: 'Body text one. Body text two continues here.',
    size: 11,
    frame: { x: 40, y: 842 - 640, w: Math.round((480 * 1.15 + 4) * 100) / 100 },
  });
  expect(blocks[0]).toMatchObject({ kind: 'heading', frame: { x: 40, y: 142, w: Math.round((300 * 1.15 + 4) * 100) / 100 } });
  expect(blocks[2]).toMatchObject({ frame: { y: 442 } });
});

it('classifies list blocks and splices framed tables', () => {
  const blocks = layoutBlocks(
    [
      line('- first item', 11, 0, 700, 60, 200),
      line('1. step one', 11, 0, 686, 60, 200),
    ],
    [{ page: 0, y: 760, x: 40, w: 500, rows: [['a', '1']] }],
    { pageWidth: 595, pageHeight: 842 },
  );
  // The table sits above both lines (y 760), so it comes first, framed.
  expect(blocks[0]).toMatchObject({ kind: 'table', frame: { x: 40, y: 82, w: 500 } });
  expect(blocks[1]).toMatchObject({ kind: 'list', marker: 'bullet', text: 'first item', frame: { y: 142 } });
  expect(blocks[2]).toMatchObject({ kind: 'list', marker: 'number', text: 'step one' });
});

it('marks the first block of each page for a break', () => {
  const blocks = layoutBlocks(
    [line('one', 11, 0, 700, 20, 100), line('two', 11, 1, 700, 20, 100)],
    [],
    { pageWidth: 595, pageHeight: 842 },
  );
  expect(blocks[0].pageBreak).toBeUndefined();
  expect(blocks[1].pageBreak).toBe(true);
});

it('writes positioned frames and floating tables that read back', async () => {
  const framed: Block[] = [
    { kind: 'para', text: 'Positioned.', size: 11, frame: { x: 40, y: 60, w: 300 } },
    { kind: 'table', rows: [['a', '1']], frame: { x: 40, y: 200, w: 400 } },
    { kind: 'heading', level: 1, text: 'Next page', size: 20, frame: { x: 40, y: 60, w: 300 }, pageBreak: true },
  ];
  const m = await readZip(docxFromBlocks(framed));
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect(xml).toContain('<w:framePr');
  expect(xml).toContain('w:tblpX="800"');
  expect(xml).toContain('<w:br w:type="page"/>');
  const read = docxBlocks(xml, numberingMarkers(new TextDecoder().decode(m.get('word/numbering.xml')!)));
  expect(read).toEqual(framed);
});

it('gives every page its own section for mixed page sizes', async () => {
  const m = await readZip(docxFromBlocks(
    [
      { kind: 'para', text: 'portrait', size: 11, frame: { x: 40, y: 60, w: 300 }, page: 0 },
      { kind: 'para', text: 'landscape', size: 11, frame: { x: 40, y: 60, w: 300 }, page: 1 },
    ],
    { pageSizes: [[595.28, 841.89], [841.89, 595.28]] },
  ));
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect((xml.match(/<w:sectPr>/g) ?? []).length).toBe(2);
  expect(xml).toContain('<w:pgSz w:w="11906" w:h="16838"/>');
  expect(xml).toContain('<w:pgSz w:w="16838" w:h="11906"/>');
});

it('does not merge lines of clearly different sizes', () => {
  const blocks = layoutBlocks(
    [
      line('PDF-XPLODER-BEISPIELDATEI', 9, 0, 720, 56, 120),
      line('Ein Reparaturauftrag zum Ausprobieren', 28, 0, 700, 56, 322),
      line('Body text at its own size.', 11, 0, 640, 56, 480),
    ],
    [],
    { pageWidth: 595, pageHeight: 842 },
  );
  expect(blocks).toHaveLength(3);
  expect(blocks[0]).toMatchObject({ kind: 'para', text: 'PDF-XPLODER-BEISPIELDATEI', size: 9 });
  expect(blocks[1]).toMatchObject({ kind: 'heading', text: 'Ein Reparaturauftrag zum Ausprobieren', size: 28 });
  expect(blocks[2]).toMatchObject({ size: 11 });
});

it('passes noProof through to the runs', async () => {
  const m = await readZip(docxFromBlocks([{ kind: 'para', text: 'white overlay', size: 11, color: '#ffffff', noProof: true }]));
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect(xml).toContain('<w:noProof/>');
  expect(xml).toContain('<w:color w:val="ffffff"/>');
});

it('hides the overlay text of a design copy (vanish) so the page image stays clean', async () => {
  const m = await readZip(docxFromBlocks([{ kind: 'para', text: 'overlay', size: 11, vanish: true }]));
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect(xml).toContain('<w:vanish/>');
});
it('carries vanish from the layout options', () => {
  const blocks = layoutBlocks([line('overlay')], [], { vanish: true });
  expect(blocks[0]).toMatchObject({ vanish: true });
});

it('clamps frame widths so a row-neighbor is not overlapped', () => {
  const blocks = layoutBlocks(
    [
      line('Left block with headroom', 11, 0, 700, 40, 200),
      line('Right neighbour', 11, 0, 700, 260, 100),
    ],
    [],
    { pageWidth: 595, pageHeight: 842 },
  );
  // 200 * 1.15 + 4 = 234 would reach x = 274, past the neighbour at 260.
  expect(blocks[0].frame?.w).toBeLessThanOrEqual(260 - 40 - 2);
  expect(blocks[1].frame?.w).toBeGreaterThan(0);
});

it('starts a new block when the weight changes', () => {
  const blocks = layoutBlocks([
    { ...line('Brief an die Kundin', 11, 0, 700, 104, 120), bold: true },
    line('Im zweiten Absatz steckt ein Tippfehler.', 11, 0, 686, 104, 300),
  ]);
  expect(blocks).toHaveLength(2);
  expect(blocks[0]).toMatchObject({ kind: 'para', text: 'Brief an die Kundin', bold: true });
  expect(blocks[1]).toMatchObject({ kind: 'para', text: 'Im zweiten Absatz steckt ein Tippfehler.' });
});
