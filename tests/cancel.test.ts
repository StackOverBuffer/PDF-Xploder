/**
 * Cancel for long commands: the progress panel's Cancel (cancelRun) stops a command at its
 * next progress report or commit, leaves the document as it was, and says so once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
vi.mock('../src/lib/download', async (orig) => ({ ...(await orig<typeof import('../src/lib/download')>()), downloadBlob: vi.fn() }));

import { PDFDocument } from '@cantoo/pdf-lib';
import { allowCancel, cancelRun, checkCancelled, isCancelled, reportProgress, useStore } from '../src/store/store';
import { downloadBlob } from '../src/lib/download';
import { exportPdfA } from '../src/store/pdfaCommands';
import { repairDocument } from '../src/store/repairCommands';
import { lastMessage, makeDoc, nodePdfjs, openFresh, S } from './storeHarness';

await nodePdfjs();

/** Press Cancel as soon as the running command offers it. */
function cancelWhenOffered() {
  return useStore.subscribe((s) => {
    if (s.cancellable && !s.cancelling) cancelRun();
  });
}

let stop: (() => void) | null = null;
afterEach(() => {
  stop?.();
  stop = null;
});

describe('cancelling a command', () => {
  it('stops at the next progress report, says so once and resets the busy state', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const steps: number[] = [];
    const r = await S().run('Compressing document…', async (signal) => {
      for (let i = 0; i < 10; i++) {
        reportProgress(i, 10);
        steps.push(i);
        expect(S().cancellable).toBe(true);
        if (i === 2) cancelRun();
        if (i === 2) expect(signal.aborted).toBe(true);
      }
      return 'done';
    });
    expect(r).toBeUndefined();
    expect(steps).toEqual([0, 1, 2]);
    expect(lastMessage()).toMatchObject({ msg: 'Cancelled.', kind: 'info' });
    expect(error).not.toHaveBeenCalled();
    expect(S()).toMatchObject({ busy: null, progress: null, cancellable: false, cancelling: false });
    error.mockRestore();
  });

  it('offers no Cancel to a command that never checks for it', async () => {
    await S().run('Saving…', async (signal) => {
      cancelRun();
      expect(signal.aborted).toBe(false);
      expect(S().cancellable).toBe(false);
      expect(() => checkCancelled()).not.toThrow();
    });
  });

  it('lets a nested command share the Cancel of the outer one', async () => {
    const after: string[] = [];
    await S().run('Cleaning up scans…', async () => {
      allowCancel();
      await S().run('Inserting…', async () => {
        cancelRun();
        checkCancelled();
        after.push('inner went on');
      });
      after.push('outer went on');
      checkCancelled();
      after.push('outer passed the check');
    });
    expect(after).toEqual(['outer went on']);
    expect(S().toasts.filter((t) => t.msg === 'Cancelled.')).toHaveLength(1);
  });

  it('recognises aborts from the browser and the worker', () => {
    expect(isCancelled(new DOMException('x', 'AbortError'))).toBe(true);
    expect(isCancelled(Object.assign(new Error('Cancelled.'), { name: 'AbortError' }))).toBe(true);
    expect(isCancelled(new Error('Cancelled.'))).toBe(false);
  });
});

describe('cancelling real commands', () => {
  it('a cancelled repair commits nothing, even when the work itself had finished', async () => {
    const plain = await (await PDFDocument.load(await makeDoc(2))).save({ useObjectStreams: false });
    const s = Array.from(plain, (c) => String.fromCharCode(c)).join('');
    const at = s.indexOf('4 0 obj');
    await openFresh(Uint8Array.from(s.slice(0, at) + '%%%%%%%%%%\n' + s.slice(at), (c) => c.charCodeAt(0)));
    const before = S().bytes;
    const history = S().past.length;
    stop = cancelWhenOffered();
    expect(await repairDocument()).toBeUndefined();
    expect(S().bytes).toBe(before);
    expect(S().past).toHaveLength(history);
    expect(lastMessage()?.msg).toBe('Cancelled.');
  });

  it('a cancelled PDF/A export downloads nothing', async () => {
    await openFresh(await makeDoc(2));
    vi.mocked(downloadBlob).mockClear();
    stop = cancelWhenOffered();
    await exportPdfA('2B');
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(lastMessage()?.msg).toBe('Cancelled.');
  });

  it('PDF/A still saves when nobody cancels', async () => {
    await openFresh(await makeDoc(1));
    vi.mocked(downloadBlob).mockClear();
    await exportPdfA('2B');
    expect(downloadBlob).toHaveBeenCalledTimes(1);
  });
});
