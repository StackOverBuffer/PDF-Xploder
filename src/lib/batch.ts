/**
 * Batch processing: one action over many files, one at a time (so only one input and
 * its result are in memory besides the finished outputs), with a status per file.
 * A file that fails does not stop the others. The steps (compress, watermark, Bates
 * numbers, OCR) are bytes → bytes functions; the browser glue is store/batchCommands.
 */
import { compressPdf, formatSize, type ImageCodec, type OptimizeOptions } from './optimize';
import { addBates, addWatermarkMark, batesLabel, type BatesOptions } from './organize';
import type { WatermarkOptions } from './pdfOps';
import { containsAscii, decrypt, inspectEncryption, opensWith, reencryptLike, restrictsEditing } from './security';
import { tf, tr } from './i18n';
import { loadForEdit } from './pageTree';
import { userMessage } from './errors';
import type { ZipEntry } from './zip';

export type BatchStatus = 'queued' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';

export interface BatchItemState {
  status: BatchStatus;
  /** 0–1 for the file being processed. */
  progress: number;
  /** A short, readable note: what was done, or why it was skipped or failed. */
  detail?: string;
}

export interface BatchInput {
  name: string;
  /** Read only when the file's turn comes. */
  read(): Promise<Uint8Array>;
}

export interface StepContext {
  index: number;
  signal: AbortSignal;
  progress(p: number): void;
  /** A note shown while the file is being processed (e.g. "Loading OCR engine…"); undefined clears it. */
  note?(text: string | undefined): void;
}

export interface StepOutput {
  bytes: Uint8Array;
  detail?: string;
  /** Keep the original file unless the finished result (re-encrypted where the input was) is smaller. */
  onlyIfSmaller?: boolean;
  /** Called once the file is finished and in the archive (a step's state moves on only then). */
  commit?: () => void;
}

/** One action applied to one (unencrypted) file. */
export type BatchStep = (bytes: Uint8Array, ctx: StepContext) => Promise<StepOutput>;

/** Thrown by a step (or the input check) to skip a file with a reason rather than fail it. */
export class BatchSkip extends Error {
  name = 'BatchSkip';
}

/** Thrown by a step that stopped because the run was cancelled. */
export class BatchCancelled extends Error {
  name = 'BatchCancelled';
}

/** Whether the bytes start like a PDF (the header may follow some junk, as readers allow). */
export function looksLikePdf(bytes: Uint8Array): boolean {
  return containsAscii(bytes.subarray(0, 1024), '%PDF-');
}

/**
 * Plain bytes to work on, and how to put the encryption back on the result. Files
 * that need a password to open, or whose author does not allow changes, are skipped.
 */
export async function prepareInput(bytes: Uint8Array): Promise<{ bytes: Uint8Array; restore: (out: Uint8Array) => Promise<Uint8Array> }> {
  if (!looksLikePdf(bytes)) throw new BatchSkip(tr('Not a PDF file'));
  // Every action rewrites the file, which makes a digital signature invalid.
  if (containsAscii(bytes, '/ByteRange')) throw new BatchSkip(tr('Digitally signed: a change would make the signature invalid'));
  const keep = async (out: Uint8Array) => out;
  const info = await inspectEncryption(bytes);
  if (!info.encrypted) return { bytes, restore: keep };
  if (!(await opensWith(bytes, ''))) throw new BatchSkip(tr('Needs a password to open'));
  if (restrictsEditing(info.permissions)) throw new BatchSkip(tr('The author does not allow changes to this file'));
  // Opens without a password and allows changes: work on a plain copy and encrypt the result the same way.
  return { bytes: await decrypt(bytes, ''), restore: (out) => reencryptLike(out, bytes, '') };
}

/** Archive names: the input names, with " (2)", " (3)"… where two files share a name. */
export function outputNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const name = raw.replace(/^.*[\\/]/, '') || 'document.pdf';
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let out = name;
    for (let k = 2; used.has(out.toLowerCase()); k++) out = `${stem} (${k})${ext}`;
    used.add(out.toLowerCase());
    return out;
  });
}

export interface BatchResult {
  /** The processed files, in input order, named as the inputs. */
  entries: ZipEntry[];
  states: BatchItemState[];
  cancelled: boolean;
}

/**
 * Apply `step` to every file in turn. `onUpdate` gets the full list of states after
 * every change. Skipped, failed and cancelled files are left out of the result.
 */
