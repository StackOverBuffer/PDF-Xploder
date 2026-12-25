/**
 * Layers (optional content groups) of a document, as the Layers pane shows them:
 * the tree from the default configuration's /Order, each layer's visibility from its
 * /BaseState, /ON and /OFF, and whether it is locked. Changes are written into the same
 * default configuration (catalog /OCProperties /D), so every viewer opens the file with
 * the layers as they were left, and pdf.js draws the pages that way after the edit.
 */
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFRef, PDFString, type PDFDocument, type PDFObject } from '@cantoo/pdf-lib';
import { textString } from './pdfStrings';

export interface LayerNode {
  /** Reference of the optional content group, e.g. "12 0 R"; null for a label (a heading with no layer of its own). */
  ref: string | null;
  name: string;
  visible: boolean;
  /** Listed in the default configuration's /Locked: its visibility cannot be changed in viewers. */
  locked: boolean;
  children: LayerNode[];
}

const N = (s: string) => PDFName.of(s);
const textOf = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : '');

function ocProperties(doc: PDFDocument): PDFDict | undefined {
  const oc = doc.catalog.lookup(N('OCProperties'));
  return oc instanceof PDFDict ? oc : undefined;
}

/** The default configuration, created when `create` is set. */
function defaultConfig(doc: PDFDocument, create = false): PDFDict | undefined {
  const oc = ocProperties(doc);
  if (!oc) return undefined;
  const d = oc.lookup(N('D'));
  if (d instanceof PDFDict) return d;
  if (!create) return undefined;
  const nd = doc.context.obj({});
  oc.set(N('D'), nd);
  return nd;
}

/** The groups the document declares, in /OCGs order. */
function groupRefs(doc: PDFDocument): PDFRef[] {
  const ocgs = ocProperties(doc)?.lookup(N('OCGs'));
  if (!(ocgs instanceof PDFArray)) return [];
  return ocgs.asArray().filter((r): r is PDFRef => r instanceof PDFRef && doc.context.lookup(r) instanceof PDFDict);
}

function refSet(d: PDFDict | undefined, key: string): Set<string> {
  const a = d?.lookup(N(key));
  return new Set(a instanceof PDFArray ? a.asArray().filter((r) => r instanceof PDFRef).map((r) => r.toString()) : []);
}

/** Which layers are shown when the document opens (refs as "12 0 R"). */
export function layerVisibility(doc: PDFDocument): Map<string, boolean> {
  const d = defaultConfig(doc);
  const base = d?.lookup(N('BaseState'));
  // /Unchanged has no meaning for the default configuration: treated as /ON.
  const baseOn = !(base instanceof PDFName && base.decodeText() === 'OFF');
  const on = refSet(d, 'ON');
  const off = refSet(d, 'OFF');
  const out = new Map<string, boolean>();
  for (const r of groupRefs(doc)) {
    const k = r.toString();
    out.set(k, off.has(k) ? false : on.has(k) ? true : baseOn);
  }
  return out;
}

/** Whether the document has any layers. */
export function hasLayers(doc: PDFDocument): boolean {
  return groupRefs(doc).length > 0;
}

/**
 * The layer tree. /Order lists layers, each optionally followed by an array of its
 * children; an array starting with a string is a labelled group. Layers the order
 * leaves out are added at the end, so the pane shows every layer.
 */
export function readLayers(doc: PDFDocument): LayerNode[] {
  const refs = groupRefs(doc);
  if (!refs.length) return [];
  const known = new Map(refs.map((r) => [r.toString(), r]));
  const vis = layerVisibility(doc);
  const d = defaultConfig(doc);
  const locked = refSet(d, 'Locked');
  const seen = new Set<string>();
  const layer = (k: string): LayerNode => {
    seen.add(k);
    const g = doc.context.lookup(known.get(k)!) as PDFDict;
    return { ref: k, name: textOf(g.lookup(N('Name'))) || k, visible: vis.get(k) ?? true, locked: locked.has(k), children: [] };
  };
  const walk = (arr: PDFArray, depth: number): LayerNode[] => {
    const out: LayerNode[] = [];
    const items = arr.asArray();
    items.forEach((item, i) => {
      const v = item instanceof PDFRef ? item : doc.context.lookup(item);
      if (item instanceof PDFRef && known.has(item.toString()) && !seen.has(item.toString())) {
        out.push(layer(item.toString()));
      } else if (v instanceof PDFArray && depth < 32) {
        const first = v.asArray()[0];
        const label = first ? textOf(doc.context.lookup(first) ?? first) : '';
        if (label || first instanceof PDFString || first instanceof PDFHexString) {
          out.push({ ref: null, name: label, visible: true, locked: false, children: walk(sliceArray(doc, v, 1), depth + 1) });
        } else {
          const kids = walk(v, depth + 1);
          // Children of the layer before them; an array with no layer before it is listed in place.
          const prev = out[out.length - 1];
          if (prev && i > 0) prev.children.push(...kids);
          else out.push(...kids);
        }
      }
    });
    return out;
  };
  const order = d?.lookup(N('Order'));
  const tree = order instanceof PDFArray ? walk(order, 0) : [];
  for (const r of refs) if (!seen.has(r.toString())) tree.push(layer(r.toString()));
  return tree;
}

