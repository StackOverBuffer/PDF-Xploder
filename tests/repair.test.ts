import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { describeRepair, repairPdf } from '../src/lib/repair';
import { ALL_PERMISSIONS, encrypt } from '../src/lib/security';

const enc = new TextEncoder();
const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** A three-page document with a line of text on each page. */
async function sample(objectStreams = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const [i, size] of ([[300, 400], [500, 200], [400, 400]] as const).entries()) {
    const page = doc.addPage([...size]);
    page.drawText(`Page ${i + 1} text`, { x: 20, y: 50, size: 14, font });
  }
  doc.setTitle('Repair sample');
  return doc.save({ useObjectStreams: objectStreams });
}

/** Page count and the text of every page, as pdf.js reads them. */
async function readWithPdfJs(bytes: Uint8Array, password?: string): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: bytes.slice(), password, verbosity: 0, standardFontDataUrl: `${resolve('node_modules/pdfjs-dist/standard_fonts')}/` }).promise;
  const out: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const tc = await (await pdf.getPage(i)).getTextContent();
    out.push(tc.items.map((it) => ('str' in it ? it.str : '')).join(''));
  }
  await pdf.loadingTask?.destroy?.();
  return out;
}

const TEXTS = ['Page 1 text', 'Page 2 text', 'Page 3 text'];

/** The repaired file is sound: pdf-lib reads it strictly, its index is right, pdf.js shows every page. */
async function expectSound(bytes: Uint8Array, texts = TEXTS) {
  const doc = await PDFDocument.load(bytes, { throwOnInvalidObject: true });
  expect(doc.getPageCount()).toBe(texts.length);
  doc.getPages().forEach((p) => p.getSize());
  const again = await repairPdf(bytes);
  expect(again.report.damaged, JSON.stringify(again.report)).toBe(false);
  expect(await readWithPdfJs(bytes)).toEqual(texts);
}

