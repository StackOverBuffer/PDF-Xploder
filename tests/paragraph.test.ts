import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from '@cantoo/pdf-lib';
import { describeObjects, editPage, readPage, type EditReport, type ObjectInfo } from '../src/lib/content/page';
import { followEdit } from '../src/lib/content/annotFollow';
import type { Annotation, TextMarkupAnnot } from '../src/lib/types';
import { alignText, buildParagraph, findParagraph, wrapParagraph, type LineGeom, type StyledChar } from '../src/lib/content/paragraph';

const geoms = (info: ObjectInfo[]): LineGeom[] => info.filter((o) => o.baseline).map((o) => ({ id: o.id, text: o.text ?? '', ...o.baseline! }));

/** Draw words left to right on a baseline, switching font and colour per word. */
function drawLine(page: PDFPage, x: number, y: number, words: { text: string; font: PDFFont; red?: boolean }[], size = 12) {
  for (const w of words) {
    page.drawText(w.text, { x, y, size, font: w.font, color: w.red ? rgb(1, 0, 0) : rgb(0, 0, 0) });
    x += w.font.widthOfTextAtSize(w.text, size);
  }
}

async function samplePage(footer = false) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 500]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  page.drawText('A heading', { x: 40, y: 450, size: 20, font: bold });
  // A left-aligned paragraph of four lines, 14 pt apart, with a bold and a red word.
  drawLine(page, 40, 420, [{ text: 'The quick brown fox jumps over the', font: helv }]);
  drawLine(page, 40, 406, [{ text: 'lazy dog and keeps on ', font: helv }, { text: 'running', font: bold }, { text: ' across', font: helv }]);
  drawLine(page, 40, 392, [{ text: 'the green field until the ', font: helv }, { text: 'evening', font: helv, red: true }, { text: ' comes', font: helv }]);
  drawLine(page, 40, 378, [{ text: 'at last.', font: helv }]);
  // A second paragraph after a gap.
  drawLine(page, 40, 340, [{ text: 'Another paragraph starts here.', font: helv }]);
  if (footer) drawLine(page, 40, 30, [{ text: 'Page 1 of 1', font: helv }], 8);
  const loaded = await PDFDocument.load(await doc.save());
  return { doc: loaded, page: loaded.getPage(0) };
}

const textOf = (info: ObjectInfo[], ids: number[]) => ids.map((id) => info.find((o) => o.id === id)!.text).join('|');

describe('finding a paragraph', () => {
  it('takes the lines around a line at the same spacing, not the heading or the next paragraph', async () => {
    const { page } = await samplePage();
    const info = describeObjects(readPage(page));
    const lines = geoms(info);
    const third = info.find((o) => o.text?.startsWith('the green'))!;
    const ids = findParagraph(lines, third.id);
    const text = textOf(info, ids);
    expect(text).toContain('The quick brown fox');
    expect(text).toContain('running');
    expect(text).toContain('at last.');
    expect(text).not.toContain('heading');
    expect(text).not.toContain('Another');
  });

  it('joins the lines into one text and sees the shape of the paragraph', async () => {
    const { page } = await samplePage();
    const info = describeObjects(readPage(page));
    const lines = geoms(info);
    const ids = findParagraph(lines, info.find((o) => o.text === 'at last.')!.id);
    const para = buildParagraph(lines.filter((l) => ids.includes(l.id)))!;
    expect(para.text).toBe('The quick brown fox jumps over the lazy dog and keeps on running across the green field until the evening comes at last.');
    expect(para.lines).toBe(4);
    expect(para.leading).toBeCloseTo(14, 5);
    expect(para.align).toBe('left');
    expect(para.firstIndent).toBeCloseTo(0, 5);
    expect(para.frame.origin.x).toBeCloseTo(40, 5);
    expect(para.frame.origin.y).toBeCloseTo(420, 5);
    // The text maps back to its objects; added spaces between lines map to nothing.
    const at = para.text.indexOf('running');
    expect(para.src[at]).not.toBeNull();
    expect(para.src[para.text.indexOf(' lazy')]).toBeNull();
  });
});

