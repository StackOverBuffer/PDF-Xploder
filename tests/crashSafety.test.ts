/**
 * Crashes, new versions and a full browser storage: the documents stay safe (CrashGuard,
 * store/rescue, store/appUpdate, the session backup's quota handling).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The session backup's IndexedDB, in memory; `failWrites` makes writes fail like a full disk.
const fake = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  blobs: new Map<string, Uint8Array>(),
  failWrites: 0,
  pruned: 0,
}));
const quota = () => Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
vi.mock('../src/lib/sessionDb', () => ({
  getValue: async (k: string) => fake.kv.get(k),
  setValue: async (k: string, v: unknown) => {
    if (fake.failWrites) throw quota();
    fake.kv.set(k, v);
  },
  deleteValue: async (k: string) => void fake.kv.delete(k),
  getBlob: async (id: string) => fake.blobs.get(id),
  putBlob: async (id: string, b: Uint8Array) => {
    if (fake.failWrites) {
      fake.failWrites--;
      throw quota();
    }
    fake.blobs.set(id, b);
  },
  valueKeys: async () => [...fake.kv.keys()],
  blobKeys: async () => [...fake.blobs.keys()],
  deleteBlobs: async (ids: Iterable<string>) => {
    fake.pruned++;
    for (const k of ids) fake.blobs.delete(k);
  },
  clearAll: async () => {
    fake.kv.clear();
    fake.blobs.clear();
  },
}));

const downloads: { name: string; data: Uint8Array; type?: string }[] = [];
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (data: Uint8Array, name: string, type?: string) => void downloads.push({ data, name, type }),
}));

const { PDFDocument } = await import('@cantoo/pdf-lib');
const { useStore } = await import('../src/store/store');
const { flushSession, isQuotaError, saveSession, useSession } = await import('../src/store/session');
const { saveActiveCopy, saveAllCopies, copyName } = await import('../src/store/rescue');
const { CHUNK_ERROR, TECHNICAL_ERROR, isChunkLoadError, userMessage } = await import('../src/lib/errors');
const { crashReport } = await import('../src/lib/crashReport');
const { makeDoc } = await import('./storeHarness');

const S = useStore.getState;

/** One tab with `name` open (dirty unless said otherwise), the others closed. */
async function oneTab(name: string, o: { dirty?: boolean; pages?: number } = {}) {
  for (const t of [...S().tabs]) S().closeTab(t.id, { force: true });
  const n = o.pages ?? 1;
  useStore.setState({ fileName: name, bytes: await makeDoc(n), pageIds: Array.from({ length: n }, (_, i) => `p${i}`), annotations: {}, formValues: {}, dirty: o.dirty ?? true, toasts: [], toast: null });
}

const errorToasts = () => S().toasts.filter((t) => t.kind === 'error').map((t) => t.msg);

describe('a part of the app that could not be loaded', () => {
  it('is recognised in every browser’s wording', () => {
    for (const m of [
      'Failed to fetch dynamically imported module: https://x/assets/OcrDialog-abc.js', // Chrome, Edge
      'error loading dynamically imported module: https://x/assets/OcrDialog-abc.js', // Firefox
      'Importing a module script failed.', // Safari
      'Unable to preload CSS for /assets/x.css', // Vite
    ]) {
      expect(isChunkLoadError(new TypeError(m)), m).toBe(true);
    }
    expect(isChunkLoadError(new Error('Wrong certificate password.'))).toBe(false);
  });

  it('tells the user to reload, not that the document is at fault', () => {
    // A TypeError: without the check it would read as "the document contains something…".
    expect(userMessage(new TypeError('Failed to fetch dynamically imported module: https://x/a.js'))).toBe(CHUNK_ERROR);
    expect(userMessage(new TypeError('Cannot read properties of undefined (reading "x")'))).toBe(TECHNICAL_ERROR);
  });
});

describe('the error report', () => {
  it('names the part of the app and the error, with a short stack, and nothing of the document', async () => {
    await oneTab('secret-contract.pdf');
    const err = new TypeError('Cannot read properties of null (reading "pages")');
    err.stack = ['TypeError: Cannot read properties of null', ...Array.from({ length: 40 }, (_, i) => `    at f${i} (https://example.org/assets/index-abc.js?v=1:1:${i})`)].join('\n');
    const report = crashReport({ area: 'dialog: ocr', error: err, componentStack: '\n    at OcrDialog\n    at Suspense', now: new Date(Date.UTC(2026, 11, 8, 12)) });
    expect(report).toContain('Part: dialog: ocr');
    expect(report).toContain('Time: 2026-12-08T12:00:00.000Z');
    expect(report).toContain('Error: TypeError: Cannot read properties of null (reading "pages")');
    expect(report).toContain('at OcrDialog');
    expect(report).not.toContain('?v=1');
    expect(report).not.toContain('at f20 ');
    expect(report).not.toContain('secret-contract');
  });

  it('copes with things thrown that are not errors', () => {
    expect(crashReport({ area: 'app', error: 'boom' })).toContain('Error: Error: boom');
  });
});

