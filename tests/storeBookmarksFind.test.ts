/**
 * Bookmark commands and find/replace/redact through the store: the outline and page text
 * in the file, the questions asked first, and the messages.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
const downloads = vi.hoisted(() => [] as { name: string; data: Uint8Array | Blob; type?: string }[]);
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (data: Uint8Array | Blob, name: string, type?: string) => void downloads.push({ name, data, type }),
}));
// The render comparison before editing page text needs a canvas; content.test.ts covers the
// rewriting itself. Here every page counts as safe to edit.
vi.mock('../src/store/content', async (orig) => ({
  ...(await orig<typeof import('../src/store/content')>()),
  confirmPagesEditable: async (pages: number[]) => pages,
}));

import { useAsk } from '../src/lib/ask';
import { tf, tr } from '../src/lib/i18n';
import { addBookmark } from '../src/lib/navigation';
import { readOutline } from '../src/lib/outline';
import { useStore } from '../src/store/store';
import * as bm from '../src/store/bookmarkCommands';
import { markMatchesForRedaction, replaceAll } from '../src/store/findReplace';
import { lastMessage, makeDoc, nodePdfjs, openFresh, order, S } from './storeHarness';

await nodePdfjs();

const ANY = { matchCase: false, wholeWord: false };

/** Answer the app's questions with `answer`, recording them. */
const asked: string[] = [];
let answer: boolean = true;
useAsk.subscribe((s) => {
  for (const q of s.queue) {
    asked.push(q.message);
    q.resolve(answer);
  }
});

beforeEach(() => {
  downloads.length = 0;
  asked.length = 0;
  answer = true;
});

const titles = async () => (await readOutline(S().bytes!)).map((n) => `${n.title}@${n.page}`);

async function withBookmarks(marks: [string, number][], pages = 6) {
  let bytes = await makeDoc(pages);
  for (const [t, p] of marks) bytes = await addBookmark(bytes, t, p);
  await openFresh(bytes, 'book.pdf');
}

describe('bookmark commands', () => {
  it('adds a bookmark every n pages, after or instead of the existing ones, and counts them', async () => {
    await withBookmarks([['Cover', 0]]);
    await bm.bookmarkEveryNth(2, 'Part {n}', 0, 'append');
    expect(await titles()).toEqual(['Cover@0', 'Part 1@0', 'Part 2@2', 'Part 3@4']);
    expect(lastMessage()?.msg).toBe(tf('{count} bookmark(s) in the document.', { count: 4 }));
    expect(S().sidebar).toBe('outline');
    await bm.bookmarkEveryNth(3, 'Part {n}', 0, 'replace');
    expect(await titles()).toEqual(['Part 1@0', 'Part 2@3']);
    await S().undo();
    expect(await titles()).toHaveLength(4);
  });

  it('changes case, replaces in titles and adds text, each one undo step', async () => {
    await withBookmarks([['intro to pdf', 0], ['the results', 2]]);
    await bm.changeCase('upper');
    expect(await titles()).toEqual(['INTRO TO PDF@0', 'THE RESULTS@2']);
    await bm.replaceInTitles('THE ', '', ANY);
    expect(await titles()).toEqual(['INTRO TO PDF@0', 'RESULTS@2']);
    expect(lastMessage()?.msg).toBe(tf('{count} title(s) changed.', { count: 1 }));
    await bm.addText('§ ', '.');
    expect(await titles()).toEqual(['§ INTRO TO PDF.@0', '§ RESULTS.@2']);
    expect(S().past).toHaveLength(3);
  });

  it('deletes all bookmarks only when confirmed', async () => {
    await withBookmarks([['A', 0]]);
    answer = false;
    await bm.deleteAllBookmarks();
    expect(await titles()).toEqual(['A@0']);
    answer = true;
    await bm.deleteAllBookmarks();
    expect(await titles()).toEqual([]);
    expect(asked).toEqual([tr('Delete all bookmarks?'), tr('Delete all bookmarks?')]);
  });

  it('deletes the pages a bookmark covers, up to the next bookmark', async () => {
    await withBookmarks([['One', 0], ['Two', 2], ['Three', 5]]);
    const two = (await readOutline(S().bytes!))[1];
    await bm.deleteBookmarkPages(two.id);
    expect(asked[0]).toContain('3–5');
    expect(await order()).toEqual([0, 1, 5]);
  });

  it('sorts pages into bookmark order, and says when they already are', async () => {
    await withBookmarks([['Last', 2], ['First', 0], ['Middle', 1]], 3);
    await bm.sortPagesByBookmarks();
    expect(await order()).toEqual([2, 0, 1]);
    await openFresh(await makeDoc(2));
    await bm.sortPagesByBookmarks();
    expect(lastMessage()?.msg).toBe(tr('The pages are already in bookmark order.'));
  });

  it('exports bookmarks as text, and says when there are none', async () => {
    await withBookmarks([['Chapter (1)', 0], ['Chapter 2', 3]]);
    await bm.exportBookmarks('txt');
    expect(downloads[0].name).toBe(`book-${tr('bookmarks')}.txt`);
    const text = await (downloads[0].data as Blob).text();
    expect(text).toContain('Chapter (1)');
    expect(text.indexOf('Chapter (1)')).toBeLessThan(text.indexOf('Chapter 2'));
    await bm.exportBookmarks('html');
    expect(await (downloads[1].data as Blob).text()).toMatch(/<html/i);
    await openFresh(await makeDoc(1));
    await bm.exportBookmarks('txt');
    expect(downloads).toHaveLength(2);
    expect(lastMessage()?.msg).toBe(tr('This document has no bookmarks.'));
  });

  it('goes to the next and previous bookmark from the current page', async () => {
    await withBookmarks([['A', 1], ['B', 4]]);
    useStore.setState({ currentPage: 0 });
    await bm.goToBookmark(1);
    expect(S().currentPage).toBe(1);
    await bm.goToBookmark(1);
    expect(S().currentPage).toBe(4);
    await bm.goToBookmark(1); // no further bookmark: stays
    expect(S().currentPage).toBe(4);
    await bm.goToBookmark(-1);
    expect(S().currentPage).toBe(1);
  });
});

