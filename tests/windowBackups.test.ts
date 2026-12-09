/**
 * Several app windows at once: each keeps its own session backup and never deletes another
 * window's documents; a new window takes over the backups of windows that were closed or
 * crashed, but not of those still open (store/session with Web Locks).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The session backup's IndexedDB, shared by every window, in memory.
const fake = vi.hoisted(() => ({ kv: new Map<string, unknown>(), blobs: new Map<string, Uint8Array>() }));
vi.mock('../src/lib/sessionDb', () => ({
  getValue: async (k: string) => fake.kv.get(k),
  setValue: async (k: string, v: unknown) => void fake.kv.set(k, structuredClone(v)),
  deleteValue: async (k: string) => void fake.kv.delete(k),
  valueKeys: async () => [...fake.kv.keys()],
  getBlob: async (id: string) => fake.blobs.get(id),
  putBlob: async (id: string, b: Uint8Array) => void fake.blobs.set(id, b),
  blobKeys: async () => [...fake.blobs.keys()],
  deleteBlobs: async (ids: Iterable<string>) => {
    for (const id of ids) fake.blobs.delete(id);
  },
  clearAll: async () => {
    fake.kv.clear();
    fake.blobs.clear();
  },
}));

/** The browser's lock manager: which window holds which lock. */
const holders = new Map<string, string>();

function locksFor(win: string) {
  return {
    request: async (name: string, opts: { ifAvailable?: boolean; signal?: AbortSignal }, cb: (lock: unknown) => unknown) => {
      if (holders.has(name)) {
        if (opts.signal) throw new DOMException('Timed out', 'AbortError');
        return cb(null);
      }
      holders.set(name, win);
      void cb({ name }); // held until the window closes
    },
    query: async () => ({ held: [...holders.keys()].map((name) => ({ name })) }),
  };
}

/** sessionStorage of each browser tab, which survives its reloads. */
const tabStorage = new Map<string, Map<string, string>>();

interface Win {
  id: string;
  useStore: typeof import('../src/store/store').useStore;
  session: typeof import('../src/store/session');
  restored: { doc: { fileName: string } }[];
}

/** Start the app in browser tab `id` (again, after a reload or a crash). */
async function openWindow(id: string): Promise<Win> {
  vi.resetModules();
  const storage = tabStorage.get(id) ?? new Map<string, string>();
  tabStorage.set(id, storage);
  vi.stubGlobal('navigator', { locks: locksFor(id) });
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
  });
  const { useStore } = await import('../src/store/store');
  const session = await import('../src/store/session');
  const win: Win = { id, useStore, session, restored: [] };
  useStore.setState({ restoreTabs: (docs) => void win.restored.push(...(docs as Win['restored'])) });
  session.useSession.setState({ enabled: true, problem: null });
  await session.restoreSession();
  return win;
}

/** The window's (only) tab shows `name`, with unsaved changes, or nothing. */
function show(w: Win, name: string | null) {
  vi.stubGlobal('navigator', { locks: locksFor(w.id) });
  const bytes = name ? new TextEncoder().encode(`%PDF ${name}`) : null;
  w.useStore.setState({ fileName: name ?? '', bytes, originalBytes: bytes, pageIds: bytes ? ['p1'] : [], annotations: {}, formValues: {}, dirty: !!name, encryption: null, security: null });
}

/** The window is closed or crashes: its locks are released, its storage is gone. */
function close(w: Win, o: { reload?: boolean } = {}) {
  for (const [name, holder] of [...holders]) if (holder === w.id) holders.delete(name);
  if (!o.reload) tabStorage.delete(w.id);
}

const docsIn = (key: string) => ((fake.kv.get(key) as { tabs: { doc: { fileName: string }; bytes: string }[] } | undefined)?.tabs ?? []).map((t) => t.doc.fileName);
const backupKeys = () => [...fake.kv.keys()].filter((k) => k.startsWith('session'));
const storedIds = (key: string) => ((fake.kv.get(key) as { tabs: { bytes: string }[] } | undefined)?.tabs ?? []).map((t) => t.bytes);

