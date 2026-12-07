import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, StandardFonts, rgb, setTextRenderingMode, TextRenderingMode, pushGraphicsState, popGraphicsState } from '@cantoo/pdf-lib';
import { findHiddenText, removeHiddenText, revisionEnds, olderVersionText, HIDDEN_KINDS } from '../src/lib/hiddenContent';
import { readPage } from '../src/lib/content/page';
import { charBoxes } from '../src/lib/content/glyphs';

async function trickyDoc() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  page.drawText('Visible heading', { x: 20, y: 360, size: 14, font });
  // A fake redaction: black box drawn over the name only.
  page.drawText('Name: John Smith', { x: 20, y: 320, size: 12, font });
  const nameX = 20 + font.widthOfTextAtSize('Name: ', 12);
  page.drawRectangle({ x: nameX - 1, y: 316, width: font.widthOfTextAtSize('John Smith', 12) + 2, height: 16, color: rgb(0, 0, 0) });
  page.drawText('white secret', { x: 20, y: 280, size: 12, font, color: rgb(1, 1, 1) });
  page.drawText('tiny secret', { x: 20, y: 260, size: 0.5, font });
  page.drawText('off page secret', { x: 20, y: 600, size: 12, font });
  // White text on a dark banner is fine.
  page.drawRectangle({ x: 10, y: 200, width: 200, height: 30, color: rgb(0.1, 0.2, 0.6) });
  page.drawText('Banner text', { x: 20, y: 210, size: 12, font, color: rgb(1, 1, 1) });
  // Invisible text with no scan behind it.
  page.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
  page.drawText('invisible secret', { x: 20, y: 160, size: 12, font });
  page.pushOperators(popGraphicsState());
  // A comment box in the editor's model covers this line.
  page.drawText('under a comment', { x: 20, y: 120, size: 12, font });
  return saved(doc);
}

/** Fonts and images are written on save: read the document back as the app would. */
const saved = async (doc: PDFDocument) => PDFDocument.load(await doc.save());

const commentCovers = [[{ rect: { x: 15, y: 110, w: 200, h: 25 } }]];

describe('findHiddenText', () => {
  it('finds covered, white, tiny, off-page, invisible and comment-covered text, and nothing visible', async () => {
    const doc = await trickyDoc();
    const found = findHiddenText(doc, commentCovers);
    const byKind = Object.fromEntries(found.map((f) => [f.kind, f.text]));
    expect(byKind).toEqual({
      covered: 'John Smith',
      white: 'white secret',
      tiny: 'tiny secret',
      offPage: 'off page secret',
      invisible: 'invisible secret',
      coveredByComment: 'under a comment',
    });
    expect(found.every((f) => f.page === 0 && f.rects.length > 0)).toBe(true);
  });

  it('treats invisible text over a scan as an OCR layer, not as hidden', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 400]);
    // A 1x1 grey PNG stretched over the page stands in for the scan.
    const png = await doc.embedPng(Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0)));
    page.drawImage(png, { x: 0, y: 0, width: 400, height: 400 });
    page.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
    page.drawText('recognised words', { x: 20, y: 200, size: 12, font });
    page.pushOperators(popGraphicsState());
    expect(findHiddenText(await saved(doc))).toEqual([]);
  });

  it('flags text on a layer that is off when the document opens', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 400]);
    const ctx = doc.context;
    const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: 'Notes' }));
    doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [ocg], D: { OFF: [ocg] } }));
    page.node.setFontDictionary(PDFName.of('F1'), font.ref);
    page.node.Resources()!.set(PDFName.of('Properties'), ctx.obj({ L1: ocg }));
    const stream = ctx.stream('/OC /L1 BDC BT /F1 12 Tf 20 200 Td (layer secret) Tj ET EMC BT /F1 12 Tf 20 100 Td (shown) Tj ET');
    page.node.set(PDFName.of('Contents'), ctx.register(stream));
    expect(findHiddenText(await saved(doc))).toEqual([expect.objectContaining({ kind: 'hiddenLayer', text: 'layer secret' })]);
  });
});

describe('removeHiddenText', () => {
  it('removes only the hidden glyphs and keeps the rest of the line in place', async () => {
    const doc = await trickyDoc();
    const before = readPage(doc.getPage(0));
    const nameLine = before.objects.find((o) => o.kind === 'text' && o.runs.map((r) => r.text).join('').startsWith('Name'))!;
    const nameBoxes = charBoxes(nameLine, before.fonts).slice(0, 5);

    const n = removeHiddenText(doc, new Set(HIDDEN_KINDS), commentCovers);
    expect(n).toBe(6);
    // Round trip through a save, as the app does.
    const again = await PDFDocument.load(await doc.save());
    expect(findHiddenText(again, commentCovers)).toEqual([]);
    const after = readPage(again.getPage(0));
    const texts = after.objects.filter((o) => o.kind === 'text').map((o) => o.runs.map((r) => r.text).join('').trim());
    expect(texts).toEqual(['Visible heading', 'Name:', 'Banner text']);
    const kept = after.objects.find((o) => o.kind === 'text' && o.runs.map((r) => r.text).join('').startsWith('Name'))!;
    const keptBoxes = charBoxes(kept, after.fonts).slice(0, 5);
    keptBoxes.forEach((b, i) => expect(b.box.x).toBeCloseTo(nameBoxes[i].box.x, 3));
    // The black box itself stays.
    expect(after.objects.some((o) => o.kind === 'path')).toBe(true);
  });

  it('removes only the chosen kinds', async () => {
    const doc = await trickyDoc();
    expect(removeHiddenText(doc, new Set(['white']))).toBe(1);
    expect(findHiddenText(doc).map((f) => f.kind).sort()).toEqual(['covered', 'invisible', 'offPage', 'tiny']);
  });
});

describe('older versions', () => {
  it('counts the versions an incremental save left and finds text only they still have', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([400, 400]).drawText('Salary: 90,000', { x: 20, y: 300, size: 12, font });
    const v1 = await doc.save();
    expect(revisionEnds(v1)).toHaveLength(1);

    const upd = await PDFDocument.load(v1, { forIncrementalUpdate: true });
    const page = upd.getPage(0);
    const f2 = await upd.embedFont(StandardFonts.Helvetica);
    page.node.set(PDFName.of('Contents'), upd.context.register(upd.context.stream('')));
    page.drawText('Salary: on request', { x: 20, y: 300, size: 12, font: f2 });
    const v2 = await upd.commit();
    expect(revisionEnds(v2)).toHaveLength(2);

    const current = await PDFDocument.load(v2);
    expect(await olderVersionText(v2, current)).toEqual([{ version: 1, page: 0, text: 'Salary: 90,000' }]);
  });

  it('does not count %%EOF inside a stream', () => {
    const fake = new TextEncoder().encode('%PDF-1.7\nstream\n%%EOF\nendstream\nstartxref\n10\n%%EOF\n');
    expect(revisionEnds(fake)).toHaveLength(1);
  });
});
