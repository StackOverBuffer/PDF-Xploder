/**
 * Feedback while files are dragged over the editor: what the drop will do, in a label
 * beside the pointer, or why it cannot be dropped there.
 */
import { createPortal } from 'react-dom';
import type { DragSummary } from '../lib/dropFiles';
import { tf, tr } from '../lib/i18n';
import { can } from '../store/permissions';
import { useStore } from '../store/store';

export type HintTarget = { kind: 'new' } | { kind: 'pages'; at: number } | { kind: 'page'; page: number };

export interface DropHint {
  label: string;
  ok: boolean;
}

/** Files (not text or pages) are being dragged. */
export const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

export function fileDropHint(sum: DragSummary, t: HintTarget): DropHint {
  const usable = sum.images + sum.pdfs;
  if (t.kind === 'new') {
    if (sum.images) return { label: tf('New document from {n} file(s)', { n: usable }), ok: true };
    return { label: sum.known ? tf('Open {n} file(s)', { n: sum.pdfs + sum.texts + sum.other }) : tr('Drop files to open them'), ok: true };
  }
  if (t.kind === 'pages') {
    if (!can('assemble')) return { label: tr('This document does not allow inserting pages.'), ok: false };
    if (sum.known && !usable) return { label: tr('Only images and PDF files can be inserted as pages.'), ok: false };
    const where = t.at === 0 ? tr('Insert as pages before page 1') : tf('Insert as pages after page {n}', { n: t.at });
    return { label: where, ok: true };
  }
  if (sum.known && !sum.images) return { label: tr('Open in a new tab'), ok: true };
  const content = useStore.getState().tool === 'content';
  if (!can(content ? 'modify' : 'annotate')) return { label: tr(content ? 'This document does not allow changes.' : 'This document does not allow comments.'), ok: false };
  return { label: sum.known ? tf('Place {n} image(s) on page {page}', { n: sum.images, page: t.page + 1 }) : tf('Place on page {page}', { page: t.page + 1 }), ok: true };
}

/** The label that follows the pointer during a file drag. */
export function DropLabel({ hint, x, y }: { hint: DropHint; x: number; y: number }) {
  return createPortal(
    <div className={`drop-label ${hint.ok ? '' : 'refused'}`} style={{ left: x + 16, top: y + 16 }} role="status">
      {hint.label}
    </div>,
    document.body,
  );
}