describe('session backups of several windows', () => {
  beforeEach(() => {
    fake.kv.clear();
    fake.blobs.clear();
    holders.clear();
    tabStorage.clear();
  });

  it('keeps a backup per window and never deletes the other window’s documents', async () => {
    const a = await openWindow('A');
    show(a, 'a.pdf');
    await a.session.saveSession();
    const b = await openWindow('B');
    // A is still open: B does not take over its backup.
    expect(b.restored).toEqual([]);
    show(b, 'b.pdf');
    await b.session.saveSession();

    const keys = backupKeys();
    expect(keys).toHaveLength(2);
    expect(keys.map(docsIn).sort()).toEqual([['a.pdf'], ['b.pdf']]);
    for (const k of keys) for (const id of storedIds(k)) expect(fake.blobs.has(id), id).toBe(true);

    // B closes its document: only B's backup goes, A's documents stay.
    show(b, null);
    await b.session.saveSession();
    expect(backupKeys().map(docsIn)).toEqual([['a.pdf']]);
    for (const id of storedIds(backupKeys()[0])) expect(fake.blobs.has(id)).toBe(true);
  });

  it('restores the backup of a crashed window in the next one, but not of a window still open', async () => {
    const a = await openWindow('A');
    show(a, 'a.pdf');
    await a.session.saveSession();
    const b = await openWindow('B');
    show(b, 'b.pdf');
    await b.session.saveSession();

    close(a); // crash
    const c = await openWindow('C');
    expect(c.restored.map((d) => d.doc.fileName)).toEqual(['a.pdf']);

    // C keeps the taken-over document in its own backup and drops A's.
    show(c, 'a.pdf');
    await c.session.saveSession();
    expect(backupKeys().map(docsIn).sort()).toEqual([['a.pdf'], ['b.pdf']]);
    for (const k of backupKeys()) for (const id of storedIds(k)) expect(fake.blobs.has(id), id).toBe(true);
  });

  it('gets its own documents back after a reload', async () => {
    const a = await openWindow('A');
    show(a, 'a.pdf');
    await a.session.saveSession();
    const b = await openWindow('B');
    show(b, 'b.pdf');
    await b.session.saveSession();

    close(b, { reload: true });
    const again = await openWindow('B');
    expect(again.restored.map((d) => d.doc.fileName)).toEqual(['b.pdf']);
    // Same slot as before: still two backups, nothing taken over from A.
    expect(backupKeys()).toHaveLength(2);
  });

  it('takes over the backup of the version before window slots', async () => {
    fake.blobs.set('doc-old-1', new Uint8Array([1]));
    fake.blobs.set('doc-old-unused', new Uint8Array([2]));
    fake.kv.set('session', { version: 1, tabs: [{ doc: { fileName: 'old.pdf', dirty: true }, bytes: 'doc-old-1', original: null }], active: 0, savedAt: 1 });
    const a = await openWindow('A');
    expect(a.restored.map((d) => d.doc.fileName)).toEqual(['old.pdf']);
    // Documents no backup refers to are cleaned up; the restored one stays.
    expect([...fake.blobs.keys()]).toEqual(['doc-old-1']);
  });

  it('cleans up what closed windows left behind, but not what open windows are writing', async () => {
    await openWindow('A');
    fake.blobs.set('wdead~x-0', new Uint8Array([1])); // a closed window's leftover
    const aSlot = tabStorage.get('A')!.get('pdf-xploder.window-slot')!;
    fake.blobs.set(`${aSlot}~y-0`, new Uint8Array([2])); // stored by A, backup not written yet
    await openWindow('B');
    expect(fake.blobs.has('wdead~x-0')).toBe(false);
    expect(fake.blobs.has(`${aSlot}~y-0`)).toBe(true);
  });
  it('gives a window started with the backup off a slot of its own for when it is turned on', async () => {
    vi.resetModules();
    const storage = new Map<string, string>();
    tabStorage.set('A', storage);
    vi.stubGlobal('navigator', { locks: locksFor('A') });
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) });
    const { useStore } = await import('../src/store/store');
    const session = await import('../src/store/session');
    session.useSession.setState({ enabled: false, problem: null });
    await session.restoreSession();
    const a: Win = { id: 'A', useStore, session, restored: [] };
    // Turned on later (here or in another window): its backup goes to its own slot.
    session.useSession.setState({ enabled: true });
    show(a, 'a.pdf');
    await session.saveSession();
    expect(backupKeys()).toEqual([expect.stringMatching(/^session:/)]);
    // A second window does not take it over while A is open.
    const b = await openWindow('B');
    expect(b.restored).toEqual([]);
    expect(backupKeys().map(docsIn)).toContainEqual(['a.pdf']);
  });
  it('writes its documents again when another window deleted them', async () => {
    // A window of the version before slots prunes every document its own backup does not use.
    const a = await openWindow('A');
    show(a, 'a.pdf');
    await a.session.saveSession();
    const [id] = storedIds([...fake.kv.keys()].find((k) => k.startsWith('session:'))!);
    fake.blobs.clear();
    a.useStore.setState({ dirty: true });
    await a.session.saveSession();
    expect(fake.blobs.has(id)).toBe(true);
  });
});
