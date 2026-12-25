/**
 * Damaged files found by the fuzz test (scripts/fuzz/): each was a crash, a hang or a save
 * that broke the file. Also checks that the fuzz test's damage is reproducible.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { loadForEdit } from '../src/lib/pageTree';
import * as ops from '../src/lib/pdfOps';
import { inspectEncryption } from '../src/lib/security';
import { buildFileForSave } from '../src/store/commands';
import { editingChecked } from '../src/store/store';
import { damage, mutations } from '../scripts/fuzz/mutate';
import { makeSeeds } from '../scripts/fuzz/seeds';
import { makeDoc, nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

await nodePdfjs();

const N = PDFName.of;
const enc = new TextEncoder();
const concat = (a: Uint8Array, b: Uint8Array) => new Uint8Array([...a, ...b]);

describe('damaged files', () => {
  it('reads a file cut off in a long run of digits quickly', async () => {
    // Cut off in a signature's hex string: pdf-lib looked for the next object at every digit,
    // reading the rest of the run each time (seconds for this, minutes for real signatures).
    const bytes = concat(await makeDoc(1), enc.encode(`\n9 0 obj\n<< /Contents <${'0'.repeat(60_000)}`));
    const t0 = Date.now();
    expect((await loadForEdit(bytes)).getPageCount()).toBe(1);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('opens a file whose cross-reference stream promises absurdly many objects', async () => {
    // Fuzz seed 440, encrypted-aes256 case 250: pdf-lib made an entry for each of the
    // 99999999999999999999 objects of /Index, reading past the stream's end, until the heap ran out.
    const text = Buffer.from(await makeDoc(2)).toString('latin1');
    expect(text).toContain('/Index [ 0 11 ]');
    const bytes = new Uint8Array(Buffer.from(text.replace('/Index [ 0 11 ]', '/Index [ 0 99999999999999999999 ]'), 'latin1'));
    const t0 = Date.now();
    expect((await loadForEdit(bytes)).getPageCount()).toBe(2);
    expect(Date.now() - t0).toBeLessThan(3000);

    await openFresh(bytes, 'index.pdf');
    await editingChecked(S());
    expect(S().editable).toBe(true);
    S().addAnnotation(0, rectAnnot('after the absurd index'));
    expect((await PDFDocument.load(await buildFileForSave())).getPageCount()).toBe(2);
  });

  it('opens a file with an unreadable page, read-only, with its other pages', async () => {
    // A /Kids entry that is not a page: pdf.js cannot read that page, pdf-lib skipped it and
    // wrote it back into the saved file, which pdf.js then refused entirely.
    const doc = await PDFDocument.load(await makeDoc(3));
    const tree = doc.catalog.lookup(N('Pages'), PDFDict);
    tree.lookup(N('Kids'), PDFArray).push(doc.context.register(PDFNumber.of(7)));
    tree.set(N('Count'), PDFNumber.of(4));
    const bytes = await doc.save({ useObjectStreams: false });

    await openFresh(bytes, 'kid.pdf');
    await editingChecked(S());
    expect(S().pdf!.numPages).toBe(4);
    expect(S().geoms.map((g) => g.view[2])).toEqual([200, 201, 202, 202]);
    // The editor sees three pages where the viewer shows four: edits would land on the wrong pages.
    expect(S().editable).toBe(false);
    // The editor's own copy leaves the broken entry out.
    expect((await loadForEdit(bytes)).catalog.lookup(N('Pages'), PDFDict).lookup(N('Kids'), PDFArray).size()).toBe(3);
  });

  it('adds a comment to a page whose resources are not a dictionary', async () => {
    // pdf.js reads them as empty; pdf-lib failed with "Expected instance of PDFDict" (pdf.js's issue15150.pdf).
    const doc = await PDFDocument.load(await makeDoc(1));
    doc.getPage(0).node.set(N('Resources'), doc.context.register(doc.context.stream('not resources')));
    const out = await ops.exportWithAnnotations(await doc.save(), [[rectAnnot('on broken resources')]]);
    expect((await PDFDocument.load(out)).getPage(0).node.Annots()!.size()).toBeGreaterThan(0);
    // The same for fonts that are not a dictionary.
    const doc2 = await PDFDocument.load(await makeDoc(1));
    doc2.getPage(0).node.Resources()!.set(N('Font'), PDFHexString.fromText('not fonts'));
    const out2 = await ops.exportWithAnnotations(await doc2.save(), [[rectAnnot('on broken fonts')]]);
    expect((await PDFDocument.load(out2)).getPage(0).node.Annots()!.size()).toBeGreaterThan(0);
  });

  it('opens a file whose /Encrypt entry is damaged read-only', async () => {
    const doc = await PDFDocument.load(await makeDoc(1));
    doc.context.trailerInfo.Encrypt = doc.context.register(PDFNumber.of(1));
    const bytes = await doc.save({ useObjectStreams: false });
    expect((await inspectEncryption(bytes)).encrypted).toBe(true);
    await openFresh(bytes, 'encrypt.pdf');
    expect(S().editable).toBe(false);
  });

  it('reads a comment whose saved model is damaged from its standard keys', async () => {
    const saved = await ops.exportWithAnnotations(await makeDoc(1), [[rectAnnot('damaged')]]);
    const doc = await PDFDocument.load(saved);
    const annot = doc.getPage(0).node.Annots()!.lookup(0, PDFDict);
    const model = annot.lookup(N('AwesomePDF'), PDFHexString).decodeText();
    // One flipped bit: "type" became "4ype".
    annot.set(N('AwesomePDF'), PDFHexString.fromText(model.replace('"type"', '"4ype"')));
    const bytes = await doc.save();

    const { annotations } = await ops.importForEditing(bytes);
    expect(annotations[0]).toEqual([expect.objectContaining({ type: 'rect', comment: 'damaged' })]);
    // Saving it again works (it failed with "Cannot read properties of undefined").
    await openFresh(bytes, 'model.pdf');
    S().addAnnotation(0, rectAnnot('new'));
    const out = await PDFDocument.load(await buildFileForSave());
    const squares = out.getPage(0).node.Annots()!.asArray().filter((ref) => out.context.lookup(ref, PDFDict).get(N('Subtype')) === N('Square'));
    expect(squares).toHaveLength(2);
  });
});

describe('fuzz damage', () => {
  it('is the same for the same seed', async () => {
    const bytes = await makeDoc(2);
    for (let seed = 0; seed < 20; seed++) expect(damage(bytes, seed)).toEqual(damage(bytes, seed));
    expect(damage(bytes, 1).bytes).not.toEqual(damage(bytes, 2).bytes);
  });

  it('applies every kind of damage', async () => {
    // The fuzz test's seed with a cross-reference table, comments, a form and an image.
    const { bytes } = (await makeSeeds()).find((s) => s.name === 'rich-xref-table')!;
    for (const m of mutations) {
      // (A damage can happen to write what was there: one of a few seeds changes the file.)
      const changed = Array.from({ length: 8 }, (_, seed) => damage(bytes, seed, m.name)).some((d) => d.applied.length && Buffer.compare(d.bytes, bytes) !== 0);
      expect(changed, m.name).toBe(true);
    }
    expect(damage(new Uint8Array(), 1).bytes).toBeInstanceOf(Uint8Array);
  });
});
