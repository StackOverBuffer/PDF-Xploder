import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from '@cantoo/pdf-lib';
import {
  BatchCancelled, BatchSkip, batchSummary, batesStep, compressStep, looksLikePdf, outputNames, prepareInput, runBatch, watermarkStep,
  type BatchInput, type BatchStep,
} from '../src/lib/batch';
import { removePageMarks, type BatesOptions } from '../src/lib/organize';
import { ALL_PERMISSIONS, encrypt, inspectEncryption, opensWith } from '../src/lib/security';
import { zip, zipParts } from '../src/lib/zip';
import type { ImageCodec } from '../src/lib/optimize';

async function pdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([300, 400]).drawText(`Page ${i + 1}`, { x: 40, y: 300, size: 18 });
  return doc.save();
}

const input = (name: string, bytes: Uint8Array): BatchInput => ({ name, read: async () => bytes });
const never = () => new AbortController().signal;
const pass: BatchStep = async (bytes) => ({ bytes });

describe('batch inputs', () => {
  it('recognises PDF files by their header', async () => {
    expect(looksLikePdf(await pdf(1))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode('hello'))).toBe(false);
  });

  it('keeps the file names and numbers repeats', () => {
    expect(outputNames(['a.pdf', 'b.pdf', 'A.pdf', 'dir/a.pdf', 'x'])).toEqual(['a.pdf', 'b.pdf', 'A (2).pdf', 'a (3).pdf', 'x']);
  });

  it('skips files that need a password or forbid changes, and keeps the encryption of the others', async () => {
    const plain = await pdf(1);
    const locked = await encrypt(plain, { userPassword: 'secret', ownerPassword: 'owner', permissions: ALL_PERMISSIONS, algorithm: 'AES-256' });
    await expect(prepareInput(locked)).rejects.toBeInstanceOf(BatchSkip);
    const restricted = await encrypt(plain, { userPassword: '', ownerPassword: 'owner', permissions: { ...ALL_PERMISSIONS, modifying: false }, algorithm: 'AES-256' });
    await expect(prepareInput(restricted)).rejects.toThrow(/does not allow/);
    const open = await encrypt(plain, { userPassword: '', ownerPassword: 'owner', permissions: ALL_PERMISSIONS, algorithm: 'AES-128' });
    const prepared = await prepareInput(open);
    expect((await inspectEncryption(prepared.bytes)).encrypted).toBe(false);
    const out = await prepared.restore(prepared.bytes);
    expect((await inspectEncryption(out)).encrypted).toBe(true);
    expect(await opensWith(out, '')).toBe(true);
    expect(await opensWith(out, 'owner')).toBe(true);
  });
});

describe('runBatch', () => {
  it('goes on after a failed file and reports each file', async () => {
    const files = [input('one.pdf', await pdf(1)), input('notes.txt', new TextEncoder().encode('not a pdf')), input('two.pdf', await pdf(2)), input('one.pdf', await pdf(1))];
    let calls = 0;
    const step: BatchStep = async (bytes, ctx) => {
      calls++;
      if (ctx.index === 2) throw new Error('Something specific went wrong.');
      return { bytes: new Uint8Array([...bytes, 32]), detail: 'ok' };
    };
    const updates: string[][] = [];
    const r = await runBatch(files, step, { signal: never(), onUpdate: (s) => updates.push(s.map((x) => x.status)) });
    expect(calls).toBe(3);
    expect(r.states.map((s) => s.status)).toEqual(['done', 'skipped', 'failed', 'done']);
    expect(r.states[1].detail).toBe('Not a PDF file');
    expect(r.states[2].detail).toBe('Something specific went wrong.');
    expect(r.entries.map((e) => e.name)).toEqual(['one.pdf', 'one (2).pdf']);
    expect(updates[0]).toEqual(['queued', 'queued', 'queued', 'queued']);
    expect(batchSummary(r.states)).toBe('2 done · 1 skipped · 1 failed');
  });

  it('replaces library errors with a readable message', async () => {
    const r = await runBatch([input('a.pdf', await pdf(1))], async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'x')");
    }, { signal: never() });
    expect(r.states[0].status).toBe('failed');
    expect(r.states[0].detail).not.toMatch(/undefined/);
  });

  it('stops at the next file when cancelled', async () => {
    const ac = new AbortController();
    const files = await Promise.all([1, 2, 3].map(async (n) => input(`${n}.pdf`, await pdf(1))));
    const step: BatchStep = async (bytes, ctx) => {
      if (ctx.index === 0) ac.abort();
      if (ctx.index === 1) throw new BatchCancelled();
      return { bytes };
    };
    const r = await runBatch(files, step, { signal: ac.signal });
    expect(r.cancelled).toBe(true);
    expect(r.states.map((s) => s.status)).toEqual(['done', 'cancelled', 'cancelled']);
    expect(r.entries).toHaveLength(1);
  });

  it('hands back an unchanged file as it was read', async () => {
    const bytes = await pdf(1);
    const r = await runBatch([input('a.pdf', bytes)], pass, { signal: never() });
    expect(r.entries[0].data).toBe(bytes);
  });
});

