/**
 * Form › Detect fields: find likely form fields, let the user review them on the page
 * and in a list, and turn the accepted ones into real fields (one undoable step per
 * acceptance). Loaded on first use, with its review interface.
 */
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';
import { useStore, reportProgress } from './store';
import { requirePermission } from './permissions';
import { setPrefs } from '../lib/prefs';
import { tf } from '../lib/i18n';
import { getFormFields } from '../lib/forms';
import { renderToCanvas, type PDFPageProxy } from '../lib/pdfjs';
import { createProposedFields, detectFields, nameFromLabel, type Proposal, type ProposalKind } from '../lib/formDetect';

const S = () => useStore.getState();

export interface Review {
  proposals: Proposal[];
  selected: string | null;
  /** The tab and page list the proposals belong to: they are dropped when either changes. */
  tab: string;
  pages: string;
}

export const useReview = create<{ review: Review | null }>(() => ({ review: null }));

const R = () => useReview.getState().review;
const setReview = (patch: Partial<Review>) => {
  const r = R();
  if (r) useReview.setState({ review: { ...r, ...patch } });
};

let root: Root | null = null;
let unsubscribe: (() => void) | null = null;

/** Show the review interface (rendered into its own root: pages get overlays through portals). */
async function mount() {
  if (root) return;
  const { FieldReview } = await import('../components/FieldDetect');
  const host = document.createElement('div');
  host.id = 'field-review';
  document.body.append(host);
  root = createRoot(host);
  root.render(createElement(FieldReview));
  // Another document, or pages added, removed or reordered: the proposals no longer fit.
  unsubscribe = useStore.subscribe((s) => {
    const r = R();
    if (r && (s.activeTab !== r.tab || s.pageIds.join() !== r.pages || !s.pdf)) endReview();
  });
}

export function endReview() {
  useReview.setState({ review: null });
  unsubscribe?.();
  unsubscribe = null;
  const r = root;
  root = null;
  // Not while React is rendering (this may run from a store update).
  if (r)
    setTimeout(() => {
      r.unmount();
      document.getElementById('field-review')?.remove();
    });
}

/** Render a page for reading the rulings of a scan. */
async function renderPage(page: PDFPageProxy, dpi: number) {
  const canvas = await renderToCanvas(page, dpi / 72);
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
  canvas.width = canvas.height = 0;
  return { width: data.width, height: data.height, data: data.data };
}

/** Form › Detect fields, on every page of the document. */
export async function detectFormFields() {
  if (!requirePermission('designForms')) return;
  const s = S();
  if (!s.bytes || !s.pdf) return;
  const bytes = s.bytes;
  const pdf = s.pdf;
  await s.run('Detecting form fields…', async () => {
    const fields = await getFormFields(bytes);
    const pages = s.pageIds.map((_, i) => i);
    const proposals = await detectFields(bytes, pdf, { pages, fields, render: renderPage, onProgress: reportProgress });
    if (S().bytes !== bytes) return;
    if (!proposals.length) {
      endReview();
      // Scans need a text layer to find labels.
      const text = await Promise.all(pages.slice(0, 5).map(async (i) => (await (await pdf.getPage(i + 1)).getTextContent()).items.length));
      return S().notify(text.every((n) => n === 0) ? 'No form fields were found. This looks like a scan without text: run OCR first (Convert › OCR Pages), then detect again.' : 'No new form fields were found.');
    }
    useReview.setState({ review: { proposals, selected: null, tab: S().activeTab, pages: S().pageIds.join() } });
    useStore.setState({ formDesign: true, selectedField: null, selected: null });
    if (S().tool !== 'select' && S().tool !== 'hand') S().setTool('select');
    await mount();
    setPrefs({ showProps: true });
    S().notify(tf('Found {n} possible field(s). Check them, then accept them.', { n: proposals.length }));
  });
}

export function selectProposal(id: string | null, scroll = false) {
  setReview({ selected: id });
  const p = id ? R()?.proposals.find((x) => x.id === id) : undefined;
  if (p && scroll) S().goToPage(p.page, p.rect.y + p.rect.h);
}

export function updateProposal(id: string, patch: Partial<Pick<Proposal, 'name' | 'kind'>>) {
  const r = R();
  if (!r) return;
  const proposals = r.proposals.map((p) => {
    if (p.id !== id) return p;
    const next = { ...p, ...patch };
    // A name the user typed is kept as typed: only dots (they separate a field's name
    // parts in PDF forms) and surrounding spaces go.
    if (patch.name !== undefined) next.name = patch.name.replace(/\./g, ' ').replace(/\s+/g, ' ').trim() || p.name;
    if (patch.kind && patch.kind !== p.kind) {
      if (patch.kind === 'radio') next.group = p.group ?? p.label;
      // A text-like field changed to a date gets the hint in its name, and loses it again.
      if (patch.kind === 'date' && patch.name === undefined && !/date/i.test(next.name)) next.name += '_date';
      if (p.kind === 'date' && patch.kind !== 'date' && patch.name === undefined) next.name = next.name.replace(/_date$/, '') || next.name;
    }
    return next;
  });
  setReview({ proposals });
}

export function rejectProposals(ids: string[]) {
  const r = R();
  if (!r) return;
  const proposals = r.proposals.filter((p) => !ids.includes(p.id));
  if (!proposals.length) return endReview();
  setReview({ proposals, selected: ids.includes(r.selected ?? '') ? null : r.selected });
}

/**
 * Names that are free in the document and among the accepted proposals. Radio buttons
 * of one group share theirs, and join a radio group of that name already in the document.
 */
function freeNames(list: Proposal[], taken: Map<string, string>): Proposal[] {
  const used = new Map(taken);
  const groups = new Map<string, string>();
  return list.map((p) => {
    const base = p.name.trim() || nameFromLabel(p.label, p.kind);
    const known = p.kind === 'radio' ? groups.get(base) : undefined;
    if (known) return { ...p, name: known };
    let name = base;
    for (let i = 2; used.has(name) && !(p.kind === 'radio' && used.get(name) === 'radio'); i++) name = `${base}_${i}`;
    used.set(name, p.kind);
    if (p.kind === 'radio') groups.set(base, name);
    return { ...p, name };
  });
}

export async function acceptProposals(ids: string[]) {
  if (!requirePermission('designForms')) return;
  const r = R();
  if (!r) return;
  const chosen = r.proposals.filter((p) => ids.includes(p.id));
  if (!chosen.length) return;
  await S().run('Adding fields…', async () => {
    const bytes = S().bytes!;
    const taken = new Map((await getFormFields(bytes)).map((f) => [f.name, f.kind]));
    const named = freeNames(chosen, taken);
    const { bytes: out, names } = await createProposedFields(bytes, named);
    await S().commitBytes(out);
    rejectProposals(ids);
    useStore.setState({ formDesign: true });
    S().notify(tf('Added {n} form field(s).', { n: names.length }), 'info', { undo: true });
  });
}

export const KIND_LABELS: Record<ProposalKind, string> = { text: 'Text field', date: 'Date field', checkbox: 'Check box', radio: 'Radio button', signature: 'Signature field' };