export async function runBatch(
  files: BatchInput[],
  step: BatchStep,
  hooks: { signal: AbortSignal; onUpdate?: (states: BatchItemState[]) => void },
): Promise<BatchResult> {
  const states: BatchItemState[] = files.map(() => ({ status: 'queued', progress: 0 }));
  const names = outputNames(files.map((f) => f.name));
  const entries: ZipEntry[] = [];
  const report = () => hooks.onUpdate?.(states.map((s) => ({ ...s })));
  const set = (i: number, s: Partial<BatchItemState>) => {
    states[i] = { ...states[i], ...s };
    report();
  };
  report();
  for (let i = 0; i < files.length; i++) {
    if (hooks.signal.aborted) {
      set(i, { status: 'cancelled', progress: 0, detail: undefined });
      continue;
    }
    set(i, { status: 'running', progress: 0 });
    try {
      const original = await files[i].read();
      const input = await prepareInput(original);
      const out = await step(input.bytes, {
        index: i,
        signal: hooks.signal,
        progress: (p) => set(i, { progress: Math.max(0, Math.min(1, p)) }),
        note: (text) => set(i, { detail: text }),
      });
      let bytes = out.bytes === input.bytes ? original : await input.restore(out.bytes);
      let detail = out.detail;
      if (out.onlyIfSmaller && bytes !== original && bytes.length >= original.length) {
        bytes = original;
        detail = tr('Already as small as these settings make it; kept unchanged');
      } else if (out.onlyIfSmaller && bytes !== original) {
        detail = `${formatSize(original.length)} → ${formatSize(bytes.length)} (−${Math.round((1 - bytes.length / original.length) * 100)}%)`;
      }
      entries.push({ name: names[i], data: bytes });
      out.commit?.();
      set(i, { status: 'done', progress: 1, detail });
    } catch (e) {
      if (e instanceof BatchCancelled) set(i, { status: 'cancelled', progress: 0, detail: undefined });
      else if (e instanceof BatchSkip) set(i, { status: 'skipped', progress: 1, detail: e.message });
      else {
        console.error(`Batch: ${files[i].name}`, e);
        set(i, { status: 'failed', progress: 1, detail: tr(userMessage(e)) });
      }
    }
  }
  return { entries, states, cancelled: hooks.signal.aborted };
}

// ---------------------------------------------------------------- steps

/** Compress with the given options; a file that does not get smaller is kept as it is. */
export function compressStep(o: OptimizeOptions, codec: ImageCodec, compress = compressPdf): BatchStep {
  return async (bytes, ctx) => {
    const { bytes: out, report, smaller } = await compress(bytes, o, codec, (done, total) => ctx.progress(total ? done / total : 0));
    if (!smaller) return { bytes, detail: tr('Already as small as these settings make it; kept unchanged') };
    // The sizes shown are the finished file's against the original (runBatch), which for an
    // encrypted input differ from the decrypted copy the compression worked on.
    return { bytes: out, onlyIfSmaller: true, detail: `${formatSize(report.before)} → ${formatSize(report.after)}` };
  };
}

export type BatchWatermark = Omit<WatermarkOptions, 'pages'> & { under?: boolean };

/** A removable watermark on every page (as Organize › Watermark adds it). */
export function watermarkStep(o: BatchWatermark, add = addWatermarkMark): BatchStep {
  if (!o.text.trim()) throw new Error(tr('Enter the watermark text.'));
  return async (bytes) => ({ bytes: await add(bytes, { ...o, pages: 'all' }) });
}

export type BatchBates = Omit<BatesOptions, 'pages'>;

async function pageCount(bytes: Uint8Array): Promise<number> {
  return (await loadForEdit(bytes)).getPageCount();
}

/**
 * Bates numbers on every page, continuing from file to file in the order given. A file
 * that fails or is skipped uses no numbers.
 */
export function batesStep(o: BatchBates, add = addBates, count = pageCount): BatchStep {
  let next = o.start;
  return async (bytes) => {
    const n = await count(bytes);
    const out = await add(bytes, { ...o, start: next, pages: Array.from({ length: n }, (_, i) => i) });
    const detail = n > 1 ? `${batesLabel(o, next)} – ${batesLabel(o, next + n - 1)}` : n ? batesLabel(o, next) : undefined;
    // The numbers are used up only when the file is finished (re-encrypting it can still fail).
    return { bytes: out, detail, commit: () => { next += n; } };
  };
}

/** A one-line summary of a finished run. */
export function batchSummary(states: BatchItemState[]): string {
  const n = (s: BatchStatus) => states.filter((x) => x.status === s).length;
  const parts = [tf('{n} done', { n: n('done') })];
  if (n('skipped')) parts.push(tf('{n} skipped', { n: n('skipped') }));
  if (n('failed')) parts.push(tf('{n} failed', { n: n('failed') }));
  if (n('cancelled')) parts.push(tf('{n} cancelled', { n: n('cancelled') }));
  return parts.join(' · ');
}
