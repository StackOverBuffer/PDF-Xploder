/**
 * Cancel stops the background worker (cancelWorkerJobs): only the cancelled command's calls
 * fail; older background calls run again on a fresh worker, and threads waiting for a
 * document the worker held get an answer instead of waiting for ever.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** A worker that answers only when told to. */
class FakeWorker {
  static all: FakeWorker[] = [];
  posted: { data: { id?: number; fn?: string; share?: string }; ports: MessagePort[] }[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(data: { id?: number; fn?: string }, transfer: unknown[] = []) {
    this.posted.push({ data, ports: transfer.filter((t): t is MessagePort => t instanceof MessagePort) });
  }
  terminate() {
    this.terminated = true;
  }
  reply(id: number, result: unknown, has: string[] = []) {
    this.onmessage?.({ data: { id, ok: true, result, has } });
  }
}

let w: typeof import('../src/lib/worker');
beforeAll(async () => {
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('document', { documentElement: {} });
  vi.resetModules();
  w = await import('../src/lib/worker');
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const last = (fw: FakeWorker) => fw.posted[fw.posted.length - 1].data;

describe('cancelling work in the background worker', () => {
  it("fails only the cancelled command's calls and sends older ones to a fresh worker", async () => {
    const bytes = new Uint8Array(10);
    const background = w.ops.editablePageCount(bytes);
    const first = FakeWorker.all.at(-1)!;
    const since = w.workerCallCount();
    const job = w.ops.repairPdf(bytes);
    const backup = w.db.putBlob('doc-1', bytes);
    w.cancelWorkerJobs(since);

    await expect(job).rejects.toMatchObject({ name: 'AbortError' });
    expect(first.terminated).toBe(true);
    const fresh = FakeWorker.all.at(-1)!;
    expect(fresh).not.toBe(first);
    expect(fresh.posted.map((p) => p.data.fn)).toEqual(['editablePageCount', 'putBlob']);
    fresh.reply(fresh.posted[0].data.id!, 3);
    fresh.reply(fresh.posted[1].data.id!, undefined);
    expect(await background).toBe(3);
    await expect(backup).resolves.toBeUndefined();
  });

  it('answers a thread waiting for a document the worker held', async () => {
    const big = new Uint8Array(8_000_001);
    const meta = w.ops.getMetadata(big);
    const fw = FakeWorker.all.at(-1)!;
    // The worker now keeps the document (by the key it was sent with).
    const sent = fw.posted.at(-1)!.data as unknown as { id: number; keys: Record<number, string> };
    fw.reply(sent.id, {}, [sent.keys[0]]);
    await meta;

    const since = w.workerCallCount();
    const job = w.ops.repairPdf(big);
    const copy = w.copyFromWorker(big);
    expect(last(fw).share).toBe(sent.keys[0]);
    w.cancelWorkerJobs(since);
    await expect(job).rejects.toMatchObject({ name: 'AbortError' });
    expect(await copy).toBeNull();
  });
});