function sliceArray(doc: PDFDocument, a: PDFArray, from: number): PDFArray {
  return doc.context.obj(a.asArray().slice(from)) as PDFArray;
}

/** Writes the tree back as the default configuration's /Order. */
function writeOrder(doc: PDFDocument, tree: LayerNode[]) {
  const ctx = doc.context;
  const ref = (k: string) => groupRefs(doc).find((r) => r.toString() === k)!;
  const build = (nodes: LayerNode[]): PDFObject[] => {
    const out: PDFObject[] = [];
    for (const n of nodes) {
      if (n.ref === null) {
        out.push(ctx.obj([textString(n.name), ...build(n.children)]));
      } else {
        out.push(ref(n.ref));
        if (n.children.length) out.push(ctx.obj(build(n.children)));
      }
    }
    return out;
  };
  defaultConfig(doc, true)!.set(N('Order'), ctx.obj(build(tree)));
}

function setRefList(doc: PDFDocument, d: PDFDict, key: string, refs: PDFRef[]) {
  if (refs.length) d.set(N(key), doc.context.obj(refs));
  else d.delete(N(key));
}

/**
 * Show or hide layers. Turning a layer on turns the others of its radio-button
 * groups (/RBGroups) off, as viewers do. Locked layers are left as they are.
 * Returns whether anything changed.
 */
export function setLayersVisible(doc: PDFDocument, refs: string[], visible: boolean): boolean {
  const d = defaultConfig(doc, true);
  if (!d) return false;
  const all = groupRefs(doc);
  const vis = layerVisibility(doc);
  const locked = refSet(d, 'Locked');
  const before = new Map(vis);
  for (const k of refs) {
    if (!vis.has(k) || locked.has(k)) continue;
    vis.set(k, visible);
    if (!visible) continue;
    const groups = d.lookup(N('RBGroups'));
    if (!(groups instanceof PDFArray)) continue;
    for (const g of groups.asArray()) {
      const arr = doc.context.lookup(g);
      if (!(arr instanceof PDFArray)) continue;
      const members = arr.asArray().map((r) => r.toString());
      if (members.includes(k)) for (const m of members) if (m !== k && vis.has(m) && !locked.has(m)) vis.set(m, false);
    }
  }
  if ([...vis].every(([k, v]) => before.get(k) === v)) return false;
  // Every layer is listed explicitly: the result does not depend on /BaseState.
  setRefList(doc, d, 'ON', all.filter((r) => vis.get(r.toString())));
  setRefList(doc, d, 'OFF', all.filter((r) => !vis.get(r.toString())));
  return true;
}

function findNode(tree: LayerNode[], match: (n: LayerNode) => boolean): { list: LayerNode[]; index: number } | null {
  for (let i = 0; i < tree.length; i++) {
    if (match(tree[i])) return { list: tree, index: i };
    const inner = findNode(tree[i].children, match);
    if (inner) return inner;
  }
  return null;
}

/** Move a layer (or a labelled group, by `name` when `ref` is null) one place up or down among its siblings. */
export function moveLayer(doc: PDFDocument, target: { ref: string } | { label: string }, by: -1 | 1): boolean {
  const tree = readLayers(doc);
  const at = findNode(tree, (n) => ('ref' in target ? n.ref === target.ref : n.ref === null && n.name === target.label));
  if (!at) return false;
  const to = at.index + by;
  if (to < 0 || to >= at.list.length) return false;
  const [n] = at.list.splice(at.index, 1);
  at.list.splice(to, 0, n);
  writeOrder(doc, tree);
  return true;
}

/** Rename a layer (its /Name). */
export function renameLayer(doc: PDFDocument, ref: string, name: string): boolean {
  const r = groupRefs(doc).find((x) => x.toString() === ref);
  const g = r && doc.context.lookup(r);
  if (!(g instanceof PDFDict) || !name.trim()) return false;
  g.set(N('Name'), textString(name.trim()));
  return true;
}

