import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { readFile } from 'node:fs/promises';
import { appearanceOnly, diffTokens, overlayPixels, pageWords, pairPages, rasterDiff, textChanges, wordDiff, type TextItemLike, type Word } from '../src/lib/compare';
import { createSampleDocument } from '../src/lib/sample';

const words = (text: string, page = 0): Word[] => text.split(/\s+/).filter(Boolean).map((t, i) => ({ text: t, page, rects: [{ x: i * 10, y: 700, w: 8, h: 10 }] }));
const pages = (...texts: string[]) => texts.flatMap((t, p) => words(t, p));

/** Apply the ops to the old list: must give the new list. */
function replay(a: string[], b: string[]) {
  const ops = diffTokens(a, b);
  const out: string[] = [];
  for (const op of ops) {
    if (op.kind === 'equal') {
      expect(a[op.a]).toBe(b[op.b]);
      out.push(b[op.b]);
    } else if (op.kind === 'insert') out.push(b[op.b]);
  }
  expect(out).toEqual(b);
  expect(ops.filter((o) => o.kind !== 'insert').map((o) => o.a)).toEqual(a.map((_, i) => i));
  return ops;
}

describe('diffTokens', () => {
  it('finds the words that were inserted, deleted and replaced', () => {
    const ops = replay('the quick brown fox jumps over the lazy dog'.split(' '), 'the quick red fox leaps over the very lazy dog'.split(' '));
    const changed = ops.filter((o) => o.kind !== 'equal').map((o) => `${o.kind}:${o.kind === 'delete' ? 'the quick brown fox jumps over the lazy dog'.split(' ')[o.a] : 'the quick red fox leaps over the very lazy dog'.split(' ')[o.b]}`);
    expect(changed.sort()).toEqual(['delete:brown', 'delete:jumps', 'insert:leaps', 'insert:red', 'insert:very'].sort());
  });

  it('handles empty sides, identical lists and repeated words', () => {
    replay([], ['a', 'b']);
    replay(['a', 'b'], []);
    expect(replay(['x', 'y', 'x'], ['x', 'y', 'x']).every((o) => o.kind === 'equal')).toBe(true);
    replay('a b a b a b c'.split(' '), 'a b c a b a b'.split(' '));
  });

  it('stays fast on long documents with a moved block', () => {
    const base = Array.from({ length: 20000 }, (_, i) => `w${i % 5000}`);
    const moved = [...base.slice(10000), ...base.slice(0, 10000)];
    const t = performance.now();
    replay(base, moved);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});

describe('textChanges', () => {
  it('lists replacements, deletions and insertions with their pages', () => {
    const changes = textChanges(pages('Invoice total 100 EUR', 'Payment due in 14 days'), pages('Invoice total 120 EUR', 'Payment due in 30 days. Thank you'));
    expect(changes.map((c) => [c.kind, c.oldWords.map((w) => w.text).join(' '), c.newWords.map((w) => w.text).join(' '), c.pageOld, c.pageNew])).toEqual([
      ['replace', '100', '120', 0, 0],
      ['replace', '14 days', '30 days. Thank you', 1, 1],
    ]);
  });

  it('places an insertion next to the words before it', () => {
    const [c] = textChanges(pages('one two', 'three four'), pages('one two', 'three new four'));
    expect(c).toMatchObject({ kind: 'insert', pageOld: 1, pageNew: 1 });
    expect(c.newWords.map((w) => w.text)).toEqual(['new']);
  });

  it('joins changes separated by one short word', () => {
    const changes = textChanges(words('we will ship the old model soon'), words('we will deliver the new model soon'));
    expect(changes).toHaveLength(1);
    expect(changes[0].oldWords.map((w) => w.text)).toEqual(['ship', 'the', 'old']);
  });

  it('finds nothing in equal text', () => {
    expect(textChanges(words('same text here'), words('same text here'))).toEqual([]);
  });
});

describe('pairPages', () => {
  it('pairs pages by shared text when a page was inserted', () => {
    const old = pages('alpha one', 'beta two', 'gamma three');
    const now = pages('cover page new', 'alpha one', 'beta two', 'gamma three');
    expect(pairPages(old, now, 3, 4)).toEqual([{ old: null, new: 0 }, { old: 0, new: 1 }, { old: 1, new: 2 }, { old: 2, new: 3 }]);
  });

  it('keeps a deleted page on its own and pairs pages without text by position', () => {
    const old = [...words('alpha one', 0), ...words('beta two', 1), ...words('gamma three', 3)];
    const now = [...words('alpha one', 0), ...words('gamma three', 2)];
    // Old page 2 and new page 1 have no text (scans): they pair with each other.
    expect(pairPages(old, now, 4, 3)).toEqual([{ old: 0, new: 0 }, { old: 1, new: 1 }, { old: 2, new: null }, { old: 3, new: 2 }]);
    expect(pairPages([], [], 2, 2)).toEqual([{ old: 0, new: 0 }, { old: 1, new: 1 }]);
  });
});

describe('a removed page', () => {
  // Every page starts with the same letterhead and ends with a page number.
  const letterhead = 'Kranich Bike Workshop Elsterfeld';
  const old = pages(`${letterhead} Letter about the repair Page 1`, `${letterhead} Estimate parts and labour Page 2`, `${letterhead} Booking form fill in Page 3`);
  const now = pages(`${letterhead} Letter about the repair Page 1`, `${letterhead} Booking form fill in Page 2`);

  it('is listed on its own page, letterhead included, not from the page before', () => {
    const removed = textChanges(old, now).filter((c) => c.kind === 'delete');
    expect(removed).toHaveLength(1);
    expect(removed[0].pageOld).toBe(1);
    expect(removed[0].oldWords.every((w) => w.page === 1)).toBe(true);
    expect(removed[0].oldWords.map((w) => w.text).join(' ')).toBe(`${letterhead} Estimate parts and labour Page 2`);
  });

  it('leaves a valid diff after moving runs to page starts', () => {
    // Pages of repeated words, some removed or added: the ops must still turn old into new.
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    for (let round = 0; round < 200; round++) {
      const pageTexts = Array.from({ length: 2 + rnd(4) }, () => `h h ${Array.from({ length: 1 + rnd(4) }, () => 'xyz'[rnd(3)]).join(' ')} f`);
      const kept = pageTexts.filter(() => rnd(3) > 0);
      if (rnd(2)) kept.splice(rnd(kept.length + 1), 0, 'h h y f');
      const a = pages(...pageTexts);
      const b = pages(...kept);
      const ops = wordDiff(a, b);
      const out: string[] = [];
      for (const op of ops) {
        if (op.kind === 'equal') expect(a[op.a].text).toBe(b[op.b].text);
        if (op.kind !== 'delete') out.push(b[op.b].text);
      }
      expect(out).toEqual(b.map((w) => w.text));
      expect(ops.filter((o) => o.kind !== 'insert').map((o) => o.a)).toEqual(a.map((_, i) => i));
      expect(ops.filter((o) => o.kind !== 'delete').map((o) => o.b)).toEqual(b.map((_, i) => i));
    }
  });

  it('is not paired with the page that took its place', () => {
    expect(pairPages(old, now, 3, 2)).toEqual([{ old: 0, new: 0 }, { old: 1, new: null }, { old: 2, new: 1 }]);
  });

  it('is placed right in the sample document', async () => {
    const bytes = await createSampleDocument('en', async (name) => new Uint8Array(await readFile(`public/sample/${name}`)));
    const shorter = await PDFDocument.load(bytes);
    shorter.removePage(2);
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const read = async (data: Uint8Array) => {
      const pdf = await pdfjs.getDocument({ data, verbosity: 0, standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
      const out: Word[] = [];
      for (let i = 0; i < pdf.numPages; i++) {
        const tc = await (await pdf.getPage(i + 1)).getTextContent();
        out.push(...pageWords(tc.items.filter((it) => 'str' in it) as TextItemLike[], i));
      }
      await pdf.loadingTask.destroy();
      return out;
    };
    const a = await read(bytes);
    const b = await read(await shorter.save());
    expect(pairPages(a, b, 7, 6).find((p) => p.old === 2)).toEqual({ old: 2, new: null });
    const removed = textChanges(a, b).filter((c) => c.kind === 'delete' && c.oldWords.length > 10);
    expect(removed).toHaveLength(1);
    expect(removed[0].pageOld).toBe(2);
    expect(removed[0].oldWords.every((w) => w.page === 2)).toBe(true);
  });
});

describe('pageWords', () => {
  const item = (str: string, x: number, y: number, width: number, hasEOL = false): TextItemLike => ({ str, transform: [10, 0, 0, 10, x, y], width, height: 10, hasEOL });

  it('splits items into words with boxes', () => {
    const w = pageWords([item('Hello world', 100, 700, 55)], 2);
    expect(w.map((x) => x.text)).toEqual(['Hello', 'world']);
    expect(w[0].page).toBe(2);
    expect(w[0].rects[0].x).toBeCloseTo(100);
    expect(w[1].rects[0].x).toBeCloseTo(130);
  });

  it('joins a word split over two items and a word hyphenated at a line end', () => {
    const w = pageWords([item('Ker', 100, 700, 15), item('ning ok', 115, 700, 35), item(' ', 150, 700, 5, true), item('Doku-', 100, 688, 25, true), item('ment here', 100, 676, 45)], 0);
    expect(w.map((x) => x.text)).toEqual(['Kerning', 'ok', 'Dokument', 'here']);
    expect(w[2].rects).toHaveLength(2);
  });

  it('keeps words of separate items apart when there is a gap', () => {
    expect(pageWords([item('Name', 100, 700, 20), item('Value', 200, 700, 25)], 0).map((x) => x.text)).toEqual(['Name', 'Value']);
  });

  it('reads the words of a real PDF through pdf.js', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 400]);
    page.drawText('Contract value: 1.000 EUR', { x: 20, y: 300, size: 12, font });
    page.drawText('Signed in Berlin', { x: 20, y: 280, size: 12, font });
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await pdfjs.getDocument({ data: await doc.save(), verbosity: 0, standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
    const tc = await (await pdf.getPage(1)).getTextContent();
    const w = pageWords(tc.items.filter((i) => 'str' in i) as TextItemLike[], 0);
    expect(w.map((x) => x.text)).toEqual(['Contract', 'value:', '1.000', 'EUR', 'Signed', 'in', 'Berlin']);
    // Boxes are spread over the item's width by character count: close, not exact.
    const value = w[2].rects[0];
    expect(value.x).toBeGreaterThan(20 + font.widthOfTextAtSize('Contract value: ', 12) - 6);
    expect(value.x + value.w).toBeLessThan(20 + font.widthOfTextAtSize('Contract value: 1.000 ', 12) + 6);
    await pdf.loadingTask.destroy();
  });
});

describe('rasterDiff', () => {
  const W = 40;
  const H = 40;
  const white = () => new Uint8ClampedArray(W * H * 4).fill(255);
  const paint = (img: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) img.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 3);
  };

  it('finds the areas that differ and ignores single pixels', () => {
    const a = white();
    const b = white();
    paint(b, 4, 4, 12, 10);
    paint(b, 30, 30, 31, 31);
    const d = rasterDiff(a, b, W, H, { cell: 4, join: 1 });
    expect(d.areas).toEqual([{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }]);
    expect(rasterDiff(a, white(), W, H).areas).toEqual([]);
  });

  it('joins nearby differences into one area', () => {
    const a = white();
    const b = white();
    paint(b, 0, 0, 4, 4);
    paint(b, 8, 0, 12, 4);
    expect(rasterDiff(a, b, W, H, { cell: 4, join: 2 }).areas).toHaveLength(1);
    expect(rasterDiff(a, b, W, H, { cell: 4, join: 0 }).areas).toHaveLength(2);
  });
});

describe('appearanceOnly', () => {
  const at = (text: string, x: number) => ({ text, box: { x, y: 0.1, w: 0.05, h: 0.02 } });
  const area = { x: 0, y: 0, w: 0.5, h: 0.5 };
  it('reports areas where the words are the same (a picture or line changed)', () => {
    expect(appearanceOnly(area, [at('Logo', 0.1)], [at('Logo', 0.1)])).toBe(true);
    expect(appearanceOnly(area, [], [])).toBe(true);
  });
  it('leaves areas with different words to the text changes', () => {
    expect(appearanceOnly(area, [at('old', 0.1)], [at('new', 0.1)])).toBe(false);
    expect(appearanceOnly(area, [at('a', 0.1)], [at('a', 0.1), at('b', 0.2)])).toBe(false);
    // A changed digit differs in a few pixels at the word's edge, away from its centre.
    expect(appearanceOnly({ x: 0.14, y: 0.1, w: 0.01, h: 0.02 }, [at('17', 0.1)], [at('18', 0.1)])).toBe(false);
  });
});

describe('overlayPixels', () => {
  it('shows old-only ink in red, new-only ink in blue and shared ink in black', () => {
    const a = Uint8ClampedArray.from([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
    const b = Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
    const out = new Uint8ClampedArray(16);
    overlayPixels(a, b, out);
    expect([...out]).toEqual([255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
  });
});
