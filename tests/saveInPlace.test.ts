import { describe, expect, it, vi, beforeEach } from 'vitest';

const downloads: string[] = [];
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (_data: Uint8Array, name: string) => void downloads.push(name),
}));

// The bytes here are a stand-in, not a readable PDF: the check of saved files (saveCheck.test.ts)
// would stop every rebuilt save.
vi.mock('../src/lib/saveCheck', async (orig) => ({
  ...(await orig<typeof import('../src/lib/saveCheck')>()),
  checkSavedFile: async () => null,
}));

const { useStore } = await import('../src/store/store');
const { save } = await import('../src/store/commands');
const { useAsk } = await import('../src/lib/ask');

/** The answers to give the app's questions ('ok', 'alt' or null for Cancel), and what was asked. */
const answers: (string | boolean | null)[] = [];
const asked: string[] = [];
useAsk.subscribe((st) => {
  for (const q of st.queue) {
    asked.push(q.title ?? '');
    q.resolve(answers.length ? answers.shift()! : null);
  }
});
const S = () => useStore.getState();

/** A FileSystemFileHandle stand-in that records what was written. */
function fakeHandle(name: string, o: { permission?: PermissionState; failWrite?: boolean; disk?: { lastModified: number; size: number } | 'missing' } = {}) {
  const written: Uint8Array[] = [];
  const handle = {
    kind: 'file',
    name,
    ...(o.disk && {
      getFile: async () => {
        if (o.disk === 'missing') throw new DOMException('gone', 'NotFoundError');
        return o.disk;
      },
    }),
    queryPermission: async () => o.permission ?? 'granted',
    requestPermission: async () => o.permission ?? 'granted',
    createWritable: async () => ({
      write: async (d: Uint8Array) => {
        if (o.failWrite) throw new Error('disk full');
        written.push(d);
        if (o.disk && o.disk !== 'missing') o.disk = { lastModified: o.disk.lastModified + 1000, size: d.length };
      },
      close: async () => {},
      abort: async () => {},
    }),
  };
  return { handle: handle as unknown as FileSystemFileHandle, written };
}

const bytes = new Uint8Array([37, 80, 68, 70]);
const openFake = (handle: FileSystemFileHandle | null, fileStamp: { lastModified: number; size: number } | null = null) =>
  useStore.setState({ fileName: 'a.pdf', bytes, originalBytes: bytes, dirty: false, savedOnce: false, fileHandle: handle, fileStamp, signatures: [] });

describe('save in place', () => {
  beforeEach(() => {
    downloads.length = 0;
    answers.length = 0;
    asked.length = 0;
  });

  it('writes back to the opened file', async () => {
    const { handle, written } = fakeHandle('a.pdf');
    openFake(handle);
    await save();
    expect(written).toEqual([bytes]);
    expect(downloads).toEqual([]);
    expect(S()).toMatchObject({ dirty: false, savedOnce: true, fileHandle: handle });
  });

  it('downloads when there is no handle or no write access', async () => {
    openFake(null);
    await save();
    const { handle, written } = fakeHandle('a.pdf', { permission: 'denied' });
    openFake(handle);
    await save();
    expect(written).toEqual([]);
    expect(downloads).toEqual(['a.pdf', 'a.pdf']);
  });

  it('falls back to a download when writing fails', async () => {
    const { handle } = fakeHandle('a.pdf', { failWrite: true });
    openFake(handle);
    await save();
    expect(downloads).toEqual(['a.pdf']);
    expect(S().toast?.kind).toBe('error');
  });

  it('writes without asking when the file is as it was opened, and remembers it as saved', async () => {
    const disk = { lastModified: 100, size: 4 };
    const { handle, written } = fakeHandle('a.pdf', { disk });
    openFake(handle, { ...disk });
    await save();
    expect(asked).toEqual([]);
    expect(written).toHaveLength(1);
    // The next Save compares with the file as this save left it.
    expect(S().fileStamp).toEqual({ lastModified: 1100, size: 4 });
    await save();
    expect(asked).toEqual([]);
    expect(written).toHaveLength(2);
  });

  it('asks before overwriting a file that changed on disk since it was opened', async () => {
    const { handle, written } = fakeHandle('a.pdf', { disk: { lastModified: 200, size: 9 } });
    openFake(handle, { lastModified: 100, size: 4 });
    await save(); // Cancel
    expect(asked).toEqual(['File changed on disk']);
    expect(written).toEqual([]);
    expect(downloads).toEqual([]);
    answers.push(true); // Overwrite
    await save();
    expect(written).toEqual([bytes]);
    expect(S().savedOnce).toBe(true);
  });

  it('offers Save As instead of overwriting the changed file', async () => {
    const { handle, written } = fakeHandle('a.pdf', { disk: { lastModified: 200, size: 4 } });
    openFake(handle, { lastModified: 100, size: 4 });
    answers.push('alt', 'b'); // Save as, then the name (no save picker here: a download)
    await save();
    expect(asked).toEqual(['File changed on disk', 'Save as']);
    expect(written).toEqual([]);
    expect(downloads).toEqual(['b.pdf']);
    // Later saves no longer go to the changed file.
    expect(S().fileHandle).toBeNull();
  });

  it('asks where to save when the file was moved or deleted', async () => {
    const { handle, written } = fakeHandle('a.pdf', { disk: 'missing' });
    openFake(handle, { lastModified: 100, size: 4 });
    await save();
    expect(asked).toEqual(['File not found']);
    expect(written).toEqual([]);
  });

  it('saves under a new name when the file was moved or deleted', async () => {
    const { handle, written } = fakeHandle('a.pdf', { disk: 'missing' });
    openFake(handle, { lastModified: 100, size: 4 });
    answers.push(true, 'b'); // Save as, then the name (no save picker here: a download)
    await save();
    expect(asked).toEqual(['File not found', 'Save as']);
    expect(written).toEqual([]);
    expect(downloads).toEqual(['b.pdf']);
  });

  it('keeps writing as before when it has nothing to compare with', async () => {
    // A backup from an older version, without the file's date and size.
    const { handle, written } = fakeHandle('a.pdf', { disk: { lastModified: 200, size: 9 } });
    openFake(handle, null);
    await save();
    expect(asked).toEqual([]);
    expect(written).toEqual([bytes]);
  });
});
