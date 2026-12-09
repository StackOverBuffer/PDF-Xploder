/**
 * The Organize tab's commands through the store: the pages they produce, which comments
 * travel with which page, what gets downloaded, and the messages for nothing to do.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
const downloads = vi.hoisted(() => [] as { name: string; data: Uint8Array | Blob; type?: string }[]);
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (data: Uint8Array | Blob, name: string, type?: string) => void downloads.push({ name, data, type }),
}));

import { PDFDocument } from '@cantoo/pdf-lib';
import { tr } from '../src/lib/i18n';
import { useStore } from '../src/store/store';
import * as o from '../src/store/organizeCommands';
import { lastMessage, makeDoc, nodePdfjs, openFresh, order, rectAnnot, S, tagsByPage, widths } from './storeHarness';

await nodePdfjs();

/** Four pages (widths 200–203), a comment on pages 1 and 3. */
async function fourPages() {
  await openFresh(await makeDoc(4));
  S().addAnnotation(0, rectAnnot('on-0'));
  S().addAnnotation(2, rectAnnot('on-2'));
  useStore.setState({ past: [], future: [] });
}

/** A file whose pages are 500, 501, … wide. */
async function otherDoc(n: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) doc.addPage([500 + i, 300]);
  return doc.save();
}

const zipCount = (z: Uint8Array) => new DataView(z.buffer, z.byteOffset + z.length - 22).getUint16(10, true);
const zipNames = (z: Uint8Array) => {
  const names: string[] = [];
  const dec = new TextDecoder();
  for (let i = 0; i + 46 < z.length; i++) {
    if (z[i] === 0x50 && z[i + 1] === 0x4b && z[i + 2] === 1 && z[i + 3] === 2) {
      const v = new DataView(z.buffer, z.byteOffset + i);
      names.push(dec.decode(z.subarray(i + 46, i + 46 + v.getUint16(28, true))));
    }
  }
  return names;
};

beforeEach(() => {
  downloads.length = 0;
});

describe('inserting', () => {
  it('inserts blank pages, selects them and goes to the first', async () => {
    await fourPages();
    await o.insertBlankPages(2, 2, [100, 150]);
    expect(await widths(S().bytes!)).toEqual([200, 201, 100, 100, 202, 203]);
    expect(S().selectedPages).toEqual([2, 3]);
    expect(S().currentPage).toBe(2);
    expect(tagsByPage()).toEqual([['on-0'], [], [], [], ['on-2'], []]);
    await o.insertBlankPages(0, 0);
    expect(S().pageIds).toHaveLength(6);
  });

  it('inserts chosen pages of another file', async () => {
    await fourPages();
    await o.insertPagesFromFile(await otherDoc(3), [2, 0], 1);
    expect(await widths(S().bytes!)).toEqual([200, 502, 500, 201, 202, 203]);
    expect(S().selectedPages).toEqual([1, 2]);
    expect(tagsByPage()).toEqual([['on-0'], [], [], [], ['on-2'], []]);
  });

  it('says so, and changes nothing, when no pages match', async () => {
    await fourPages();
    const before = S().bytes;
    await o.insertPagesFromFile(await otherDoc(1), [], 0);
    await o.rotatePageList([], 90);
    await o.deletePageList([]);
    await o.extractPageList([], { separate: false, deleteAfter: false });
    expect(S().bytes).toBe(before);
    expect(lastMessage()).toMatchObject({ kind: 'error', msg: tr('No pages match.') });
  });

  it('interleaves with a back-to-front scan of the back sides', async () => {
    await fourPages();
    await o.interleaveWithFile(await otherDoc(3), { first: 'current', reverseOther: true });
    expect(await widths(S().bytes!)).toEqual([200, 502, 201, 501, 202, 500, 203]);
    expect(tagsByPage()).toEqual([['on-0'], [], [], [], ['on-2'], [], []]);
    expect(S().currentPage).toBe(0);
  });
});

describe('rearranging', () => {
  it('duplicates a block of pages after the last one, collated, with copies of the comments', async () => {
    await fourPages();
    await o.duplicatePageList([0, 2], 2, 'after', true);
    expect(await order()).toEqual([0, 1, 2, 0, 2, 0, 2, 3]);
    expect(tagsByPage()).toEqual([['on-0'], [], ['on-2'], ['on-0'], ['on-2'], ['on-0'], ['on-2'], []]);
    // Every page keeps a distinct id, and every comment copy a distinct id.
    expect(new Set(S().pageIds).size).toBe(8);
    const ids = Object.values(S().annotations).flat().map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The first use of a page keeps its id.
    await S().undo();
    expect(await order()).toEqual([0, 1, 2, 3]);
  });

  it('swaps two groups of pages, and explains groups that overlap', async () => {
    await fourPages();
    await o.swapPageGroups([0], [2, 3]);
    expect(await order()).toEqual([2, 3, 1, 0]);
    expect(tagsByPage()).toEqual([['on-2'], [], [], ['on-0']]);
    const before = S().bytes;
    await o.swapPageGroups([0, 1], [1]);
    expect(S().bytes).toBe(before);
    expect(lastMessage()).toMatchObject({ kind: 'error', msg: tr('The page groups to swap overlap.') });
  });

  it('reverses only the chosen pages, or all of them for fewer than two', async () => {
    await fourPages();
    await o.reversePages([1, 2, 3]);
    expect(await order()).toEqual([0, 3, 2, 1]);
    await o.reversePages([]);
    expect(await order()).toEqual([1, 2, 3, 0]);
  });

  it('replaces pages with pages of another file, dropping the replaced pages’ comments', async () => {
    await fourPages();
    await o.replacePageList([2], await otherDoc(2), [1, 0]);
    expect(await widths(S().bytes!)).toEqual([200, 201, 501, 500, 203]);
    expect(tagsByPage()).toEqual([['on-0'], [], [], [], []]);
  });

  it('rotates the listed pages', async () => {
    await fourPages();
    await o.rotatePageList([0, 3], 180);
    expect((await PDFDocument.load(S().bytes!)).getPages().map((p) => p.getRotation().angle)).toEqual([180, 0, 0, 180]);
  });
});

