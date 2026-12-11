/**
 * Commands of the Layers pane: show or hide layers, reorder, rename and add them. Each
 * change is an ordinary edit (undo, unsaved mark, saved with the file): it writes the
 * default configuration of /OCProperties, which is what the pages are drawn with.
 * Loaded with the pane.
 */
import type { PDFDocument } from '@cantoo/pdf-lib';
import { useStore } from './store';
import { requirePermission } from './permissions';
import { loadForEdit } from '../lib/pageTree';
import { saveDoc } from '../lib/pdfSave';
import { askText } from '../lib/ask';
import { tr } from '../lib/i18n';
import * as layers from '../lib/layers';

const S = () => useStore.getState();

let cached: { bytes: Uint8Array; doc: Promise<PDFDocument> } | null = null;

/** The current document's layer tree (read from a copy kept until the next edit). */
export async function documentLayerTree(): Promise<layers.LayerNode[]> {
  const bytes = S().bytes;
  if (!bytes) return [];
  if (cached?.bytes !== bytes) cached = { bytes, doc: loadForEdit(bytes) };
  return layers.readLayers(await cached.doc);
}

/** Change the document with `f`; committed only if it reports a change. */
async function edit(label: string, f: (doc: PDFDocument) => boolean) {
  if (!requirePermission('modify')) return;
  await S().run(label, async () => {
    const doc = await loadForEdit(S().bytes!);
    if (f(doc)) await S().commitBytes(await saveDoc(doc));
  });
}

export const setLayerVisible = (ref: string, visible: boolean) =>
  edit(visible ? 'Showing layer…' : 'Hiding layer…', (doc) => layers.setLayersVisible(doc, [ref], visible));

/** Show or hide every layer that is not locked. */
export const setAllLayersVisible = (visible: boolean) =>
  edit(visible ? 'Showing all layers…' : 'Hiding all layers…', (doc) => layers.setLayersVisible(doc, [...layers.layerVisibility(doc).keys()], visible));

export const moveLayer = (target: { ref: string } | { label: string }, by: -1 | 1) =>
  edit('Moving layer…', (doc) => layers.moveLayer(doc, target, by));

export async function renameLayer(ref: string, current: string) {
  if (!requirePermission('modify')) return;
  const name = (await askText({ title: 'Rename layer', message: tr('Layer name:'), value: current, ok: 'Rename' }))?.trim();
  if (!name || name === current) return;
  await edit('Renaming layer…', (doc) => layers.renameLayer(doc, ref, name));
}

/** Add an empty layer; objects go on it with the page objects' context menu (Layer). */
export async function newLayer(count: number) {
  if (!requirePermission('modify')) return;
  const name = (await askText({ title: 'New layer', message: tr('Layer name:'), value: `${tr('Layer')} ${count + 1}`, ok: 'Add' }))?.trim();
  if (!name) return;
  await edit('Adding layer…', (doc) => (layers.addLayer(doc, name), true));
}
