import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { PDFDocument, PDFName, StandardFonts } from '@cantoo/pdf-lib';
import { countText, imageIdsByPage, pageTextFromItems, sumStatistics, textFile } from '../src/lib/docStats';
import { collectStatistics, exportText } from '../src/store/statsCommands';
import * as download from '../src/lib/download';
import { useStore } from '../src/store/store';
import { nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

describe('counting text', () => {
  it('counts words, characters with and without spaces, and lines', () => {
    expect(countText('Hello world.\nThis is a test')).toEqual({ words: 6, characters: 26, charactersNoSpaces: 22, lines: 2 });
    expect(countText('')).toEqual({ words: 0, characters: 0, charactersNoSpaces: 0, lines: 0 });
  });

  it('keeps contractions, numbers and hyphenated words together', () => {
    expect(countText("Don't pay 1.000,50 € by E-Mail – ok?").words).toBe(6);
    expect(countText('Straße, Öl und Übermaß').words).toBe(4);
  });

  it('counts a word split by a hyphen at the end of a line once', () => {
    expect(countText('ein Doku-\nment').words).toBe(2);
    // A dash before a capital letter is a list or a compound and stays two words.
    expect(countText('Haus-\nTür').words).toBe(2);
  });

  it('counts each Chinese or Japanese character as a word', () => {
    expect(countText('漢字テスト and more').words).toBe(7);
  });
});

describe('page text from pdf.js items', () => {
  it('joins items, breaks lines where pdf.js marks them and tidies spaces', () => {
    const items = [{ str: 'Hello' }, { str: ' ' }, { str: 'world', hasEOL: true }, { str: '', hasEOL: true }, { str: '  Second   line ' }];
    expect(pageTextFromItems(items)).toBe('Hello world\n\nSecond line');
  });
});

describe('adding up pages', () => {
  it('sums the pages, counts a reused image once and lists pages without text', () => {
    const page = (p: number, words: number, comments = 0) => ({ page: p, words, characters: words * 5, charactersNoSpaces: words * 4, lines: words ? 1 : 0, comments });
    const s = sumStatistics([page(0, 300, 2), page(1, 0), page(2, 160)], [['a', 'b'], ['a'], []]);
    expect(s).toMatchObject({ pages: 3, words: 460, characters: 2300, charactersNoSpaces: 1840, lines: 2, images: 2, comments: 2, pagesWithoutText: [1], readingMinutes: 2 });
    expect(sumStatistics([page(0, 3)]).readingMinutes).toBe(1);
    expect(sumStatistics([page(0, 0)]).readingMinutes).toBe(0);
  });
});

describe('plain text file', () => {
  const pages = [{ page: 0, text: 'First' }, { page: 1, text: '' }, { page: 2, text: 'Third\nline' }];
  it('separates pages by a blank line and leaves empty pages out', () => {
    expect(textFile(pages, { pageNumbers: false, pageLabel: (n) => `Page ${n}` })).toBe('First\n\nThird\nline\n');
  });
  it('can start each page with its number', () => {
    expect(textFile(pages, { pageNumbers: true, pageLabel: (n) => `Seite ${n}` })).toBe('--- Seite 1 ---\nFirst\n\n--- Seite 2 ---\n\n--- Seite 3 ---\nThird\nline\n');
  });
});

describe('images per page', () => {
  it('finds images on pages and inside form XObjects, with the same id where one is reused', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const img = ctx.register(ctx.flateStream(new Uint8Array(12), { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 2, BitsPerComponent: 8, ColorSpace: 'DeviceRGB' }));
    const other = ctx.register(ctx.flateStream(new Uint8Array(4), { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 2, BitsPerComponent: 8, ColorSpace: 'DeviceGray' }));
    const form = ctx.register(ctx.stream('/I Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: { XObject: { I: img } } }));
    doc.addPage().node.set(PDFName.of('Resources'), ctx.obj({ XObject: { A: img, B: other } }));
    doc.addPage().node.set(PDFName.of('Resources'), ctx.obj({ XObject: { F: form } }));
    doc.addPage();
    const ids = imageIdsByPage(doc);
    expect(ids.map((l) => l.length)).toEqual([2, 1, 0]);
    expect(ids[1][0]).toBe(ids[0][0]);
  });
});

describe('statistics and text export of an open document', () => {
  beforeAll(nodePdfjs);

  async function textDoc(): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([300, 300]).drawText('The quick brown fox', { x: 20, y: 250, size: 12, font });
    doc.addPage([300, 300]);
    doc.addPage([300, 300]).drawText('jumps over the lazy dog', { x: 20, y: 250, size: 12, font });
    return doc.save();
  }

  it('counts the chosen pages', async () => {
    await openFresh(await textDoc());
    useStore.setState({ annotations: { [S().pageIds[2]]: [rectAnnot('note')] } });
    const all = await collectStatistics([0, 1, 2]);
    expect(all).toMatchObject({ pages: 3, words: 9, lines: 2, comments: 1, images: 0, imagesKnown: true, pagesWithoutText: [1] });
    expect((await collectStatistics([0]))?.words).toBe(4);
  });

  it('saves the text of the pages as a .txt file', async () => {
    await openFresh(await textDoc(), 'fox.pdf');
    const spy = vi.spyOn(download, 'downloadBlob').mockImplementation(() => {});
    await exportText([0, 1, 2], { pageNumbers: true });
    expect(spy).toHaveBeenCalledOnce();
    const [blob, name] = spy.mock.calls[0];
    expect(name).toBe('fox.txt');
    expect(await (blob as Blob).text()).toBe('--- Page 1 ---\nThe quick brown fox\n\n--- Page 2 ---\n\n--- Page 3 ---\njumps over the lazy dog\n');
    spy.mockRestore();
  });

  it('says so when the pages have no text', async () => {
    await openFresh(await textDoc());
    const spy = vi.spyOn(download, 'downloadBlob').mockImplementation(() => {});
    await exportText([1], { pageNumbers: false });
    expect(spy).not.toHaveBeenCalled();
    expect(S().toast?.kind).toBe('error');
    spy.mockRestore();
  });
});