/** Add an empty, visible layer at the top of the list; returns its reference. */
export function addLayer(doc: PDFDocument, name: string): string {
  const ctx = doc.context;
  const ref = ctx.register(ctx.obj({ Type: 'OCG', Name: textString(name) }));
  let oc = ocProperties(doc);
  if (!oc) {
    oc = ctx.obj({}) as PDFDict;
    doc.catalog.set(N('OCProperties'), oc);
  }
  const ocgs = oc.lookup(N('OCGs'));
  if (ocgs instanceof PDFArray) ocgs.push(ref);
  else oc.set(N('OCGs'), ctx.obj([ref]));
  const tree = readLayers(doc);
  // readLayers put the new layer at the end (it is in no /Order yet): list it first.
  const i = tree.findIndex((n) => n.ref === ref.toString());
  if (i >= 0) tree.unshift(...tree.splice(i, 1));
  writeOrder(doc, tree);
  // A /BaseState of OFF would hide it.
  setLayersVisible(doc, [ref.toString()], true);
  return ref.toString();
}

/**
 * Register in `dest` the layers of `src` that came along with copied pages or embedded
 * page content. The groups are copied with the content that refers to them, but a group
 * missing from the catalog's /OCProperties is drawn by every reader: a hidden layer (draft
 * notes, a language left out) would show in extracted pages, a merged file or a print.
 * `copied` gives the copy of a group of `src` in `dest` (or undefined if it was not copied).
 * They keep their visibility, lock, radio-button groups and place in the layer tree.
 */
export function adoptLayers(dest: PDFDocument, src: PDFDocument, copied: (ref: PDFRef) => PDFRef | undefined): void {
  if (dest.context === src.context) return;
  const map = new Map<string, PDFRef>();
  for (const r of groupRefs(src)) {
    const c = copied(r);
    if (c && dest.context.lookup(c) instanceof PDFDict) map.set(r.toString(), c);
  }
  if (!map.size) return;
  const ctx = dest.context;
  const known = new Set(groupRefs(dest).map((r) => r.toString()));
  const fresh = new Map([...map].filter(([, c]) => !known.has(c.toString())));
  if (!fresh.size) return;
  const tree = readLayers(dest);
  const vis = layerVisibility(dest);
  let oc = ocProperties(dest);
  if (!oc) {
    oc = ctx.obj({}) as PDFDict;
    dest.catalog.set(N('OCProperties'), oc);
  }
  const ocgs = oc.lookup(N('OCGs'));
  if (ocgs instanceof PDFArray) for (const c of fresh.values()) ocgs.push(c);
  else oc.set(N('OCGs'), ctx.obj([...fresh.values()]));
  // The source's tree, with the layers that were not copied left out (their children move up).
  const mapTree = (nodes: LayerNode[]): LayerNode[] =>
    nodes.flatMap((n) => {
      const children = mapTree(n.children);
      if (n.ref === null) return children.length ? [{ ...n, children }] : [];
      const c = fresh.get(n.ref);
      return c ? [{ ...n, ref: c.toString(), children }] : children;
    });
  writeOrder(dest, [...tree, ...mapTree(readLayers(src))]);
  const srcVis = layerVisibility(src);
  for (const [k, c] of fresh) vis.set(c.toString(), srcVis.get(k) ?? true);
  const d = defaultConfig(dest, true)!;
  const all = groupRefs(dest);
  setRefList(dest, d, 'ON', all.filter((r) => vis.get(r.toString()) ?? true));
  setRefList(dest, d, 'OFF', all.filter((r) => !(vis.get(r.toString()) ?? true)));
  const sd = defaultConfig(src);
  const locked = [...refSet(sd, 'Locked')].flatMap((k) => fresh.get(k) ?? []);
  if (locked.length) setRefList(dest, d, 'Locked', [...all.filter((r) => refSet(d, 'Locked').has(r.toString())), ...locked]);
  const groups = sd?.lookup(N('RBGroups'));
  if (groups instanceof PDFArray) {
    const mapped = groups.asArray().flatMap((g) => {
      const arr = src.context.lookup(g);
      const members = arr instanceof PDFArray ? arr.asArray().flatMap((r) => (r instanceof PDFRef && fresh.get(r.toString())) || []) : [];
      return members.length > 1 ? [ctx.obj(members)] : [];
    });
    if (mapped.length) {
      const own = d.lookup(N('RBGroups'));
      if (own instanceof PDFArray) mapped.forEach((g) => own.push(g));
      else d.set(N('RBGroups'), ctx.obj(mapped));
    }
  }
}