/** The text pdf.js reads from each page of the open document. */
async function pageTexts(): Promise<string[]> {
  const pdf = S().pdf!;
  const out: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) out.push((await (await pdf.getPage(i)).getTextContent()).items.map((it) => ('str' in it ? it.str : '')).join(''));
  return out;
}

describe('find, replace and redact', () => {
  it('replaces every occurrence in the page text as one undo step', async () => {
    await openFresh(await makeDoc(3));
    await replaceAll('Page', 'Seite', { matchCase: true, wholeWord: false });
    expect(await pageTexts()).toEqual(['Seite 1', 'Seite 2', 'Seite 3']);
    expect(lastMessage()?.msg).toBe(tf('Replaced {n} occurrence(s) on {pages} page(s).', { n: 3, pages: 3 }));
    expect(S().past).toHaveLength(1);
  });

  it('says when nothing can be replaced, and ignores an empty query', async () => {
    await openFresh(await makeDoc(1));
    const before = S().bytes;
    await replaceAll('', 'x', ANY);
    await replaceAll('nowhere', 'x', ANY);
    expect(S().bytes).toBe(before);
    expect(lastMessage()?.msg).toMatch(/^No matches|^Keine/);
  });

  it('marks every match for redaction with a little padding, in one undo step', async () => {
    await openFresh(await makeDoc(2));
    await markMatchesForRedaction('Page 2', ANY, []);
    const marks = Object.values(S().annotations).flat();
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ type: 'redact', text: 'Page 2' });
    expect(S().annotations[S().pageIds[1]]).toHaveLength(1);
    expect(S().past).toHaveLength(1);
    // A viewer hit where the content has no match (text in a graphic) is marked too.
    await markMatchesForRedaction('Logo', ANY, [{ page: 0, rect: { x: 100, y: 100, w: 30, h: 10 } } as never]);
    expect(S().annotations[S().pageIds[0]]).toEqual([expect.objectContaining({ rect: { x: 99, y: 99, w: 32, h: 12 } })]);
    await markMatchesForRedaction('nothing here', ANY, []);
    expect(lastMessage()?.msg).toBe(tr('No matches.'));
  });
});
