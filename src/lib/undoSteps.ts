/**
 * Names for the steps in the undo history (the list next to Undo). A step is the change
 * from one saved state to the next. A command that ran with a busy label ("Rotating…")
 * is named after it; otherwise the name comes from what changed: comments added,
 * changed or deleted, form fields filled in, pages or the document changed.
 */
import { ANNOT_LABELS } from './annotGeom';
import { tf, tr } from './i18n';
import type { FieldValue } from './forms';
import type { Annotation } from './types';

/** The parts of an undo point the name looks at. */
export interface StepState {
  bytes: Uint8Array;
  pageIds: string[];
  annotations: Record<string, Annotation[]>;
  formValues: Record<string, FieldValue>;
  /** The busy label (English key) of the command that made this step, if one was running. */
  label?: string;
}

/** The step from `before` to `after`, in the interface language. */
export function stepName(before: StepState, after: StepState): string {
  if (before.label) return tr(before.label).replace(/(…|\.\.\.)$/, '').trim();
  if (before.bytes !== after.bytes || before.pageIds !== after.pageIds) {
    return tr(before.pageIds.length !== after.pageIds.length || before.pageIds.some((id, i) => id !== after.pageIds[i]) ? 'Pages changed' : 'Document changed');
  }
  if (before.annotations !== after.annotations) {
    const name = commentChange(before.annotations, after.annotations);
    if (name) return name;
  }
  if (before.formValues !== after.formValues) {
    const names = new Set([...Object.keys(before.formValues), ...Object.keys(after.formValues)]);
    const changed = [...names].filter((n) => before.formValues[n] !== after.formValues[n]);
    if (changed.length === 1) return tf('Field “{name}” filled in', { name: changed[0] });
    if (changed.length) return tf('{n} fields filled in', { n: changed.length });
  }
  return tr('Other change');
}

function byId(annots: Record<string, Annotation[]>): Map<string, Annotation> {
  const m = new Map<string, Annotation>();
  for (const list of Object.values(annots)) for (const a of list) m.set(a.id, a);
  return m;
}

function commentChange(before: Record<string, Annotation[]>, after: Record<string, Annotation[]>): string | null {
  const a = byId(before);
  const b = byId(after);
  const added = [...b.values()].filter((x) => !a.has(x.id));
  const deleted = [...a.values()].filter((x) => !b.has(x.id));
  const changed = [...b.values()].filter((x) => a.has(x.id) && a.get(x.id) !== x);
  // One kind of change names the comment; a mix (e.g. a paste and a move) counts them.
  const one = (list: Annotation[], single: string, many: string) =>
    list.length === 1 ? tf(single, { type: tr(ANNOT_LABELS[list[0].type]) }) : tf(many, { n: list.length });
  if (added.length && !deleted.length && !changed.length) return one(added, '{type} added', '{n} comments added');
  if (deleted.length && !added.length && !changed.length) return one(deleted, '{type} deleted', '{n} comments deleted');
  if (changed.length && !added.length && !deleted.length) return one(changed, '{type} changed', '{n} comments changed');
  const n = added.length + deleted.length + changed.length;
  return n ? tf('{n} comments changed', { n }) : null;
}
