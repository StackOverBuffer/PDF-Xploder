import { expect, it } from 'vitest';
import { docxBlocks, numberingMarkers } from '../src/lib/office/docxRead';
import { docxFromBlocks } from '../src/lib/office/docxWrite';
import { readZip } from '../src/lib/office/zipRead';
import type { Block } from '../src/lib/office/blocks';

const decoder = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const blocks: Block[] = [
  { kind: 'heading', level: 1, text: 'Report' },
  { kind: 'para', text: 'Tom & Jerry <fine>' },
  { kind: 'list', marker: 'bullet', text: 'point' },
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
  const m = await readZip(docxFromBlocks([{ kind: 'para', text: 'x' }]));
  expect(m.has('[Content_Types].xml')).toBe(true);
  expect(m.has('word/styles.xml')).toBe(true);
  expect(m.has('word/numbering.xml')).toBe(true);
  expect(decoder(m.get('_rels/.rels')!)).toContain('word/document.xml');
});

import { blocksFromLines } from '../src/lib/office/lines';

const line = (text: string, size = 11, page = 0, y = 700, x = 20) => ({ text, size, page, y, x });

it('assigns heading levels by body size ratio and marks lists', () => {
  const blocks = blocksFromLines([
    line('Quarterly report', 20),
    line('Normal text follows here.'),
    line('- first bullet'),
    line('1. first step'),
    line('Another normal line.', 11, 0, 640),
  ]);
  expect(blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Quarterly report' });
  expect(blocks[1]).toEqual({ kind: 'para', text: 'Normal text follows here.' });
  expect(blocks[2]).toEqual({ kind: 'list', marker: 'bullet', text: 'first bullet' });
  expect(blocks[3]).toEqual({ kind: 'list', marker: 'number', text: 'first step' });
  expect(blocks[4]).toEqual({ kind: 'para', text: 'Another normal line.' });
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
