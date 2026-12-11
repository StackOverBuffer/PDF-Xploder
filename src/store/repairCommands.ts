/** File › Repair: rebuild a damaged document's index and structure (see lib/repair). */
import { allowCancel, checkCancelled, useStore } from './store';
import { buildOutput } from './commands';
import { ops } from '../lib/worker';
import type { RepairReport } from '../lib/repair';

const S = () => useStore.getState();

export interface RepairOutcome {
  report: RepairReport;
  /** The open document was replaced by the repaired one (false: nothing needed repair). */
  applied: boolean;
}

/** Open `bytes` in place of the current document, as an unsaved change to the same file. */
async function reopen(bytes: Uint8Array) {
  checkCancelled();
  const { fileName, fileHandle, fileStamp } = S();
  await S().openDocument(bytes, fileName, { handle: fileHandle, stamp: fileStamp });
  if (S().bytes === bytes || S().originalBytes === bytes) useStore.setState({ dirty: true, cleanMark: null });
}

/**
 * Repair the open document. An editable document keeps its comments and form values and the
 * repair can be undone; a read-only one (pdf-lib could not use it) is reopened from the
 * repaired file, which makes it editable.
 */
export async function repairDocument(): Promise<RepairOutcome | undefined> {
  if (!S().bytes || !S().pdf) return undefined;
  return S().run('Repairing document…', async () => {
    allowCancel();
    const { bytes, report } = await ops.repairPdf(S().bytes!);
    if (!report.damaged) return checkAsOpened(report);
    const s = S();
    if (s.editable && report.pages === s.pageIds.length) {
      await s.commitBytes(bytes);
    } else if (s.editable) {
      // The repair found a different set of pages than the viewer showed: start over from the
      // repaired file with the comments and form values written in, so they are not lost.
      const full = await ops.repairPdf(await buildOutput());
      await reopen(full.bytes);
    } else {
      await reopen(bytes);
    }
    return { report, applied: true };
  });
}

/**
 * The working copy is intact, but it may be a rewrite of a damaged file (opening a file with
 * comments or fields hands it to the editor, which rebuilds it). Save writes the opened file
 * back unchanged while nothing was edited, damage included: check that file, and if it is
 * damaged, mark the document changed so that Save writes the rebuilt copy instead.
 */
async function checkAsOpened(intact: RepairReport): Promise<RepairOutcome> {
  const s = S();
  const original = s.originalBytes;
  if (!original || original === s.bytes || s.dirty || s.savedOnce || s.encryption?.encrypted) return { report: intact, applied: false };
  const { report } = await ops.repairPdf(original).catch(() => ({ report: intact }));
  checkCancelled();
  if (!report.damaged || report.pages !== s.pageIds.length) return { report: intact, applied: false };
  // Undo cannot bring back the damaged file on disk: the document stays unsaved.
  useStore.setState({ dirty: true, cleanMark: null });
  return { report, applied: true };
}
