/**
 * Dropped files through the store: a new document from images, images and PDFs inserted as
 * pages, images placed on a page, and what happens to files that cannot be used. Images are
 * not decoded in Node: normaliseImage is replaced by one that reads the size from the name
 * ("w400h300.png") and fails for names containing "bad".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
/** A grey PNG of w × h pixels, as a data URL. */
const png = vi.hoisted(() => async (w: number, h: number) => {
  const { deflateSync, crc32 } = await import('node:zlib');
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 0, 0, 0, 0], 8);
  const raw = Buffer.alloc((w + 1) * h, 128);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  const file = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${file.toString('base64')}`;
});
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  readAsDataUrl: async (f: File) => f.name,
}));
vi.mock('../src/store/commands', async (orig) => ({
  ...(await orig<typeof import('../src/store/commands')>()),
  normaliseImage: async (name: string) => {
    const m = /w(\d+)h(\d+)/.exec(name);
    if (!m || name.includes('bad')) throw new Error('cannot decode');
    return { src: await png(+m[1], +m[2]), width: +m[1], height: +m[2] };
  },
}));

import { PDFDocument } from '@cantoo/pdf-lib';
import type { Annotation } from '../src/lib/types';
import { ALL_PERMISSIONS } from '../src/lib/security';
import { useStore } from '../src/store/store';
import * as drop from '../src/store/dropCommands';
import { lastMessage, makeDoc, nodePdfjs, openFresh, order, S } from './storeHarness';

await nodePdfjs();

const img = (name: string) => new File([new Uint8Array([1])], name, { type: 'image/png' });
const pdfFile = async (n: number, name = 'other.pdf') => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) doc.addPage([500 + i, 300]);
  return new File([await doc.save()], name, { type: 'application/pdf' });
};
const sizes = async () => (await PDFDocument.load(S().bytes!)).getPages().map((p) => [Math.round(p.getWidth()), Math.round(p.getHeight())]);

beforeEach(async () => {
  await openFresh(await makeDoc(3));
  useStore.setState({ past: [], future: [], toasts: [], toast: null, tool: 'select' });
});

describe('a new document from dropped images', () => {
  it('makes one A4 page per image, in name order, turned to match each image', async () => {
    Object.defineProperty(navigator, 'language', { value: 'de-DE', configurable: true });
    const tabs = S().tabs.length;
    await drop.newDocumentFromFiles([img('w800h600-10.png'), img('w300h400-2.png')]);
    expect(S().tabs.length).toBe(tabs + 1);
    expect(S().fileName).toBe('w300h400-2.pdf');
    expect(await sizes()).toEqual([[595, 842], [842, 595]]);
    expect(S().dirty).toBe(true);
  });

  it('puts the pages of dropped PDFs between the images', async () => {
    await drop.newDocumentFromFiles([img('c-w100h100.png'), await pdfFile(2, 'b.pdf'), img('a-w100h100.png')]);
    expect((await sizes()).map(([w]) => w)).toEqual([595, 500, 501, 595]);
  });

  it('skips images that cannot be read and says which', async () => {
    await drop.newDocumentFromFiles([img('w100h100.png'), img('bad-w1h1.png')]);
    expect((await sizes()).length).toBe(1);
    expect(S().toasts.some((t) => t.msg.includes('bad-w1h1.png'))).toBe(true);
  });

  it('explains HEIC photos the browser cannot read', async () => {
    await drop.newDocumentFromFiles([new File([new Uint8Array([1])], 'IMG_1.HEIC', { type: 'image/heic' }), img('w10h10.png')]);
    expect(S().toasts.some((t) => t.msg.includes('HEIC') && t.msg.includes('IMG_1.HEIC'))).toBe(true);
  });
});

describe('images dropped between pages', () => {
  it('inserts pages as large as the page before, as one undo step', async () => {
    await drop.insertFilesAsPages([img('w100h200.png'), img('w100h200-b.png')], 1);
    expect(await order()).toEqual([0, 0, 0, 1, 2]);
    expect((await sizes())[1]).toEqual([200, 300]);
    expect(S().past.length).toBe(1);
    expect(lastMessage()?.undo).toBeTruthy();
    await S().undo();
    expect(await order()).toEqual([0, 1, 2]);
  });

  it('inserts PDF pages too, and skips text files', async () => {
    await drop.insertFilesAsPages([await pdfFile(1), new File(['x'], 'n.md', { type: 'text/markdown' })], 3);
    expect(await order()).toEqual([0, 1, 2, 300]);
    expect(S().toasts.some((t) => t.msg.includes('n.md'))).toBe(true);
  });

  it('changes nothing when the document forbids inserting pages', async () => {
    useStore.setState({ permissions: { ...ALL_PERMISSIONS, documentAssembly: false, modifying: false }, ownerAccess: false });
    const before = S().bytes;
    await drop.insertFilesAsPages([img('w10h10.png')], 0);
    expect(S().bytes).toBe(before);
    expect(lastMessage()?.kind).toBe('error');
  });
});

describe('images dropped onto a page', () => {
  it('adds them as comments around the drop point, as one undo step', async () => {
    await drop.placeImagesOnPage([img('w40h40-b.png'), img('w40h40-a.png'), img('w40h40-c.png')], 1, { x: 100, y: 150 });
    const list = S().annotations[S().pageIds[1]] as Extract<Annotation, { type: 'image' }>[];
    expect(list.map((a) => a.type)).toEqual(['image', 'image', 'image']);
    // 40 px × 0.75 = 30 pt, centred on (100, 150) in view space; the page is 300 high.
    expect(list[0].rect).toMatchObject({ x: 85, y: 135, w: 30, h: 30 });
    expect(list[1].rect).toMatchObject({ x: 101, y: 119 });
    expect(S().selected?.id).toBe(list[2].id);
    expect(S().past.length).toBe(1);
    await S().undo();
    expect(S().annotations[S().pageIds[1]] ?? []).toEqual([]);
  });

  it('refuses comments when the document does not allow them', async () => {
    useStore.setState({ permissions: { ...ALL_PERMISSIONS, annotating: false }, ownerAccess: false });
    await drop.placeImagesOnPage([img('w40h40.png')], 0, { x: 10, y: 10 });
    expect(S().annotations[S().pageIds[0]] ?? []).toEqual([]);
  });
});