describe('the text of a paragraph', () => {
  const line = (id: number, text: string, x: number, y: number, len: number, size = 10): LineGeom => ({ id, text, origin: { x, y }, end: { x: x + len, y }, dir: { x: 1, y: 0 }, size });

  it('keeps a hyphen between letters but drops a soft hyphen', () => {
    const p = buildParagraph([line(1, 'a well-', 0, 100, 100), line(2, 'known exam­', 0, 88, 100), line(3, 'ple', 0, 76, 20)])!;
    expect(p.text).toBe('a well-known example');
  });

  it('sees justified, centred and indented paragraphs', () => {
    const justified = buildParagraph([line(1, 'aaaa aaaa', 10, 100, 190), line(2, 'bbbb bbbb', 0, 88, 200), line(3, 'cccc cccc', 0, 76, 200), line(4, 'dd', 0, 64, 30)])!;
    expect(justified.align).toBe('justify');
    expect(justified.firstIndent).toBeCloseTo(10);
    expect(justified.width).toBeCloseTo(200);
    const centred = buildParagraph([line(1, 'wide line here', 0, 100, 200), line(2, 'short', 70, 88, 60), line(3, 'middle one', 40, 76, 120)])!;
    expect(centred.align).toBe('center');
  });

  it('starts a new paragraph where the next word would have fitted, or after a gap', () => {
    const p = buildParagraph([line(1, 'one two three four', 0, 100, 200), line(2, 'end.', 0, 88, 40), line(3, 'Next one here', 0, 76, 150), line(4, 'After gap', 0, 40, 90)])!;
    expect(p.text).toBe('one two three four end.\nNext one here\nAfter gap');
    expect(p.paraGap).toBeCloseTo(24);
  });
});

describe('wrapping', () => {
  const chars = (s: string, w = 10): StyledChar[] => [...s].map((ch) => ({ ch, style: 0, width: w }));
  const texts = (lines: ReturnType<typeof wrapParagraph>) => lines.map((l) => l.chunks.map((c) => c.text).join('').trimEnd());

  it('breaks between words, after hyphens, and inside words too long for a line', () => {
    const o = { width: 100, firstIndent: 0, leading: 12, paraGap: 0, align: 'left' as const };
    expect(texts(wrapParagraph(chars('aaa bbb ccc ddd'), o))).toEqual(['aaa bbb', 'ccc ddd']);
    expect(texts(wrapParagraph(chars('aaaa well-known'), o))).toEqual(['aaaa well-', 'known']);
    expect(texts(wrapParagraph(chars('abcdefghijklmnop'), o))).toEqual(['abcdefghij', 'klmnop']);
    const lines = wrapParagraph(chars('aaa\nbbb'), { ...o, paraGap: 5 });
    expect(lines.map((l) => l.v)).toEqual([0, -17]);
  });

  it('indents first lines and aligns', () => {
    const o = { width: 100, firstIndent: 20, leading: 12, paraGap: 0, align: 'right' as const };
    const lines = wrapParagraph(chars('aaa bbb ccc'), o);
    expect(texts(lines)).toEqual(['aaa bbb', 'ccc']);
    expect(lines[1].chunks[0].u).toBeCloseTo(70);
    const centred = wrapParagraph(chars('aa'), { ...o, firstIndent: 0, align: 'center' });
    expect(centred[0].chunks[0].u).toBeCloseTo(40);
  });

  it('justifies all lines but the last of a paragraph', () => {
    const lines = wrapParagraph(chars('aa bb cc dd ee'), { width: 100, firstIndent: 0, leading: 12, paraGap: 0, align: 'justify' });
    expect(texts(lines)).toEqual(['aa bb cc', 'dd ee']);
    // Three words of 20 and two spaces of 10 in 100: 10 extra per space.
    expect(lines[0].chunks.map((c) => c.u)).toEqual([0, 40, 80]);
    expect(lines[1].chunks.map((c) => c.u)).toEqual([0]);
  });
});

