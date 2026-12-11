import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { calloutLine } from '../src/lib/callout';
import { importAnnotations, writeNativeAnnotation } from '../src/lib/annotIO';
import { drawContext } from '../src/lib/pdfOps';
import { hitsAnnotation } from '../src/lib/annotHit';
import type { Annotation, PageGeom, TextBoxAnnot } from '../src/lib/types';

const g: PageGeom = { view: [0, 0, 400, 300], rotation: 0 };
const box = { x: 200, y: 150, w: 120, h: 40 };
const callout = (over: Partial<TextBoxAnnot> = {}): TextBoxAnnot => ({
  id: 'c1', type: 'text', rect: box, text: 'Look here', fontSize: 12, border: true, rot: 0,
  color: '#111111', opacity: 1, author: 'A', createdAt: 0, callout: { x: 60, y: 60 }, ...over,
});

async function write(a: Annotation): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 300]);
  await writeNativeAnnotation(await drawContext(doc), doc.getPages()[0], g, a);
  return doc.save();
}
const firstDict = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  return { doc, d: doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as PDFDict };
};
const nums = (d: PDFDict, k: string) => (d.lookup(PDFName.of(k)) as PDFArray).asArray().map((x) => (x as PDFNumber).asNumber());
const reimport = async (bytes: Uint8Array) => (await importAnnotations(await PDFDocument.load(bytes), [g], () => 'x')).annotations[0][0];

describe('callout line', () => {
  it('leaves the box from the side facing the tip, with a bend', () => {
    expect(calloutLine(box, { x: 60, y: 60 })).toEqual([{ x: 60, y: 60 }, { x: 186, y: 170 }, { x: 200, y: 170 }]);
    expect(calloutLine(box, { x: 400, y: 170 })[2]).toEqual({ x: 320, y: 170 });
    // Straight above: from the top edge.
    expect(calloutLine(box, { x: 250, y: 290 })[2]).toEqual({ x: 260, y: 190 });
    expect(calloutLine(box, { x: 250, y: 160 })).toEqual([]);
  });

  it('can be picked up by its line, not only its box', () => {
    // (130, 170) in user space lies on the line from the tip to the bend.
    const a = callout({ callout: { x: 60, y: 170 } });
    expect(hitsAnnotation(a, g, { x: 130, y: 300 - 170 }, 3)).toBe(true);
    expect(hitsAnnotation(a, g, { x: 130, y: 300 - 100 }, 3)).toBe(false);
  });
});

describe('callout in the file', () => {
  it('is written as a FreeText callout other programs understand', async () => {
    const { d } = await firstDict(await write(callout()));
    expect(d.lookup(PDFName.of('Subtype'))).toEqual(PDFName.of('FreeText'));
    expect(d.lookup(PDFName.of('IT'))).toEqual(PDFName.of('FreeTextCallout'));
    expect(nums(d, 'CL')).toEqual([60, 60, 186, 170, 200, 170]);
    // The /Rect reaches the tip; /RD (left, top, right, bottom) gives the box back.
    const r = nums(d, 'Rect');
    const rd = nums(d, 'RD');
    expect(r[0]).toBeLessThan(60);
    expect(r[1]).toBeLessThan(60);
    expect(r[0] + rd[0]).toBeCloseTo(box.x);
    expect(r[1] + rd[3]).toBeCloseTo(box.y);
    expect(r[2] - rd[2]).toBeCloseTo(box.x + box.w);
    expect(r[3] - rd[1]).toBeCloseTo(box.y + box.h);
  });

  it('comes back unchanged', async () => {
    const a = await reimport(await write(callout()));
    expect(a).toMatchObject({ type: 'text', rect: box, callout: { x: 60, y: 60 }, text: 'Look here' });
  });

  it('is read from another program\'s keys too', async () => {
    const { doc, d } = await firstDict(await write(callout()));
    for (const k of d.keys()) if (k.asString().startsWith('/AwesomePDF')) d.delete(k);
    const a = (await reimport(await doc.save())) as TextBoxAnnot;
    expect(a.callout).toEqual({ x: 60, y: 60 });
    expect(a.rect.x).toBeCloseTo(box.x);
    expect(a.rect.y).toBeCloseTo(box.y);
    expect(a.rect.w).toBeCloseTo(box.w);
    expect(a.rect.h).toBeCloseTo(box.h);
    // Drawn by us (the line follows the box), not kept as the other program's picture.
    expect(a.appearance).toBeUndefined();
  });

  it('moves its arrow along when another program moved it', async () => {
    const { doc, d } = await firstDict(await write(callout()));
    const r = nums(d, 'Rect');
    d.set(PDFName.of('Rect'), doc.context.obj([r[0] + 10, r[1] + 5, r[2] + 10, r[3] + 5]));
    const a = (await reimport(await doc.save())) as TextBoxAnnot;
    expect(a.rect.x).toBeCloseTo(box.x + 10);
    expect(a.callout!.x).toBeCloseTo(70);
    expect(a.callout!.y).toBeCloseTo(65);
  });

  it('a plain text box stays one', async () => {
    const { d } = await firstDict(await write(callout({ callout: undefined })));
    expect(d.lookup(PDFName.of('IT'))).toBeUndefined();
    expect(d.lookup(PDFName.of('CL'))).toBeUndefined();
  });
});
