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
