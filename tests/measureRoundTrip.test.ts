import { expect, it } from 'vitest';
import { PDFDict, PDFDocument, PDFHexString, PDFName } from '@cantoo/pdf-lib';
import { importAnnotations, writeNativeAnnotation } from '../src/lib/annotIO';
import { drawContext } from '../src/lib/pdfOps';
import { paperScale } from '../src/lib/measure';
import type { Annotation, PageGeom } from '../src/lib/types';

const g: PageGeom = { view: [0, 0, 300, 200], rotation: 0 };
const line = (over: Partial<Annotation> = {}): Annotation => ({
  id: 'm1', type: 'line', p1: { x: 10, y: 10 }, p2: { x: 110, y: 10 }, width: 1, color: '#e53935',
  opacity: 1, author: 'A', createdAt: 0, measure: { kind: 'distance', scale: paperScale(1, 'mm') }, ...over,
} as Annotation);

/** Write the annotation into a fresh one-page file and return the file's bytes. */
async function write(a: Annotation): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([300, 200]);
  await writeNativeAnnotation(await drawContext(doc), doc.getPages()[0], g, a);
  return doc.save();
}

const contentsOf = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  const d = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as PDFDict;
  return (d.lookup(PDFName.of('Contents')) as PDFHexString).decodeText();
};

const reimport = async (bytes: Uint8Array) => (await importAnnotations(await PDFDocument.load(bytes), [g], () => 'x')).annotations[0][0];

it('does not repeat a measurement\'s value in its comment on every save', async () => {
  let a = line();
  const first = await contentsOf(await write(a));
  for (let i = 0; i < 3; i++) a = await reimport(await write(a));
  expect(a.comment).toBeUndefined();
  expect(await contentsOf(await write(a))).toBe(first);
});

it('keeps a measurement\'s own comment, without its value, through saves', async () => {
  let a = line({ comment: 'Wall to door' });
  for (let i = 0; i < 3; i++) a = await reimport(await write(a));
  expect(a.comment).toBe('Wall to door');
  expect((await contentsOf(await write(a))).split('\n')).toHaveLength(2);
});

it('drops the value line another program wrote into a measurement\'s comment', async () => {
  const doc = await PDFDocument.load(await write(line()));
  const d = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as PDFDict;
  // As another viewer leaves it: no private model, only the standard keys.
  for (const k of d.keys()) if (k.asString().startsWith('/AwesomePDF')) d.delete(k);
  const a = await reimport(await doc.save());
  expect(a.comment).toBeUndefined();
});
