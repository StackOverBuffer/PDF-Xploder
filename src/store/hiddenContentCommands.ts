/** Protect › Hidden content: find what the pages do not show but the file still holds, and remove it. */
import { useStore, styleFor, uid } from './store';
import { requirePermission } from './permissions';
import { okToRewrite } from './cleanupCommands';
import { hasSignature } from './optimizeCommands';
import { load } from '../lib/pdfOps';
import { saveDoc } from '../lib/pdfSave';
import { findHiddenText, olderVersionText, removeHiddenText, revisionEnds, type Cover, type HiddenKind, type HiddenText, type OlderText } from '../lib/hiddenContent';
import { tf, tr } from '../lib/i18n';
import type { Annotation } from '../lib/types';

const S = () => useStore.getState();

export interface HiddenReport {
  items: HiddenText[];
  /** Older versions of the document that saving as it is would keep in the file. */
  versions: number;
  /** Text only those older versions have. */
  olderText: OlderText[];
  /** The file is digitally signed (signing adds versions of its own). */
  signed: boolean;
}

/** What comments draw over each page: opaque filled boxes and pictures hide what is under them; redaction marks are listed apart. */
function commentCovers(): Cover[][] {
  const s = S();
  return s.pageIds.map((id) =>
    (s.annotations[id] ?? []).flatMap((a): Cover[] => {
      if (a.type === 'redact') return [{ rect: a.rect, mark: true }];
      if (a.opacity < 0.95) return [];
      if (a.type === 'rect' && a.fill) return [{ rect: a.rect }];
      if (a.type === 'image') return [{ rect: a.rect }];
      return [];
    }),
  );
}

/** The opened bytes would be written back unchanged: older versions in them stay. */
const writtenAsOpened = () => {
  const s = S();
  return !s.dirty && !s.savedOnce && !!s.originalBytes;
};

export async function checkHiddenContent(): Promise<HiddenReport> {
  const s = S();
  if (!s.bytes) return { items: [], versions: 0, olderText: [], signed: false };
  const doc = await load(s.bytes);
  const items = findHiddenText(doc, commentCovers());
  // A changed document is rebuilt on save, which leaves the older versions behind.
  const original = writtenAsOpened() ? s.originalBytes! : null;
  const versions = original ? Math.max(0, revisionEnds(original).length - 1) : 0;
  const olderText = versions ? await olderVersionText(original!, doc).catch(() => []) : [];
  return { items, versions, olderText, signed: !!original && hasSignature(original) };
}

/** Remove the hidden text of the chosen kinds (one undo step). */
export async function removeHidden(kinds: HiddenKind[]) {
  if (!requirePermission('modify') || !(await okToRewrite())) return;
  await S().run('Removing hidden text…', async () => {
    const doc = await load(S().bytes!);
    const n = removeHiddenText(doc, new Set(kinds), commentCovers());
    if (!n) return S().notify(tr('No hidden text found.'));
    await S().commitBytes(await saveDoc(doc));
    S().notify(tf('Removed {n} piece(s) of hidden text.', { n }), 'info', { undo: true });
  });
}

/** Mark hidden text for redaction, to check the marks and apply them (Protect › Apply). */
export function markHidden(items: HiddenText[]) {
  if (!items.length || !requirePermission('annotate')) return;
  const s = S();
  s.checkpoint();
  const st = styleFor('redact');
  const annotations = { ...s.annotations };
  for (const it of items) {
    const id = s.pageIds[it.page];
    if (!id) continue;
    const marks: Annotation[] = it.rects.map((r) => ({
      id: uid('annot'), type: 'redact', color: st.color, opacity: st.opacity, author: s.author, createdAt: Date.now(),
      rect: { x: r.x - 1, y: r.y - 1, w: r.w + 2, h: r.h + 2 },
      text: it.text,
    }));
    annotations[id] = [...(annotations[id] ?? []), ...marks];
  }
  useStore.setState({ annotations, dirty: true });
  s.notify(tr('Marked for redaction. Check the marks, then use Protect › Apply.'));
}

/** Rewrite the file without the older versions an incremental save left in it. */
export async function removeOlderVersions() {
  if (!requirePermission('modify') || !(await okToRewrite())) return;
  await S().run('Removing older versions…', async () => {
    await S().commitBytes(await saveDoc(await load(S().bytes!)));
    S().notify(tr('Older versions removed. Save the document to write the change to the file.'), 'info', { undo: true });
  });
}
