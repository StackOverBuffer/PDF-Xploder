/**
 * Page commands through the store, as the thumbnails and the Organize tab run them: the
 * file changes, and the page ids, the comments on each page, the selection, the undo
 * history and the messages follow it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
const downloads = vi.hoisted(() => [] as { name: string; data: Uint8Array | Blob; type?: string }[]);
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (data: Uint8Array | Blob, name: string, type?: string) => void downloads.push({ name, data, type }),
}));

import { PDFDict, PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { ALL_PERMISSIONS } from '../src/lib/security';
import { tr } from '../src/lib/i18n';
import { useStore } from '../src/store/store';
import * as cmd from '../src/store/commands';
import { lastMessage, makeDoc, nodePdfjs, openFresh, order, rectAnnot, S, tagsByPage, widths } from './storeHarness';

await nodePdfjs();

const rotations = async (bytes = S().bytes!) => (await PDFDocument.load(bytes)).getPages().map((p) => p.getRotation().angle);

/** Four pages, a comment on pages 1 and 3. */
async function fourPages() {
  await openFresh(await makeDoc(4));
  S().addAnnotation(0, rectAnnot('on-0'));
  S().addAnnotation(2, rectAnnot('on-2'));
  useStore.setState({ past: [], future: [] });
}

beforeEach(() => {
  downloads.length = 0;
});

describe('which pages a command acts on', () => {
  it('takes the thumbnail selection in page order, else the current page', async () => {
    await fourPages();
    useStore.setState({ currentPage: 2, selectedPages: [] });
    expect(cmd.targetPages()).toEqual([2]);
    S().setSelectedPages([3, 0, 1]);
    expect(cmd.targetPages()).toEqual([0, 1, 3]);
  });
});

describe('page commands', () => {
  it('rotates only the given pages, and undo and redo restore each state', async () => {
    await fourPages();
    const ids = [...S().pageIds];
    await cmd.rotate(90, [1, 3]);
    expect(await rotations()).toEqual([0, 90, 0, 90]);
    expect(S().geoms.map((g) => g.rotation)).toEqual([0, 90, 0, 90]);
    expect(S().pageIds).toEqual(ids);
    expect(S().dirty).toBe(true);
    await cmd.rotate(-90, [3]);
    expect(await rotations()).toEqual([0, 90, 0, 0]);

    await S().undo();
    expect(await rotations()).toEqual([0, 90, 0, 90]);
    await S().undo();
    expect(await rotations()).toEqual([0, 0, 0, 0]);
    expect(S().past).toHaveLength(0);
    await S().redo();
    expect(await rotations()).toEqual([0, 90, 0, 90]);
    expect(tagsByPage()).toEqual([['on-0'], [], ['on-2'], []]);
  });

  it('deletes pages with their comments, offers Undo, and undo brings both back', async () => {
    await fourPages();
    const ids = [...S().pageIds];
    S().setSelectedPages([0, 2]);
    await cmd.deletePages();
    expect(await order()).toEqual([1, 3]);
    expect(S().pageIds).toEqual([ids[1], ids[3]]);
    expect(S().annotations).toEqual({});
    expect(S().selectedPages).toEqual([]);
    const msg = lastMessage();
    expect(msg?.kind).toBe('info');
    expect(msg?.undo).toBeTruthy();

    await S().undo();
    expect(await order()).toEqual([0, 1, 2, 3]);
    expect(S().pageIds).toEqual(ids);
    expect(tagsByPage()).toEqual([['on-0'], [], ['on-2'], []]);
  });

  it('refuses to delete every page and changes nothing', async () => {
    await fourPages();
    const before = S().bytes;
    await cmd.deletePages([0, 1, 2, 3]);
    expect(S().bytes).toBe(before);
    expect(S().past).toHaveLength(0);
    expect(lastMessage()).toMatchObject({ kind: 'error', msg: tr('A document must keep at least one page.') });
  });

  it('inserts a blank page the size of the one before it, and goes to it', async () => {
    await fourPages();
    const ids = [...S().pageIds];
    await cmd.insertBlank(1);
    expect(await widths(S().bytes!)).toEqual([200, 201, 201, 202, 203]);
    expect(S().pageIds).toHaveLength(5);
    expect(S().pageIds.filter((id) => !ids.includes(id))).toHaveLength(1);
    expect(S().pageIds.indexOf(ids[2])).toBe(3);
    expect(S().currentPage).toBe(2);
    expect(tagsByPage()).toEqual([['on-0'], [], [], ['on-2'], []]);
  });

  it('duplicates pages right after themselves, with copies of their comments under new ids', async () => {
    await fourPages();
    await cmd.duplicate([0, 3]);
    expect(await order()).toEqual([0, 0, 1, 2, 3, 3]);
    expect(new Set(S().pageIds).size).toBe(6);
    expect(tagsByPage()).toEqual([['on-0'], ['on-0'], [], ['on-2'], [], []]);
    const [a, b] = [S().annotations[S().pageIds[0]][0], S().annotations[S().pageIds[1]][0]];
    expect(b.id).not.toBe(a.id);
  });

  it('moves pages before a position and selects them where they landed', async () => {
    await fourPages();
    await cmd.movePages([3, 2], 1);
    expect(await order()).toEqual([0, 2, 3, 1]);
    expect(tagsByPage()).toEqual([['on-0'], ['on-2'], [], []]);
    expect(S().selectedPages).toEqual([1, 2]);
    // To the end.
    await cmd.movePages([0], 4);
    expect(await order()).toEqual([2, 3, 1, 0]);
  });

  it('does nothing, and keeps no undo point, for a move that changes no position', async () => {
    await fourPages();
    const before = S().bytes;
    await cmd.movePages([1, 2], 1);
    await cmd.movePages([1], 2);
    expect(S().bytes).toBe(before);
    expect(S().past).toHaveLength(0);
  });

  it('reverses the page order, comments included', async () => {
    await fourPages();
    await cmd.reverseOrder();
    expect(await order()).toEqual([3, 2, 1, 0]);
    expect(tagsByPage()).toEqual([[], ['on-2'], [], ['on-0']]);
  });

  it('crops the given pages', async () => {
    await fourPages();
    await cmd.crop({ left: 10, right: 20, top: 30, bottom: 40 }, [1]);
    const doc = await PDFDocument.load(S().bytes!);
    expect(doc.getPage(1).getCropBox()).toMatchObject({ x: 10, y: 40, width: 201 - 30, height: 300 - 70 });
    expect(doc.getPage(0).getCropBox()).toMatchObject({ x: 0, y: 0, width: 200, height: 300 });
    expect(S().geoms[1].view).toEqual([10, 40, 181, 270]);
  });
});

