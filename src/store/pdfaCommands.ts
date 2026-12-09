/** Convert › PDF/A: save an archive copy of the document (loaded on demand). */
import { allowCancel, checkCancelled, reportProgress, useStore } from './store';
import { requirePermission } from './permissions';
import { buildOutput } from './commands';
import { canvasCodec, hasSignature } from './optimizeCommands';
import { ops } from '../lib/worker';
import { load } from '../lib/pdfOps';
import { convertToPdfA, savePdfA, type PdfALevel, type PdfAReport } from '../lib/pdfa/convert';
import { baseName, downloadBlob } from '../lib/download';
import { tf, tr } from '../lib/i18n';

const S = () => useStore.getState();

/** What changed, and what still keeps the copy from conforming, for the message after saving. */
export function describePdfA(r: PdfAReport): { text: string; ok: boolean } {
  const changes: string[] = [];
  if (r.fontsEmbedded.length) changes.push(tf('{n} font(s) embedded', { n: new Set(r.fontsEmbedded).size }));
  const actions = r.scriptsRemoved + r.actionsRemoved;
  if (actions) changes.push(tf('{n} script(s) or action(s) removed', { n: actions }));
  if (r.annotationsRemoved) changes.push(tf('{n} hidden or media comment(s) removed', { n: r.annotationsRemoved }));
  if (r.attachmentsRemoved) changes.push(tf('{n} attachment(s) removed', { n: r.attachmentsRemoved }));
  if (r.cmykConverted) changes.push(tr('CMYK colours converted to RGB'));
  const problems: string[] = [];
  const fonts = r.problems.filter((p) => p.kind === 'font');
  if (fonts.length) problems.push(tf('{n} font(s) could not be embedded', { n: fonts.length }));
  for (const p of r.problems) {
    if (p.kind === 'cmykImage') problems.push(tf('{n} CMYK image(s) could not be converted', { n: p.count }));
    if (p.kind === 'cmykOther') problems.push(tf('{n} CMYK colour(s) could not be converted', { n: p.count }));
  }
  const level = r.level === '3B' ? 'PDF/A-3b' : 'PDF/A-2b';
  const head = problems.length
    ? tf('Saved a {level} copy, but it will not pass validation: {problems}.', { level, problems: problems.join(', ') })
    : tf('Saved a {level} copy.', { level });
  return { text: changes.length ? `${head} ${changes.join(', ')}.` : head, ok: !problems.length };
}

/** Save the document, with its comments and form values, as a PDF/A copy. The open document does not change. */
export async function exportPdfA(level: PdfALevel) {
  if (!S().bytes || !requirePermission('copy')) return;
  await S().run('Converting to PDF/A…', async () => {
    allowCancel();
    // Steps, for the progress panel; each is where Cancel takes effect.
    const STEPS = 4;
    reportProgress(0, STEPS);
    let bytes = await buildOutput();
    // A rewritten file cannot keep its signatures: they become empty fields, not broken ones.
    if (hasSignature(bytes)) bytes = await ops.dropStaleSignatures(bytes);
    reportProgress(1, STEPS);
    const doc = await load(bytes);
    reportProgress(2, STEPS);
    const report = await convertToPdfA(doc, level, canvasCodec);
    reportProgress(3, STEPS);
    const out = await savePdfA(doc);
    checkCancelled();
    downloadBlob(out, `${baseName(S().fileName || 'document')}-PDFA.pdf`);
    const { text, ok } = describePdfA(report);
    S().notify(text, ok ? 'info' : 'error');
  });
}