describe('keeping styles through an edit', () => {
  it('matches unchanged characters', () => {
    const m = alignText([...'the red fox'], [...'the big red fox!']);
    expect(m.slice(0, 4)).toEqual([0, 1, 2, 3]);
    expect(m[8]).toBe(4); // r of red
    expect(m[15]).toBe(-1);
  });
});

describe('editing a paragraph', () => {
  it('wraps longer text into more lines within the width, keeping bold and colour', async () => {
    const { doc, page } = await samplePage();
    const info = describeObjects(readPage(page));
    const lines = geoms(info);
    const ids = findParagraph(lines, info.find((o) => o.text?.startsWith('The quick'))!.id);
    const para = buildParagraph(lines.filter((l) => ids.includes(l.id)))!;
    const text = para.text.replace('the green field', 'the wide and very green field beside the old mill');
    await editPage(page, [{ type: 'paragraph', ids, text }]);

    const reread = await PDFDocument.load(await doc.save());
    const after = describeObjects(readPage(reread.getPage(0)));
    const body = after.filter((o) => o.kind === 'text' && o.bbox.y < 430 && o.bbox.y > 350);
    // Lines in reading order.
    const ys = [...new Set(body.map((o) => Math.round(o.baseline!.origin.y)))].sort((a, b) => b - a);
    expect(ys.length).toBeGreaterThan(4);
    expect(ys[0]).toBe(420);
    expect(ys[1]).toBe(406);
    const joined = buildParagraph(geoms(body))!;
    expect(joined.text).toBe(text);
    // Every line fits the old width.
    for (const o of body) expect(o.baseline!.end.x).toBeLessThanOrEqual(40 + para.width + 0.01);
    expect(body.find((o) => o.text?.includes('running'))!.fontName).toBe('Helvetica-Bold');
    expect(body.find((o) => o.text?.includes('evening'))!.fill).toBe('#ff0000');
    // The heading and the next paragraph are untouched (the paragraph may now reach close to it).
    expect(after.some((o) => o.text === 'A heading')).toBe(true);
    expect(after.some((o) => o.text === 'Another paragraph starts here.')).toBe(true);
  });

  it('narrows to a new width and right-aligns', async () => {
    const { doc, page } = await samplePage();
    const info = describeObjects(readPage(page));
    const ids = findParagraph(geoms(info), info.find((o) => o.text === 'at last.')!.id);
    const para = buildParagraph(geoms(info).filter((l) => ids.includes(l.id)))!;
    await editPage(page, [{ type: 'paragraph', ids, text: para.text, width: 150, align: 'right' }]);
    const reread = await PDFDocument.load(await doc.save());
    const body = describeObjects(readPage(reread.getPage(0))).filter((o) => o.kind === 'text' && o.bbox.y < 430 && o.bbox.y > 200 && !o.text?.startsWith('Another'));
    const ends = new Map<number, number>();
    for (const o of body) ends.set(Math.round(o.baseline!.origin.y), Math.max(ends.get(Math.round(o.baseline!.origin.y)) ?? 0, o.baseline!.end.x));
    expect(ends.size).toBeGreaterThan(4);
    for (const end of ends.values()) expect(end).toBeCloseTo(190, 0);
  });

  it('falls back to Noto Sans only for a style whose font lacks the new characters', async () => {
    const { doc, page } = await samplePage();
    const info = describeObjects(readPage(page));
    const ids = findParagraph(geoms(info), info.find((o) => o.text === 'at last.')!.id);
    const para = buildParagraph(geoms(info).filter((l) => ids.includes(l.id)))!;
    await editPage(page, [{ type: 'paragraph', ids, text: para.text.replace('at last.', 'at last, привет ✓.') }]);
    const reread = await PDFDocument.load(await doc.save());
    const body = describeObjects(readPage(reread.getPage(0))).filter((o) => o.kind === 'text' && o.bbox.y < 430 && o.bbox.y > 350);
    expect(body.find((o) => o.text?.includes('running'))!.fontName).toBe('Helvetica-Bold');
    expect(body.some((o) => o.fontName?.includes('Noto'))).toBe(true);
    expect(buildParagraph(geoms(body))!.text).toContain('at last, привет ✓.');
  });

  it('removes the paragraph when the text is emptied', async () => {
    const { page } = await samplePage();
    const info = describeObjects(readPage(page));
    const ids = findParagraph(geoms(info), info.find((o) => o.text === 'at last.')!.id);
    await editPage(page, [{ type: 'paragraph', ids, text: '' }]);
    const after = describeObjects(readPage(page)).map((o) => o.text);
    expect(after).toEqual(['A heading', 'Another paragraph starts here.']);
  });
});

