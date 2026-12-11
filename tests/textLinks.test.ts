import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFName, PDFString } from '@cantoo/pdf-lib';
import { alreadyLinked, findTextLinks, trimAddress, type LinkTextItem } from '../src/lib/textLinks';
import { addLinks } from '../src/lib/navigation';
import { load } from '../src/lib/pdfOps';
import { PDFDocument } from '@cantoo/pdf-lib';

const BOTH = { web: true, email: true };

/** A text item the way pdf.js gives it: horizontal, 10 pt, 5 pt per character. */
function item(str: string, x: number, y: number, hasEOL = false): LinkTextItem {
  return { str, transform: [10, 0, 0, 10, x, y], width: str.length * 5, height: 10, hasEOL };
}

describe('finding addresses in page text', () => {
  it('finds web addresses with a scheme or www. and e-mail addresses', () => {
    const found = findTextLinks([item('Visit https://example.com/a?b=1 or www.example.org, or write to info@example.de.', 72, 700)], BOTH);
    expect(found.map((f) => [f.text, f.url])).toEqual([
      ['https://example.com/a?b=1', 'https://example.com/a?b=1'],
      ['www.example.org', 'https://www.example.org/'],
      ['info@example.de', 'mailto:info@example.de'],
    ]);
  });

  it('leaves out what was not asked for', () => {
    const items = [item('See https://example.com or mail a@b.de', 0, 0)];
    expect(findTextLinks(items, { web: true, email: false }).map((f) => f.text)).toEqual(['https://example.com']);
    expect(findTextLinks(items, { web: false, email: true }).map((f) => f.text)).toEqual(['a@b.de']);
  });

  it('does not take sentence punctuation or an enclosing bracket', () => {
    expect(trimAddress('https://example.com/x).')).toBe('https://example.com/x');
    expect(trimAddress('https://en.wikipedia.org/wiki/PDF_(format)')).toBe('https://en.wikipedia.org/wiki/PDF_(format)');
    const found = findTextLinks([item('(see https://example.com/docs).', 0, 0)], BOTH);
    expect(found.map((f) => f.url)).toEqual(['https://example.com/docs']);
  });

  it('does not see an e-mail address in a web address that holds an @', () => {
    const found = findTextLinks([item('https://user@example.com/x', 0, 0)], BOTH);
    expect(found).toHaveLength(1);
    expect(found[0].url.startsWith('https:')).toBe(true);
  });

  it('ignores file names and bare domains, and does not link javascript:', () => {
    expect(findTextLinks([item('report.pdf example.com javascript:alert(1) xwww.example.com', 0, 0)], BOTH)).toEqual([]);
  });

  it('places the link over the address, not over the whole line', () => {
    const [f] = findTextLinks([item('Go to www.example.com now', 100, 500)], BOTH);
    expect(f.rects).toHaveLength(1);
    const r = f.rects[0];
    // "Go to " comes before it and " now" after it on the 125 pt wide line.
    expect(r.x).toBeGreaterThan(110);
    expect(r.x + r.w).toBeLessThan(215);
    expect(r.w).toBeGreaterThan(60);
    // From below the baseline to about the font size above it.
    expect(r.y).toBeLessThan(500);
    expect(r.y + r.h).toBeGreaterThan(507);
  });

  it('joins an address split into several items on one line', () => {
    const found = findTextLinks([item('https://exa', 0, 0), item('mple.com/path', 55, 0)], BOTH);
    expect(found.map((f) => f.url)).toEqual(['https://example.com/path']);
    expect(found[0].rects).toHaveLength(1);
    expect(found[0].rects[0].w).toBeCloseTo(55 + 65, 0);
  });

  it('follows an address carried over to the next line after a slash', () => {
    const found = findTextLinks([item('Read https://example.com/docs/', 0, 700, true), item('getting-started for more.', 0, 686)], BOTH);
    expect(found.map((f) => f.url)).toEqual(['https://example.com/docs/getting-started']);
    expect(found[0].rects).toHaveLength(2);
  });

  it('does not run an address that ends a line into the next line', () => {
    const found = findTextLinks([item('Read https://example.com', 0, 700, true), item('for more.', 0, 686)], BOTH);
    expect(found.map((f) => f.url)).toEqual(['https://example.com/']);
  });

  it('starts a new line where the baseline jumps, even without an end-of-line mark', () => {
    const found = findTextLinks([item('www.example.com', 0, 700), item('next', 0, 680)], BOTH);
    expect(found.map((f) => f.text)).toEqual(['www.example.com']);
  });

  it('turns the box with turned text', () => {
    // Text running upwards: the box is tall and narrow.
    const [f] = findTextLinks([{ str: 'www.example.com', transform: [0, 10, -10, 0, 50, 100], width: 75, height: 10 }], BOTH);
    expect(f.rects[0].h).toBeGreaterThan(f.rects[0].w);
  });

  it('knows an address that already has a link', () => {
    const [f] = findTextLinks([item('www.example.com', 0, 0)], BOTH);
    expect(alreadyLinked(f, [{ x: -2, y: -3, w: 80, h: 14 }])).toBe(true);
    expect(alreadyLinked(f, [{ x: 200, y: 0, w: 80, h: 14 }])).toBe(false);
  });
});

describe('adding links', () => {
  it('adds every link in one save, with its address and a description', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    doc.addPage([200, 200]);
    const bytes = await doc.save();
    const out = await addLinks(bytes, [
      { page: 0, rect: { x: 10, y: 10, w: 50, h: 12 }, target: { url: 'https://example.com/' }, contents: 'https://example.com' },
      { page: 1, rect: { x: 20, y: 20, w: 50, h: 12 }, target: { url: 'mailto:a@b.de' }, contents: 'a@b.de' },
      { page: 1, rect: { x: 20, y: 40, w: 50, h: 12 }, target: { url: 'https://example.org/' } },
    ]);
    const back = await load(out);
    const links = back.getPages().map((p) => (p.node.lookup(PDFName.of('Annots')) as PDFArray).asArray().map((r) => back.context.lookup(r) as PDFDict));
    expect(links.map((l) => l.length)).toEqual([1, 2]);
    const uri = (d: PDFDict) => ((d.lookup(PDFName.of('A')) as PDFDict).lookup(PDFName.of('URI')) as PDFString).decodeText();
    expect(uri(links[0][0])).toBe('https://example.com/');
    expect(uri(links[1][0])).toBe('mailto:a@b.de');
    expect(links[0][0].lookup(PDFName.of('Subtype'))).toBe(PDFName.of('Link'));
    expect(links[0][0].has(PDFName.of('Contents'))).toBe(true);
    expect(links[1][1].has(PDFName.of('Contents'))).toBe(false);
  });
});