describe('writing pages out', () => {
  it('extracts pages into a new file, with their comments, leaving the document as is', async () => {
    await fourPages();
    const before = S().bytes;
    await cmd.extract([2, 3]);
    expect(S().bytes).toBe(before);
    expect(downloads.map((d) => d.name)).toEqual(['doc-p3-4.pdf']);
    const out = downloads[0].data as Uint8Array;
    expect(await widths(out)).toEqual([202, 203]);
    const doc = await PDFDocument.load(out);
    const subtypes = (i: number) => (doc.getPage(i).node.Annots()?.asArray() ?? []).map((r) => String(doc.context.lookup(r, PDFDict).get(PDFName.of('Subtype'))));
    expect(subtypes(0).filter((t) => t !== '/Popup')).toEqual(['/Square']);
    expect(subtypes(1)).toEqual([]);
  });

  it('splits into one file when it fits, into a ZIP of parts otherwise', async () => {
    await fourPages();
    await cmd.split(4);
    expect(downloads.map((d) => d.name)).toEqual(['doc-part1.pdf']);
    await cmd.split(3);
    expect(downloads[1]).toMatchObject({ name: 'doc-parts.zip', type: 'application/zip' });
    // Two stored entries: the end-of-central-directory record counts them.
    const zip = downloads[1].data as Uint8Array;
    expect(new DataView(zip.buffer, zip.byteOffset + zip.length - 22).getUint16(10, true)).toBe(2);
    await cmd.split(0);
    expect(downloads).toHaveLength(2);
  });

  it('builds the output with the comments as PDF annotations, which open again as comments', async () => {
    await fourPages();
    const out = await cmd.buildOutput();
    await openFresh(out, 'again.pdf');
    expect(tagsByPage()).toEqual([['on-0'], [], ['on-2'], []]);
    expect(S().annotations[S().pageIds[0]][0]).toMatchObject({ type: 'rect', author: 'Tester' });
  });
});

describe('page commands on a restricted document', () => {
  it('refuses page changes the permissions forbid, says why, and changes nothing', async () => {
    await fourPages();
    useStore.setState({ permissions: { ...ALL_PERMISSIONS, documentAssembly: false, modifying: false }, ownerAccess: false });
    const before = S().bytes;
    await cmd.rotate(90, [0]);
    await cmd.deletePages([0]);
    await cmd.insertBlank(0);
    await cmd.duplicate([0]);
    await cmd.movePages([0], 3);
    await cmd.reverseOrder();
    await cmd.crop({ left: 1, right: 1, top: 1, bottom: 1 }, [0]);
    expect(S().bytes).toBe(before);
    expect(S().past).toHaveLength(0);
    expect(lastMessage()?.kind).toBe('error');
  });

  it('refuses extracting when copying is not allowed', async () => {
    await fourPages();
    useStore.setState({ permissions: { ...ALL_PERMISSIONS, copying: false }, ownerAccess: false });
    await cmd.extract([0]);
    await cmd.split(1);
    expect(downloads).toHaveLength(0);
  });

  it('refuses every page change on a read-only document', async () => {
    await fourPages();
    useStore.setState({ editable: false });
    const before = S().bytes;
    await cmd.rotate(90, [0]);
    expect(S().bytes).toBe(before);
    expect(lastMessage()).toMatchObject({ kind: 'error', msg: tr('This document is read-only.') });
  });
});

describe('committing bytes', () => {
  it('rejects page ids that do not match the pages, keeping the document as it was', async () => {
    await fourPages();
    const before = { bytes: S().bytes, ids: S().pageIds };
    await expect(S().commitBytes(await makeDoc(2))).rejects.toThrow(/out of sync/);
    expect(S().bytes).toBe(before.bytes);
    expect(S().pageIds).toBe(before.ids);
    expect(S().past).toHaveLength(0);
  });

  it('keeps the current page and the selection inside the new page count', async () => {
    await fourPages();
    useStore.setState({ currentPage: 3, selectedPages: [1, 3] });
    await cmd.deletePages([2, 3]);
    expect(S().currentPage).toBe(1);
    expect(S().selectedPages).toEqual([]);
    useStore.setState({ selectedPages: [0, 1] });
    await cmd.rotate(90, [0]);
    expect(S().selectedPages).toEqual([0, 1]);
  });
});