describe('save a copy after a crash', () => {
  beforeEach(() => {
    downloads.length = 0;
  });

  it('downloads the active document with its comments as "name (copy).pdf"', async () => {
    await oneTab('plan.pdf', { pages: 2 });
    useStore.setState({ annotations: { p1: [{ id: 'a1', type: 'rect', rect: { x: 10, y: 10, w: 40, h: 30 }, width: 1, fill: null, color: '#ff0000', opacity: 1, author: 'T', createdAt: 0, comment: 'keep me' }] } });
    expect(await saveActiveCopy()).toBe(true);
    expect(downloads.map((d) => d.name)).toEqual(['plan (copy).pdf']);
    const saved = await PDFDocument.load(downloads[0].data);
    expect(saved.getPageCount()).toBe(2);
    // The comment (with its pop-up) is on page 2 only.
    expect(saved.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
    expect(saved.getPage(1).node.Annots()?.size()).toBeGreaterThan(0);
  });

  it('packs the documents of every tab into one ZIP', async () => {
    await oneTab('a.pdf');
    S().newTab();
    useStore.setState({ fileName: 'a.pdf', bytes: await makeDoc(3), pageIds: ['q0', 'q1', 'q2'], annotations: {}, formValues: {}, dirty: true });
    S().newTab(); // empty: nothing to save
    expect(await saveAllCopies()).toBe(2);
    expect(downloads).toHaveLength(1);
    expect(downloads[0].name).toBe('PDF-Xploder documents.zip');
    expect(downloads[0].type).toBe('application/zip');
    const text = new TextDecoder('latin1').decode(downloads[0].data);
    expect(text).toContain('a (copy).pdf');
    expect(text).toContain('a (copy) 2.pdf');
  });

  it('keeps the password of a protected document in another tab', async () => {
    const { ALL_PERMISSIONS } = await import('../src/lib/security');
    await oneTab('secret.pdf');
    useStore.setState({ security: { userPassword: 'pw', ownerPassword: 'owner', permissions: ALL_PERMISSIONS, algorithm: 'AES-256' }, securityChanged: true });
    S().newTab(); // secret.pdf is parked now
    expect(await saveAllCopies()).toBe(1);
    const text = new TextDecoder('latin1').decode(downloads[0].data);
    expect(text).toContain('/Encrypt');
    await expect(PDFDocument.load(downloads[0].data)).rejects.toThrow(/encrypted/);
  });

  it('has nothing to save without a document', async () => {
    for (const t of [...S().tabs]) S().closeTab(t.id, { force: true });
    expect(await saveActiveCopy()).toBe(false);
    expect(await saveAllCopies()).toBe(0);
    expect(downloads).toHaveLength(0);
    expect(copyName('')).toBe('document (copy).pdf');
  });
});

describe('session backup when browser storage is full', () => {
  const persist = vi.fn(async () => true);
  beforeEach(() => {
    fake.kv.clear();
    fake.blobs.clear();
    fake.failWrites = 0;
    fake.pruned = 0;
    persist.mockClear();
    useSession.setState({ enabled: true, problem: null });
    vi.stubGlobal('navigator', { storage: { persist, persisted: async () => false } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('recognises the browsers’ quota errors', () => {
    expect(isQuotaError(quota())).toBe(true);
    expect(isQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError(new Error('other'))).toBe(false);
  });

  it('frees the previous backup’s versions and tries once more', async () => {
    await oneTab('x.pdf');
    fake.blobs.set('doc-old-version', new Uint8Array(10));
    fake.failWrites = 1;
    expect(await flushSession()).toBe(true);
    expect(useSession.getState().problem).toBeNull();
    expect(fake.blobs.has('doc-old-version')).toBe(false);
    expect([...fake.blobs.values()]).toEqual([S().bytes]);
    expect(errorToasts()).toEqual([]);
    // Unsaved changes are in the backup: the browser is asked to keep it.
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('warns once while it stays full, and says when it works again', async () => {
    await oneTab('y.pdf', { pages: 2 });
    fake.failWrites = 1000;
    expect(await flushSession()).toBe(false);
    expect(useSession.getState().problem).toBe('full');
    useStore.setState({ dirty: true, bytes: await makeDoc(3) });
    await saveSession();
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0]).toMatch(/storage is full/);
    fake.failWrites = 0;
    expect(await flushSession()).toBe(true);
    expect(useSession.getState().problem).toBeNull();
    expect(S().toasts.at(-1)?.msg).toMatch(/works again/);
  });

  it('reports nothing backed up while the backup is off', async () => {
    await oneTab('z.pdf');
    useSession.setState({ enabled: false });
    expect(await flushSession()).toBe(false);
    expect(fake.blobs.size).toBe(0);
  });
});
