/**
 * Review › Import / Export data: comments and form field values as FDF or XFDF files,
 * to exchange them with Acrobat and other editors (the conversion is in lib/fdf.ts).
 */
import { annotationsByPage, uid, useStore } from './store';
import { requirePermission } from './permissions';
import { currentBytes } from './commands';
import { ops } from '../lib/worker';
import { baseName, downloadBlob, fileBytes, pickFile } from '../lib/download';
import { tf } from '../lib/i18n';
import type { DataFormat } from '../lib/fdf';
import type { Annotation } from '../lib/types';

const S = () => useStore.getState();

export const DATA_ACCEPT = '.fdf,.xfdf,.xml,application/vnd.fdf,application/vnd.adobe.xfdf';

/** Save the comments and form data as an FDF or XFDF file. */
export async function exportCommentData(format: DataFormat) {
  const s = S();
  if (!s.pdf) return;
  await s.run('Exporting…', async () => {
    const { exportData, DATA_MIME } = await import('../lib/fdf');
    // The model written as standard annotations (no private data: it is for other programs).
    const pdf = await ops.exportWithAnnotations(await currentBytes(), annotationsByPage(s), { author: s.author, privateData: false });
    const fileName = s.fileName || 'document.pdf';
    const res = await exportData(pdf, { format, fileName });
    if (!res.comments && !res.fields) {
      s.notify('There are no comments or form fields to export.');
      return;
    }
    downloadBlob(res.data, `${baseName(fileName)}.${format}`, DATA_MIME[format]);
    s.notify(tf('Exported {c} comment(s) and {f} field value(s).', { c: res.comments, f: res.fields }));
  });
}

/** A comment's content, to recognise one that is already there under another id. */
function sameKey(a: Annotation): string {
  const { id, foreign, popup, replies, statusLog, createdAt, ...rest } = a as Annotation & { foreign?: unknown };
  void id, foreign, popup, replies, statusLog;
  return JSON.stringify({ ...rest, createdAt: Math.round(createdAt / 1000) }, (_, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v));
}

/**
 * Add the comments and form data of an FDF or XFDF file. A comment with the id (/NM) of
 * one already in the document replaces it, as in Acrobat; an identical one is not added twice.
 */
export async function importCommentData() {
  const s = S();
  if (!s.pdf || !s.bytes) return;
  const [file] = await pickFile(DATA_ACCEPT);
  if (!file) return;
  await s.run('Importing…', async () => {
    const { importData } = await import('../lib/fdf');
    const res = await importData(s.bytes!, await fileBytes(file), () => uid('annot'));
    const hasComments = res.annotations.some((l) => l.length);
    const hasFields = Object.keys(res.fields).length > 0;
    if (hasComments && !requirePermission('annotate')) return;
    if (hasFields && !requirePermission('fillForms')) return;
    if (!hasComments && !hasFields) {
      s.notify(res.skipped ? tf('{n} comment(s) could not be imported.', { n: res.skipped }) : 'The file has no comments or form data for this document.');
      return;
    }
    const cur = S();
    const used = new Set(Object.values(cur.annotations).flatMap((l) => l.map((a) => a.id)));
    const annotations = { ...cur.annotations };
    let added = 0;
    let replaced = 0;
    res.annotations.forEach((list, i) => {
      const pageId = cur.pageIds[i];
      if (!pageId || !list.length) return;
      let page = [...(annotations[pageId] ?? [])];
      const keys = new Set(page.map(sameKey));
      for (const a of list) {
        const at = page.findIndex((x) => x.id === a.id);
        if (at >= 0) {
          page[at] = a;
          replaced++;
          continue;
        }
        if (keys.has(sameKey(a))) continue;
        // Ids are unique across open documents; a name taken elsewhere gets a new one.
        if (used.has(a.id)) a.id = uid('annot');
        used.add(a.id);
        page = [...page, a];
        added++;
      }
      annotations[pageId] = page;
    });
    cur.checkpoint();
    useStore.setState({ annotations, formValues: { ...cur.formValues, ...res.fields }, dirty: true });
    const parts = [tf('Imported {c} comment(s) and {f} field value(s).', { c: added + replaced, f: Object.keys(res.fields).length })];
    if (res.skipped) parts.push(tf('{n} comment(s) could not be imported.', { n: res.skipped }));
    if (res.unknownFields.length) parts.push(tf('{n} field(s) [is|are] not in this document.', { n: res.unknownFields.length }));
    s.notify(parts.join(' '), 'info', { undo: true });
  });
}