describe('batch steps', () => {
  it('numbers Bates pages continuously across the files', async () => {
    const add = vi.fn(async (bytes: Uint8Array, _o: BatesOptions) => bytes);
    const step = batesStep({ prefix: 'ACME-', suffix: '', start: 7, digits: 4, position: 'bottom-right', fontSize: 9, color: '#000000', margin: 24 }, add);
    const ctx = { index: 0, signal: never(), progress: () => undefined };
    const a = await step(await pdf(3), ctx);
    const b = await step(await pdf(2), ctx);
    expect(add.mock.calls.map((c) => [c[1].start, c[1].pages])).toEqual([[7, [0, 1, 2]], [10, [0, 1]]]);
    expect(a.detail).toBe('ACME-0007 – ACME-0009');
    expect(b.detail).toBe('ACME-0010 – ACME-0011');
  });

  it('writes removable Bates numbers and watermarks on every page', async () => {
    const ctx = { index: 0, signal: never(), progress: () => undefined };
    const bates = await batesStep({ prefix: 'X', suffix: '', start: 1, digits: 3, position: 'bottom-right', fontSize: 9, color: '#000000', margin: 24 })(await pdf(3), ctx);
    expect((await removePageMarks(bates.bytes, ['BatesN'])).removed).toBe(3);
    const wm = await watermarkStep({ text: 'DRAFT', fontSize: 40, color: '#ff0000', opacity: 0.3, angle: 45 })(await pdf(2), ctx);
    expect((await removePageMarks(wm.bytes, ['Watermark'])).removed).toBe(2);
    expect(() => watermarkStep({ text: ' ', fontSize: 40, color: '#ff0000', opacity: 0.3, angle: 45 })).toThrow();
  });

  it('keeps a file that compression does not make smaller', async () => {
    const codec: ImageCodec = { encodeJpeg: async () => null };
    const bytes = await pdf(1);
    const kept = await compressStep({}, codec, async (b) => ({ bytes: new Uint8Array(b.length + 10), smaller: false, report: { before: b.length, after: b.length + 10 } as never }))(bytes, { index: 0, signal: never(), progress: () => undefined });
    expect(kept.bytes).toBe(bytes);
    const real = await compressStep({ compressStreams: true, mergeDuplicates: true }, codec)(bytes, { index: 0, signal: never(), progress: () => undefined });
    expect((await PDFDocument.load(real.bytes)).getPageCount()).toBe(1);
  });
});

describe('zipParts', () => {
  it('holds the same bytes as zip', () => {
    const entries = [{ name: 'a.pdf', data: new Uint8Array([1, 2, 3]), date: new Date(2024, 0, 1) }];
    const parts = zipParts(entries);
    const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      joined.set(p, at);
      at += p.length;
    }
    expect(joined).toEqual(zip(entries));
  });
});
