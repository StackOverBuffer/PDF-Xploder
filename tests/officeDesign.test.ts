import { expect, it } from 'vitest';
import { designDocx } from '../src/lib/office/design';
import { readZip } from '../src/lib/office/zipRead';

it('hides the overlay text and carries each page image full-bleed', async () => {
  const lines = (text: string, page: number, y: number) => [{ text, size: 11, page, y, x: 40, w: 200 }];
  const docx = await designDocx(
    [
      { lines: lines('page one text', 0, 700), png: new Uint8Array([1]), size: [595.28, 841.89] },
      { lines: lines('page two text', 1, 700), png: new Uint8Array([2]), size: [841.89, 595.28] },
    ],
    { title: 't' },
  );
  const m = await readZip(docx);
  const xml = new TextDecoder().decode(m.get('word/document.xml')!);
  expect((xml.match(/<w:vanish\/>/g) ?? []).length).toBe(2);
  expect((xml.match(/<w:noProof\/>/g) ?? []).length).toBe(2);
  expect((xml.match(/<w:pgSz /g) ?? []).length).toBe(2);
  expect(xml).toContain('w:w="16838" w:h="11906"');
  expect([...m.keys()].filter((k) => k.startsWith('word/media/'))).toHaveLength(2);
});