describe('making room for a paragraph that grows', () => {
  const longer = (t: string) => t.replace('the green field', 'the wide and very green field beside the old mill and the river');

  it('pushes the text below down by the added height, but not the footer', async () => {
    const { doc, page } = await samplePage(true);
    const info = describeObjects(readPage(page));
    const ids = findParagraph(geoms(info), info.find((o) => o.text?.startsWith('The quick'))!.id);
    const para = buildParagraph(geoms(info).filter((l) => ids.includes(l.id)))!;
    const report: EditReport = {};
    await editPage(page, [{ type: 'paragraph', ids, text: longer(para.text) }], report);
    const after = describeObjects(readPage((await PDFDocument.load(await doc.save())).getPage(0)));
    const body = after.filter((o) => o.kind === 'text' && o.bbox.y < 430 && !o.text?.startsWith('Another') && !o.text?.startsWith('Page 1'));
    const lowest = Math.min(...body.map((o) => o.baseline!.origin.y));
    const added = 378 - lowest;
    expect(added).toBeGreaterThan(10);
    // The next paragraph keeps its distance below the last line.
    expect(after.find((o) => o.text === 'Another paragraph starts here.')!.baseline!.origin.y).toBeCloseTo(340 - added, 0);
    expect(after.find((o) => o.text === 'Page 1 of 1')!.baseline!.origin.y).toBeCloseTo(30, 0);
    expect(report.moved?.rects).toHaveLength(1);
    expect(report.moved?.dy).toBeCloseTo(-added, 0);
  });

  it('moves a highlight on the paragraph to where its words went', async () => {
    const { page } = await samplePage();
    const info = describeObjects(readPage(page));
    const ids = findParagraph(geoms(info), info.find((o) => o.text?.startsWith('The quick'))!.id);
    const para = buildParagraph(geoms(info).filter((l) => ids.includes(l.id)))!;
    // "evening" on the third line (baseline 392).
    const evening = info.find((o) => o.text?.includes('evening'))!;
    const mark = { x: evening.bbox.x, y: evening.bbox.y, w: evening.bbox.w, h: evening.bbox.h };
    const hl = { id: 'h', type: 'highlight', rects: [mark], color: '#ff0', opacity: 1, author: '', createdAt: 0 } as unknown as Annotation;
    const note = { id: 'n', type: 'note', at: { x: 60, y: 345 }, text: 'x', color: '#ff0', opacity: 1, author: '', createdAt: 0 } as unknown as Annotation;
    const report: EditReport = {};
    await editPage(page, [{ type: 'paragraph', ids, text: longer(para.text) }], report);
    const out = followEdit([hl, note], report)!;
    const after = describeObjects(readPage(page));
    const line = after.find((o) => o.kind === 'text' && o.text?.includes('evening') && !o.text.startsWith('Another'))!;
    const r = (out[0] as TextMarkupAnnot).rects;
    expect(r).toHaveLength(1);
    // On the line that now holds "evening", and about one word wide.
    expect(r[0].y + r[0].h / 2).toBeGreaterThan(line.bbox.y);
    expect(r[0].y + r[0].h / 2).toBeLessThan(line.bbox.y + line.bbox.h);
    expect(r[0].w).toBeGreaterThan(30);
    expect(r[0].w).toBeLessThan(60);
    // The note on the next paragraph moved down with it.
    expect((out[1] as Extract<Annotation, { type: 'note' }>).at.y).toBeCloseTo(345 + report.moved!.dy, 3);
  });
});