describe('cleaning up', () => {
  it('deletes blank pages, names them, and offers Undo', async () => {
    const doc = await PDFDocument.load(await makeDoc(3));
    doc.insertPage(1, [300, 300]);
    doc.addPage([300, 300]);
    await openFresh(await doc.save());
    await o.deleteBlankPages();
    expect(await widths(S().bytes!)).toEqual([200, 201, 202]);
    const msg = lastMessage();
    expect(msg?.undo).toBeTruthy();
    expect(msg?.msg).toContain('2, 5');
    await o.deleteBlankPages();
    expect(lastMessage()?.msg).toBe(tr('There are no blank pages.'));
  });

  it('refuses to delete blank pages when every page is blank', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    await openFresh(await doc.save());
    await o.deleteBlankPages();
    expect(S().pageIds).toHaveLength(2);
    expect(lastMessage()).toMatchObject({ kind: 'error', msg: tr('A document must keep at least one page.') });
  });

  it('finds identical pages and deletes all but the first of each group', async () => {
    await openFresh(await makeDoc(2));
    // Pages 1 and 3 are the same page, 2 and 4 too.
    await o.duplicatePageList([0, 1], 1, 'end', true);
    expect(await order()).toEqual([0, 1, 0, 1]);
    const groups = await o.findDuplicates(false);
    expect(groups).toEqual([
      [0, 2],
      [1, 3],
    ]);
    await o.deleteDuplicates(groups!);
    expect(await order()).toEqual([0, 1]);
    await o.deleteDuplicates([[0], [1]]); // nothing extra: no change, no undo point
    expect(S().pageIds).toHaveLength(2);
  });
});

describe('writing pages out', () => {
  it('extracts pages into one file named after the ranges', async () => {
    await fourPages();
    await o.extractPageList([0, 2, 3], { separate: false, deleteAfter: false });
    expect(downloads.map((d) => d.name)).toEqual(['doc-p1_3-4.pdf']);
    expect(await widths(downloads[0].data as Uint8Array)).toEqual([200, 202, 203]);
    expect(S().pageIds).toHaveLength(4);
  });

  it('extracts pages one file each, as a ZIP, and removes them after', async () => {
    await fourPages();
    const keep = S().pageIds[1];
    await o.extractPageList([0, 2, 3], { separate: true, deleteAfter: true });
    expect(downloads[0]).toMatchObject({ name: 'doc-pages.zip', type: 'application/zip' });
    expect(zipNames(downloads[0].data as Uint8Array)).toEqual(['doc-p1.pdf', 'doc-p3.pdf', 'doc-p4.pdf']);
    expect(S().pageIds).toEqual([keep]);
  });

  it('refuses to extract-and-delete every page', async () => {
    await fourPages();
    await o.extractPageList([0, 1, 2, 3], { separate: false, deleteAfter: true });
    expect(downloads).toHaveLength(0);
    expect(S().pageIds).toHaveLength(4);
  });

  it('splits by ranges, numbering the parts with leading zeros past nine', async () => {
    await fourPages();
    await o.splitDocument({ kind: 'ranges', groups: [[0, 1], [2], [3]] });
    const z = downloads[0].data as Uint8Array;
    expect(zipCount(z)).toBe(3);
    expect(zipNames(z)).toEqual(['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf']);
    const twelve = await makeDoc(12);
    await openFresh(twelve, 'long.pdf');
    await o.splitDocument({ kind: 'pages', every: 1 });
    expect(zipNames(downloads[1].data as Uint8Array).slice(0, 2)).toEqual(['long-01.pdf', 'long-02.pdf']);
    expect(lastMessage()?.msg).toContain('12');
  });

  it('splits by bookmarks, naming each part after its bookmark without characters file names cannot hold', async () => {
    const { addBookmark } = await import('../src/lib/navigation');
    let bytes = await makeDoc(4);
    bytes = await addBookmark(bytes, 'Intro a/b?', 0);
    bytes = await addBookmark(bytes, 'Results', 2);
    await openFresh(bytes, 'report.pdf');
    await o.splitDocument({ kind: 'bookmarks' });
    expect(zipNames(downloads[0].data as Uint8Array)).toEqual(['report-1 Intro a b.pdf', 'report-2 Results.pdf']);
  });
});

describe('marks and labels', () => {
  it('asks for header/footer text before adding one', async () => {
    await fourPages();
    const before = S().bytes;
    await o.addHeadersFooters({ texts: { 'top-left': '  ' }, fontSize: 10, color: '#000000', margin: 20, startNumber: 1, pages: 'all' });
    expect(S().bytes).toBe(before);
    expect(lastMessage()).toMatchObject({ kind: 'error', msg: tr('Enter the text for at least one position.') });
  });

  it('says when there are no marks to remove', async () => {
    await fourPages();
    await o.removeMarks(['Watermark']);
    expect(lastMessage()?.msg).toBe(o.trf('There are no {what} to remove.', { what: tr('watermarks') }));
  });

  it('writes page labels and reads them back', async () => {
    await fourPages();
    const ranges = [
      { start: 0, style: 'r' as const, prefix: '', first: 1 },
      { start: 2, style: 'D' as const, prefix: 'A-', first: 1 },
    ];
    await o.setPageLabels(ranges);
    expect(await o.readPageLabels()).toEqual(ranges);
  });
});