describe('repairPdf', () => {
  it('leaves an intact file alone (no damage found)', async () => {
    for (const objectStreams of [false, true]) {
      const { report } = await repairPdf(await sample(objectStreams));
      expect(report.damaged, JSON.stringify(report)).toBe(false);
      expect(report.pages).toBe(3);
      expect(describeRepair(report)).toEqual([]);
    }
  });

  it('rebuilds an index whose offsets are wrong (bytes inserted in the middle)', async () => {
    const s = latin1(await sample());
    const at = s.indexOf('4 0 obj');
    const damaged = bytesOf(s.slice(0, at) + '% a comment some tool added\n'.repeat(3) + s.slice(at));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.damaged).toBe(true);
    expect(report.xrefBroken).toBe(true);
    expect(report.objectsLost).toBe(0);
    await expectSound(bytes);
  });

  it('counts the index entries that point to the wrong place', async () => {
    const s = latin1(await sample());
    const at = s.indexOf('4 0 obj');
    const junk = '% added\n';
    // The index itself is still found (startxref moved along), but every object after the junk is off.
    let damaged = s.slice(0, at) + junk + s.slice(at);
    damaged = damaged.replace(/startxref\s+(\d+)/, (_, n) => `startxref\n${Number(n) + junk.length}`);
    const { bytes, report } = await repairPdf(bytesOf(damaged));
    expect(report.xrefBroken).toBe(true);
    expect(report.xrefEntriesWrong).toBeGreaterThan(3);
    expect(describeRepair(report)[0]).toMatch(/^The index pointed to the wrong place for \d+ object\(s\)/);
    await expectSound(bytes);
  });

  it('rebuilds a file whose index and trailer are gone', async () => {
    const s = latin1(await sample());
    const damaged = bytesOf(s.slice(0, s.lastIndexOf('\nxref')));
    const { bytes, report } = await repairPdf(damaged);
    expect(report).toMatchObject({ damaged: true, xrefBroken: true, trailerMissing: true, truncated: true, catalogRebuilt: false, pages: 3 });
    await expectSound(bytes);
  });

  it('removes junk before the header', async () => {
    const damaged = new Uint8Array([...enc.encode('HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\n\r\n'), ...(await sample())]);
    const { bytes, report } = await repairPdf(damaged);
    expect(report.junkBeforeHeader).toBe(50);
    expect(latin1(bytes.subarray(0, 5))).toBe('%PDF-');
    await expectSound(bytes);
  });

  it('corrects wrong stream lengths', async () => {
    const s = latin1(await sample());
    // The first content stream claims to be 7 bytes longer than it is.
    const damaged = bytesOf(s.replace(/\/Length (\d+)/, (_, n) => `/Length ${Number(n) + 7}`));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.streamLengthsFixed).toBe(1);
    expect(report.damaged).toBe(true);
    await expectSound(bytes);
  });

  it('keeps what is left of a file cut off in the middle of a stream', async () => {
    const doc = await PDFDocument.load(await sample());
    // A last page whose content stream gets cut.
    const page = doc.addPage([200, 200]);
    page.drawText('Fourth page with a longer line of text', { x: 10, y: 100, size: 9 });
    const s = latin1(await doc.save({ useObjectStreams: false }));
    // Cut inside the last stream that holds the new text.
    const cut = s.lastIndexOf('stream\n') + 40;
    const { bytes, report } = await repairPdf(bytesOf(s.slice(0, cut)));
    expect(report.truncated).toBe(true);
    expect(report.damaged).toBe(true);
    expect(report.pages).toBeGreaterThanOrEqual(3);
    const pdf = await PDFDocument.load(bytes, { throwOnInvalidObject: true });
    expect(pdf.getPageCount()).toBe(report.pages);
    expect((await readWithPdfJs(bytes)).slice(0, 3)).toEqual(TEXTS);
  });

  it('unpacks object streams when the cross-reference stream is damaged', async () => {
    const s = latin1(await sample(true));
    // startxref points nowhere.
    const damaged = bytesOf(s.replace(/startxref\s+\d+/, 'startxref\n99999999'));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.xrefBroken).toBe(true);
    expect(report.fromObjectStreams).toBeGreaterThan(0);
    expect(report.objectsLost).toBe(0);
    expect(latin1(bytes)).not.toContain('/ObjStm');
    await expectSound(bytes);
  });

  it('rebuilds a destroyed catalog from the pages it finds', async () => {
    const s = latin1(await sample());
    const m = /(\d+) 0 obj\s*<<\s*\/Type \/Catalog[\s\S]*?endobj/.exec(s)!;
    // The catalog is overwritten with junk of the same length (the index still fits).
    const damaged = bytesOf(s.slice(0, m.index) + '#'.repeat(m[0].length) + s.slice(m.index + m[0].length));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.catalogRebuilt).toBe(true);
    expect(report.pages).toBe(3);
    expect(describeRepair(report).join(' ')).toContain('catalog');
    await expectSound(bytes);
  });

  it('rebuilds a page tree that was lost', async () => {
    const s = latin1(await sample());
    const m = /(\d+) 0 obj\s*<<\s*\/Type \/Pages[\s\S]*?endobj/.exec(s)!;
    const damaged = bytesOf(s.slice(0, m.index) + ' '.repeat(m[0].length) + s.slice(m.index + m[0].length));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.pageTreeRebuilt).toBe(true);
    await expectSound(bytes);
  });

  it('leaves out an object it cannot read and reports it', async () => {
    const s = latin1(await sample());
    // The info dictionary's header survives, its body is garbage.
    const at = s.indexOf('/Title');
    const damaged = bytesOf(s.slice(0, at) + ')))]]]>>>' + s.slice(at + 9));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.damaged).toBe(true);
    await expectSound(bytes);
  });

  it('keeps an encrypted file encrypted with the same password', async () => {
    const doc = await PDFDocument.load(await sample());
    doc.encrypt({ userPassword: 'secret', ownerPassword: 'owner', algorithm: 'AES-256' } as Parameters<PDFDocument['encrypt']>[0]);
    const s = latin1(await doc.save({ useObjectStreams: false }));
    const at = s.indexOf(' 0 obj', 200);
    const lineStart = s.lastIndexOf('\n', at) + 1;
    const damaged = bytesOf(s.slice(0, lineStart) + '%junk\n'.repeat(5) + s.slice(lineStart));
    const { bytes, report } = await repairPdf(damaged);
    expect(report.xrefBroken).toBe(true);
    expect(latin1(bytes)).toContain('/Encrypt');
    expect(await readWithPdfJs(bytes, 'secret')).toEqual(TEXTS);
  });

  it('cannot unpack the object streams of an encrypted file, but sees when it is intact', async () => {
    const locked = await encrypt(await sample(), { userPassword: 'secret', ownerPassword: 'owner', permissions: ALL_PERMISSIONS, algorithm: 'AES-256' });
    expect(latin1(locked)).toContain('/ObjStm');
    const intact = await repairPdf(locked);
    expect(intact.report.damaged).toBe(false);
    expect(intact.bytes).toBe(locked);
    const shifted = new Uint8Array([...enc.encode('junk\n'), ...locked]);
    await expect(repairPdf(shifted)).rejects.toThrow('Open it with its password first.');
  });

  it('gives up with a clear message when there are no pages at all', async () => {
    await expect(repairPdf(enc.encode('%PDF-1.7\nthis is not a pdf\n'))).rejects.toThrow('No pages could be recovered from this file.');
  });

  it('describes the findings in sentences', () => {
    const lines = describeRepair({
      damaged: true, junkBeforeHeader: 12, headerMissing: false, xrefBroken: true, xrefEntriesWrong: 4, trailerMissing: false, truncated: true,
      objects: 20, fromObjectStreams: 0, streamLengthsFixed: 2, truncatedStreams: 1, objectsLost: 1, missingObjects: 0, catalogRebuilt: false,
      pageTreeRebuilt: false, pages: 3,
    });
    expect(lines).toEqual([
      '12 bytes of junk before the PDF header were removed.',
      'The file was cut off before its end.',
      'The index pointed to the wrong place for 4 object(s): it has been rebuilt.',
      '2 stream length(s) corrected.',
      '1 stream(s) cut off: the data that was there is kept.',
      '1 object(s) could not be read and were left out.',
    ]);
  });
});
