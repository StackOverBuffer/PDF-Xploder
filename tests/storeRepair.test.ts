/**
 * File › Repair through the store: a file the viewer cannot open is repaired on opening, a
 * read-only damaged file becomes editable, an editable one keeps its comments, and an intact
 * one is left alone.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { repairDocument } from '../src/store/repairCommands';
import { lastMessage, makeDoc, nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

await nodePdfjs();

const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const plain = async (n: number) => (await PDFDocument.load(await makeDoc(n))).save({ useObjectStreams: false });

describe('repair in the app', () => {
  it('repairs a cut-off file while opening it', async () => {
    const s = latin1(await plain(3));
    // Cut just before the index: pdf.js gives up on such a file.
    await openFresh(bytesOf(s.slice(0, s.lastIndexOf('\nxref'))));
    expect(S().geoms).toHaveLength(3);
    expect(S().editable).toBe(true);
    expect(S().dirty).toBe(true);
    expect(lastMessage()?.msg).toContain('This file was damaged and has been repaired: 3 page(s) recovered.');
  });

  it('makes a read-only damaged file editable', async () => {
    // With a comment on a page, so opening hands the file to pdf-lib.
    const doc = await PDFDocument.load(await makeDoc(2));
    const page = doc.getPage(0);
    page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 60, 60], C: [1, 0, 0] })]));
    const s = latin1(await doc.save({ useObjectStreams: false }));
    // No header: pdf.js shows the file, pdf-lib refuses it.
    await openFresh(bytesOf(s.replace(/^%PDF-\d\.\d/, '')));
    expect(S().editable).toBe(false);
    expect(S().toasts.map((t) => t.msg)).toContain('This document is damaged: it is open read-only. File › Repair can rebuild it.');
    const outcome = await repairDocument();
    expect(outcome?.applied).toBe(true);
    expect(outcome?.report.headerMissing).toBe(true);
    expect(S().editable).toBe(true);
    expect(S().dirty).toBe(true);
    expect(S().geoms).toHaveLength(2);
    expect(latin1(S().originalBytes!.subarray(0, 5))).toBe('%PDF-');
    // The comment became editable with the repaired file.
    expect(Object.values(S().annotations).flat().map((a) => a.type)).toEqual(['rect']);
  });

  it('keeps the comments of an editable document, and the repair can be undone', async () => {
    const s = latin1(await plain(2));
    const at = s.indexOf('4 0 obj');
    const damaged = bytesOf(s.slice(0, at) + '%%%%%%%%%%\n' + s.slice(at));
    await openFresh(damaged);
    expect(S().editable).toBe(true);
    S().addAnnotation(0, rectAnnot('kept'));
    const before = S().bytes;
    const outcome = await repairDocument();
    expect(outcome).toMatchObject({ applied: true, report: { xrefBroken: true, pages: 2 } });
    expect(S().bytes).not.toBe(before);
    expect(Object.values(S().annotations).flat().map((a) => a.comment)).toEqual(['kept']);
    await S().undo();
    expect(S().bytes).toBe(before);
  });

  it('finds damage in the file as opened when the editor already rebuilt it', async () => {
    // A comment hands the file to the editor, which rewrites it: the working copy is intact,
    // but Save would write the damaged file back while nothing was edited.
    const doc = await PDFDocument.load(await makeDoc(2));
    doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 60, 60], C: [1, 0, 0] })]));
    const s = latin1(await doc.save({ useObjectStreams: false }));
    const at = s.indexOf('4 0 obj');
    await openFresh(bytesOf(s.slice(0, at) + '%%%%%%%%%%\n' + s.slice(at)));
    expect(S().editable).toBe(true);
    expect(S().bytes).not.toBe(S().originalBytes);
    expect(S().dirty).toBe(false);
    const outcome = await repairDocument();
    expect(outcome).toMatchObject({ applied: true, report: { xrefBroken: true, pages: 2 } });
    // Save now writes the rebuilt copy, not the damaged original.
    expect(S().dirty).toBe(true);
  });

  it('leaves an intact document alone', async () => {
    await openFresh(await makeDoc(2));
    const before = S().bytes;
    const outcome = await repairDocument();
    expect(outcome).toMatchObject({ applied: false, report: { damaged: false } });
    expect(S().bytes).toBe(before);
    expect(S().dirty).toBe(false);
  });
});
