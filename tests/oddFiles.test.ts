/**
 * Unusual but valid files, made by hand to find limits the fuzz test's damage does not reach:
 * each one broke saving, editing or a pane.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { PDFCrossRefStream, PDFDocument, PDFHexString, PDFRef, PDFString } from '@cantoo/pdf-lib';
import { decodePdfText } from '../src/lib/pdfLibParser';
import { readOutline } from '../src/lib/outline';
import * as ops from '../src/lib/pdfOps';
import { buildFileForSave } from '../src/store/commands';
import { editingChecked } from '../src/store/store';
import type { Annotation } from '../src/lib/types';
import { makeDoc, nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

await nodePdfjs();


/** A file of numbered objects (1 catalog, 2 pages root, …) with a correct cross-reference table. */
function build(objects: string[]): Uint8Array {
  let out = '%PDF-1.7\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe('unusual files', () => {
  it('keeps the page of a page tree nested deeper than 64 levels', async () => {
    // Valid, and pdf.js shows it; but Save counted pages below 64 levels as removed and cut
    // their reference out of the tree, so the saved file no longer opened.
    const depth = 100;
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>'];
    for (let i = 0; i < depth; i++) {
      const n = i + 2;
      const kid = i < depth - 1 ? n + 1 : depth + 2;
      objs.push(`<< /Type /Pages /Kids [${kid} 0 R] /Count 1${i ? ` /Parent ${n - 1} 0 R` : ''} >>`);
    }
    objs.push(`<< /Type /Page /Parent ${depth + 1} 0 R /MediaBox [0 0 300 300] >>`);
    await openFresh(build(objs), 'deep.pdf');
    await editingChecked(S());
    expect(S().editable).toBe(true);
    S().addAnnotation(0, rectAnnot('on the deep page'));
    const saved = await buildFileForSave();
    await openFresh(saved, 'saved.pdf');
    expect(S().pdf!.numPages).toBe(1);
    expect(S().editable).toBe(true);
  });

  it('saves and reopens a pen drawing of 200,000 points', async () => {
    // Save overflowed the stack working out the drawing's bounds (Math.min(...points)); once
    // saved, reading the comment's stored data overflowed it too, and no comment of the file
    // could be edited any more.
    const points = Array.from({ length: 200_000 }, (_, i) => ({ x: 20 + (i % 500), y: 20 + ((i * 7) % 700) }));
    const ink: Annotation = { id: 'ink-1', type: 'ink', paths: [points], width: 1, color: '#0000ff', opacity: 1, author: 'Test', createdAt: Date.UTC(2026, 0, 2) };
    const saved = await ops.exportWithAnnotations(await makeDoc(1), [[ink, rectAnnot('next to it')]]);
    const { annotations } = await ops.importForEditing(saved);
    expect(annotations[0].map((a) => a.type).sort()).toEqual(['ink', 'rect']);
    const back = annotations[0].find((a) => a.type === 'ink') as Extract<Annotation, { type: 'ink' }>;
    expect(back.paths[0]).toHaveLength(200_000);
  });

  it('decodes long text strings as pdf-lib does short ones', () => {
    const long = `Grüße ${'ä€😀'.repeat(40_000)} x`;
    expect(PDFHexString.fromText(long).decodeText()).toBe(long);
    // A surrogate pair across the point where the text is cut into pieces stays one character.
    for (const pad of ['', 'a']) {
      const s = pad + '😀'.repeat(10_000);
      expect(decodePdfText(PDFHexString.fromText(s).asBytes())).toBe(s);
    }
    // Little-endian UTF-16 (wrong, but found in files) and PDFDocEncoding.
    const le = new Uint8Array([0xff, 0xfe, ...Array.from({ length: 30_000 }, () => [0x41, 0x00]).flat()]);
    expect(decodePdfText(le)).toBe('A'.repeat(30_000));
    const plain = 'plain '.repeat(50_000);
    expect(PDFString.of(plain).decodeText()).toBe(plain);
  });

  it('shows bookmarks nested thousands of levels deep, to a limit', async () => {
    // Reading them recursed once per level and overflowed the stack: the Bookmarks pane stayed empty.
    const depth = 5000;
    const objs = ['<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>', '<< /Type /Outlines /First 5 0 R /Last 5 0 R >>'];
    for (let i = 0; i < depth; i++) {
      const n = i + 5;
      objs.push(`<< /Title (Level ${i}) /Parent ${i ? n - 1 : 4} 0 R /Dest [3 0 R /Fit]${i < depth - 1 ? ` /First ${n + 1} 0 R /Last ${n + 1} 0 R` : ''} >>`);
    }
    let levels = 0;
    for (let nodes = await readOutline(build(objs)); nodes.length; nodes = nodes[0].children) levels++;
    expect(levels).toBeGreaterThanOrEqual(100);
    expect(levels).toBeLessThan(depth);
  });

  it('writes the cross-reference data of 100,000 objects quickly', async () => {
    // pdf-lib searched all entries made so far for each new one: 26 s to save such a file.
    const doc = await PDFDocument.create();
    const xref = PDFCrossRefStream.create(doc.context.obj({}), false);
    const t0 = Date.now();
    for (let i = 1; i <= 100_000; i++) xref.addCompressedEntry(PDFRef.of(i), PDFRef.of(200_000), i % 50);
    // Out of order still goes to its place.
    xref.addUncompressedEntry(PDFRef.of(0), 0);
    expect(Date.now() - t0).toBeLessThan(2000);
    const entries = (xref as unknown as { entries: { ref: PDFRef }[] }).entries;
    expect(entries[0].ref.objectNumber).toBe(0);
    expect(entries.every((e, i) => !i || entries[i - 1].ref.objectNumber <= e.ref.objectNumber)).toBe(true);
  });
});
