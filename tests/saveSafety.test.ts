/**
 * Saving safely: undo back to the saved state clears the unsaved mark, and every save reads
 * the new file back before it replaces the old one (keeping the old one when the check fails).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
const downloads = vi.hoisted(() => [] as { name: string; data: Uint8Array }[]);
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (data: Uint8Array, name: string) => void downloads.push({ name, data }),
}));
/** When set, the save check reports this problem instead of checking. */
const forced = vi.hoisted(() => ({ problem: null as null | import('../src/lib/saveCheck').SaveProblem }));
vi.mock('../src/lib/saveCheck', async (orig) => {
  const real = await orig<typeof import('../src/lib/saveCheck')>();
  return { ...real, checkSavedFile: (b: Uint8Array, e: import('../src/lib/saveCheck').SaveExpectation) => (forced.problem ? Promise.resolve(forced.problem) : real.checkSavedFile(b, e)) };
});

import { PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { useAsk, type Question } from '../src/lib/ask';
import { tr } from '../src/lib/i18n';
import DE from '../src/locales/de';
import { checkSavedFile, type SaveExpectation } from '../src/lib/saveCheck';
import * as cmd from '../src/store/commands';
import { useStore } from '../src/store/store';
import { makeDoc, nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

await nodePdfjs();

/** The answers to give the app's questions, in order, and the questions asked. */
const answers: (boolean | string | null)[] = [];
const asked: Question[] = [];
/** Press a dialog's side button (Copy error report) before answering it. */
const pressExtra = { on: false };
useAsk.subscribe((s) => {
  for (const q of s.queue) {
    asked.push(q);
    if (pressExtra.on && q.extra) void q.extra.run();
    q.resolve(answers.length ? answers.shift()! : null);
  }
});

beforeEach(() => {
  downloads.length = 0;
  answers.length = 0;
  asked.length = 0;
  forced.problem = null;
  pressExtra.on = false;
});

/** A FileSystemFileHandle stand-in that records what was written. */
function fakeHandle(name: string) {
  const written: Uint8Array[] = [];
  const handle = {
    kind: 'file',
    name,
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    createWritable: async () => ({ write: async (d: Uint8Array) => void written.push(d), close: async () => {}, abort: async () => {} }),
  };
  return { handle: handle as unknown as FileSystemFileHandle, written };
}

describe('undo back to the saved state', () => {
  it('clears the unsaved mark when undo returns to the opened document, and sets it again on redo', async () => {
    await openFresh(await makeDoc(2));
    expect(S().dirty).toBe(false);
    S().addAnnotation(0, rectAnnot('one'));
    S().addAnnotation(1, rectAnnot('two'));
    expect(S().dirty).toBe(true);
    await S().undo();
    expect(S().dirty).toBe(true);
    await S().undo();
    expect(S().dirty).toBe(false);
    await S().redo();
    expect(S().dirty).toBe(true);
    await S().undo();
    expect(S().dirty).toBe(false);
  });

  it('clears it when undo returns to the last saved state, not the opened one', async () => {
    await openFresh(await makeDoc(2), 'saved.pdf');
    S().addAnnotation(0, rectAnnot('kept'));
    await cmd.save();
    expect(S().dirty).toBe(false);
    S().addAnnotation(1, rectAnnot('later'));
    await cmd.rotate(90, [0]);
    expect(S().dirty).toBe(true);
    await S().undoTo(S().past.length - 2);
    expect(S().dirty).toBe(false);
    // Further back than the save: changed again (the saved file has the first comment).
    await S().undo();
    expect(S().dirty).toBe(true);
  });

  it('works across pages changes (new bytes) and back', async () => {
    await openFresh(await makeDoc(3));
    await cmd.rotate(90, [1]);
    await cmd.deletePages([0]);
    expect(S().dirty).toBe(true);
    await S().undo();
    await S().undo();
    expect(S().dirty).toBe(false);
  });

  it('stays unsaved when the change is outside the undo history (new security settings)', async () => {
    await openFresh(await makeDoc(1));
    S().addAnnotation(0, rectAnnot('x'));
    S().setSecurity({ userPassword: '', ownerPassword: 'owner', algorithm: 'AES-256', permissions: S().permissions });
    await S().undo();
    expect(S().dirty).toBe(true);
  });

  it('stays unsaved after opening a file that was repaired on opening', async () => {
    await openFresh(await makeDoc(1));
    useStore.setState({ cleanMark: null, dirty: true });
    S().addAnnotation(0, rectAnnot('x'));
    await S().undo();
    expect(S().dirty).toBe(true);
  });

  it('opening a popup on the saved state does not keep undo from clearing the mark', async () => {
    await openFresh(await makeDoc(1));
    const a = rectAnnot('p');
    S().addAnnotation(0, a);
    await cmd.save();
    S().updateAnnotation(S().pageIds[0], a.id, { popupOpen: true } as never, { quiet: true });
    expect(S().dirty).toBe(false);
    S().updateAnnotation(S().pageIds[0], a.id, { comment: 'changed' });
    expect(S().dirty).toBe(true);
    await S().undo();
    expect(S().dirty).toBe(false);
  });
});

describe('checking the saved file', () => {
  const expectation = (o: Partial<SaveExpectation> = {}): SaveExpectation => ({ pages: 2, commentsPerPage: [], fields: [], ...o });

  it('passes a good file', async () => {
    expect(await checkSavedFile(await makeDoc(2), expectation())).toBeNull();
  });

  it('finds a file that cannot be read, or has the wrong number of pages', async () => {
    const good = await makeDoc(2);
    expect((await checkSavedFile(good.slice(0, 40), expectation()))?.kind).toBe('unreadable');
    expect(await checkSavedFile(good, expectation({ pages: 3 }))).toEqual({ kind: 'pages', found: 2, expected: 3 });
  });

  it('reads only what it checks of a big file, not all of it', async () => {
    // A page with a 4 MB picture: the check looks at the page tree and the comments, never at the picture.
    const doc = await PDFDocument.load(await makeDoc(2));
    const big = doc.context.flateStream(new Uint8Array(0));
    big.contents = new Uint8Array(4 << 20).map((_, i) => (i * 7919) & 255);
    big.dict.delete(PDFName.of('Filter'));
    doc.getPage(1).node.setXObject(PDFName.of('Im1'), doc.context.register(big));
    const bytes = await doc.save();
    /** The saved bytes, counting what pdf.js asks for. */
    class Counted extends Uint8Array {
      static get [Symbol.species]() {
        return Uint8Array;
      }
      read = 0;
      slice(start?: number, end?: number) {
        const piece = super.slice(start, end);
        this.read += piece.byteLength;
        return piece;
      }
    }
    const counted = new Counted(bytes);
    expect(await checkSavedFile(counted, expectation())).toBeNull();
    expect(counted.read).toBeGreaterThan(0);
    expect(counted.read).toBeLessThan(bytes.byteLength / 4);
    // The caller's bytes are left as they were (none handed over to pdf.js).
    expect(counted.byteLength).toBe(bytes.byteLength);
  });

  it('finds missing comments and form fields', async () => {
    const good = await makeDoc(2);
    expect(await checkSavedFile(good, expectation({ commentsPerPage: [0, 1] }))).toEqual({ kind: 'comments', page: 2, found: 0, expected: 1 });
    expect(await checkSavedFile(good, expectation({ fields: ['Name'] }))).toEqual({ kind: 'fields', missing: ['Name'] });
    const doc = await PDFDocument.load(good);
    doc.getForm().createTextField('Name').addToPage(doc.getPage(0), { x: 10, y: 10, width: 100, height: 20 });
    expect(await checkSavedFile(await doc.save(), expectation({ fields: ['Name'] }))).toBeNull();
  });

  it('passes what Save really writes: comments, form values, a new password', async () => {
    const doc = await PDFDocument.load(await makeDoc(2));
    doc.getForm().createTextField('Name').addToPage(doc.getPage(1), { x: 10, y: 10, width: 100, height: 20 });
    await openFresh(await doc.save(), 'form.pdf');
    S().addAnnotation(0, rectAnnot('a'));
    S().addAnnotation(0, rectAnnot('b'));
    S().setFormValue('Name', 'Jo');
    S().setSecurity({ userPassword: 'open', ownerPassword: 'owner', algorithm: 'AES-256', permissions: S().permissions });
    await cmd.save();
    expect(asked).toEqual([]);
    expect(downloads.map((d) => d.name)).toEqual(['form.pdf']);
    expect(S().dirty).toBe(false);
  });
});

describe('a save that fails its check', () => {
  it('keeps the original file, keeps the changes unsaved and offers the new file separately', async () => {
    const { handle, written } = fakeHandle('report.pdf');
    await openFresh(await makeDoc(2), 'report.pdf');
    useStore.setState({ fileHandle: handle });
    S().addAnnotation(0, rectAnnot('x'));
    forced.problem = { kind: 'pages', found: 1, expected: 2 };
    answers.push(true);
    await cmd.save();
    expect(written).toEqual([]);
    expect(S().dirty).toBe(true);
    expect(S().savedOnce).toBe(false);
    expect(asked.map((q) => q.title)).toEqual(['Save check failed']);
    expect(asked[0].message).toContain('report.pdf');
    expect(asked[0].extra?.label).toBe('Copy error report');
    expect(downloads.map((d) => d.name)).toEqual([`report-${tr('unchecked')}.pdf`]);
  });

  it('downloads nothing in browsers without write-back until asked, and copies a report without document content', async () => {
    await openFresh(await makeDoc(2), 'secret-name.pdf');
    S().addAnnotation(0, rectAnnot('x'));
    forced.problem = { kind: 'fields', missing: ['Patient name'] };
    let copied = '';
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: async (t: string) => void (copied = t) } });
    pressExtra.on = true;
    answers.push(false);
    await cmd.save();
    vi.unstubAllGlobals();
    expect(downloads).toEqual([]);
    expect(S().dirty).toBe(true);
    expect(copied).toContain('PDF-Xploder error report');
    expect(copied).toContain('1 form field(s) missing');
    expect(copied).not.toContain('secret-name');
    expect(copied).not.toContain('Patient name');
  });

  it('has German strings for everything it says', () => {
    const keys = [
      'Save check failed', 'Download new file', 'The new file could not be read back.', 'The new file does not open with its password.',
      'The new file has {found} pages instead of {expected}.', 'Comments are missing on page {page} of the new file.',
      'Form fields are missing from the new file: {names}.', '“{name}” was left unchanged.', 'The file was not downloaded.',
      'PDF-Xploder reads every file back before saving it, and this one did not pass:',
      'Your changes are still open here. You can download the new file separately to look at it.', 'Copy error report', 'Copied', 'Close', 'unchecked',
    ];
    for (const k of keys) expect(DE[k], k).toBeTruthy();
  });
});
