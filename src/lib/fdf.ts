/**
 * Comments and form data as FDF and XFDF files, the formats Acrobat (Comment → Import /
 * Export, Prepare Form → Import / Export data) and other editors exchange them in.
 *
 * Both directions go through native annotation dictionaries, so the existing reading and
 * writing code does the conversion to and from the model (annotIO):
 *  - export: the caller writes the model into a copy of the document (exportWithAnnotations,
 *    without private data); this module reads the annotations and field values back out
 *    of that PDF and writes them as FDF or XFDF;
 *  - import: the FDF or XFDF annotations become dictionaries on the pages of a scratch copy
 *    of the document, which importAnnotations turns into model annotations.
 *
 * FDF keeps the annotations' appearance streams (custom stamps and signatures look the
 * same in Acrobat); XFDF carries no appearances, so viewers draw those annotations anew.
 */
import {
  PDFArray,
  PDFBool,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFObjectCopier,
  PDFOptionList,
  PDFParser,
  PDFRadioGroup,
  PDFRef,
  PDFStream,
  PDFString,
  PDFTextField,
  type PDFContext,
} from '@cantoo/pdf-lib';
import { importAnnotations } from './annotIO';
import { geomOf, load } from './pdfOps';
import type { FieldValue } from './forms';
import type { Annotation } from './types';
import { childElement, childElements, escapeAttr, escapeText, parseXml, textContent, type XmlElement } from './xml';

export type DataFormat = 'xfdf' | 'fdf';

export const DATA_MIME: Record<DataFormat, string> = { xfdf: 'application/vnd.adobe.xfdf', fdf: 'application/vnd.fdf' };

/** The subtypes exchanged (both formats), with their XFDF element names. */
const XFDF_NAMES: Record<string, string> = {
  Text: 'text', Highlight: 'highlight', Underline: 'underline', StrikeOut: 'strikeout', Squiggly: 'squiggly',
  Ink: 'ink', Square: 'square', Circle: 'circle', Line: 'line', Polygon: 'polygon', PolyLine: 'polyline',
  FreeText: 'freetext', Stamp: 'stamp', Redact: 'redact', Caret: 'caret',
};
const XFDF_SUBTYPES: Record<string, string> = Object.fromEntries(Object.entries(XFDF_NAMES).map(([k, v]) => [v, k]));

/** Annotation flags by their XFDF names (ISO 32000-1, table 165). */
const FLAGS: [string, number][] = [
  ['invisible', 1], ['hidden', 2], ['print', 4], ['nozoom', 8], ['norotate', 16], ['noview', 32],
  ['readonly', 64], ['locked', 128], ['togglenoview', 256], ['lockedcontents', 512],
];

// ---------------------------------------------------------------- small helpers

const N = (k: string) => PDFName.of(k);
const num = (o: unknown): number | undefined => (o instanceof PDFNumber ? o.asNumber() : undefined);
const nums = (o: unknown): number[] => (o instanceof PDFArray ? o.asArray().map((x) => num(x) ?? 0) : []);
const str = (o: unknown): string | undefined => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : undefined);
const nameOrStr = (o: unknown): string | undefined => (o instanceof PDFName ? o.decodeText() : str(o));
/** Numbers as XFDF writes them: at most four decimals, no trailing zeros. */
const fmt = (v: number) => String(Math.round(v * 10000) / 10000);

function colorHex(o: unknown): string | undefined {
  const c = nums(o);
  let rgb: number[];
  if (c.length === 1) rgb = [c[0], c[0], c[0]];
  else if (c.length === 3) rgb = c;
  else if (c.length === 4) rgb = [0, 1, 2].map((i) => (1 - c[i]) * (1 - c[3]));
  else return undefined;
  return '#' + rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function hexColor(s: string | undefined): number[] | undefined {
  const m = s?.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return undefined;
  return [0, 2, 4].map((i) => Math.round((parseInt(m[1].slice(i, i + 2), 16) / 255) * 1000) / 1000);
}

/** "1,2,3" or "1,2;3,4" or "1 2 3" as numbers. */
function numberList(s: string | undefined): number[] {
  return (s ?? '').split(/[\s,;]+/).filter(Boolean).map(Number).filter(Number.isFinite);
}

const utf8 = (s: string) => new TextEncoder().encode(s);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function objectBytes(o: PDFObject): Uint8Array {
  const buf = new Uint8Array(o.sizeInBytes());
  o.copyBytesInto(buf, 0);
  return buf;
}

/** The document's file identifiers (trailer /ID) as hex, when it has them. */
function fileIds(doc: PDFDocument): [string, string] | undefined {
  const id = doc.context.trailerInfo.ID;
  const arr = id instanceof PDFArray ? id.asArray() : [];
  const hex = arr.map((x) => (x instanceof PDFHexString ? x.asString() : x instanceof PDFString ? [...x.asBytes()].map((b) => b.toString(16).padStart(2, '0')).join('') : ''));
  return hex.length === 2 && hex[0] && hex[1] ? [hex[0], hex[1]] : undefined;
}

// ---------------------------------------------------------------- reading the PDF

interface PageAnnot {
  page: number;
  ref: PDFRef;
  dict: PDFDict;
  subtype: string;
}

/**
 * The annotations to exchange, page by page: comments, their replies and review states.
 * Every one gets a name (/NM), so replies can point at it in XFDF.
 */
function collectAnnots(doc: PDFDocument): PageAnnot[] {
  const out: PageAnnot[] = [];
  let seq = 0;
  const names = new Set<string>();
  for (const [page, p] of doc.getPages().entries()) {
    for (const entry of p.node.Annots()?.asArray() ?? []) {
      // Annotations stored directly in the array: give them a reference like any other.
      let ref = entry instanceof PDFRef ? entry : undefined;
      const dict = doc.context.lookup(entry);
      if (!(dict instanceof PDFDict)) continue;
      const subtype = (dict.lookup(N('Subtype')) as PDFName | undefined)?.decodeText?.() ?? '';
      if (!XFDF_NAMES[subtype]) continue;
      ref ??= doc.context.register(dict);
      const nm = str(dict.lookup(N('NM')));
      if (!nm || names.has(nm)) {
        let fresh: string;
        do fresh = `pdfx-${page}-${++seq}`;
        while (names.has(fresh));
        dict.set(N('NM'), PDFHexString.fromText(fresh));
        names.add(fresh);
      } else names.add(nm);
      out.push({ page, ref, dict, subtype });
    }
  }
  return out;
}

/** A field's value as Acrobat exports it: names and strings as text, choices as lists. */
function rawValues(v: PDFObject | undefined): string[] | undefined {
  if (v instanceof PDFArray) return v.asArray().map((x) => nameOrStr(x) ?? '').filter((x) => x !== undefined);
  const s = nameOrStr(v);
  return s === undefined ? undefined : [s];
}

interface FieldEntry {
  name: string;
  values: string[];
  /** The value as it is in the file, for FDF. */
  raw?: PDFObject;
}

/** The fields with values to exchange: no buttons, signatures or fields marked not to export. */
function collectFields(doc: PDFDocument): FieldEntry[] {
  const out: FieldEntry[] = [];
  let fields;
  try {
    fields = doc.getForm().getFields();
  } catch {
    return out;
  }
  for (const f of fields) {
    if (!(f instanceof PDFTextField || f instanceof PDFCheckBox || f instanceof PDFRadioGroup || f instanceof PDFDropdown || f instanceof PDFOptionList)) continue;
    if (!f.isExported()) continue;
    let raw = f.acroField.V();
    // A check box or radio group with /Opt names its states by index: the value is the
    // export value at that index (what pdf-lib's getOptions lists, and what Acrobat exports).
    if ((f instanceof PDFCheckBox || f instanceof PDFRadioGroup) && raw instanceof PDFName) {
      const opt = f.acroField.getInheritableAttribute(N('Opt'));
      const i = Number(raw.decodeText());
      const exported = opt instanceof PDFArray && Number.isInteger(i) ? str(opt.lookup(i)) : undefined;
      if (exported !== undefined) raw = PDFHexString.fromText(exported);
    }
    const values = rawValues(raw) ?? (f instanceof PDFCheckBox || f instanceof PDFRadioGroup ? ['Off'] : f instanceof PDFOptionList ? [] : ['']);
    out.push({ name: f.getName(), values, raw });
  }
  return out;
}

/** Dotted names as a tree, for the nested FDF and XFDF field lists. */
interface FieldNode {
  part: string;
  entry?: FieldEntry;
  kids: FieldNode[];
}

function fieldTree(entries: FieldEntry[]): FieldNode[] {
  const roots: FieldNode[] = [];
  for (const e of entries) {
    let level = roots;
    const parts = e.name.split('.');
    parts.forEach((part, i) => {
      let node = level.find((n) => n.part === part);
      if (!node) level.push((node = { part, kids: [] }));
      if (i === parts.length - 1) node.entry = e;
      level = node.kids;
    });
  }
  return roots;
}

// ---------------------------------------------------------------- export

export interface ExportDataOptions {
  format: DataFormat;
  /** The PDF's file name, recorded in the file so Acrobat knows which document it is for. */
  fileName: string;
  comments?: boolean;
  fields?: boolean;
}

export interface ExportDataResult {
  data: Uint8Array;
  /** Comments written (replies and review states not counted). */
  comments: number;
  fields: number;
}

/**
 * The comments and field values of `pdfBytes` (a document with the annotations written
 * into it, see the module comment) as an FDF or XFDF file.
 */
export async function exportData(pdfBytes: Uint8Array, opts: ExportDataOptions): Promise<ExportDataResult> {
  const doc = await load(pdfBytes);
  const annots = opts.comments === false ? [] : collectAnnots(doc);
  const fields = opts.fields === false ? [] : collectFields(doc);
  const comments = annots.filter((a) => !a.dict.get(N('IRT'))).length;
  const data = opts.format === 'xfdf' ? utf8(toXfdf(doc, annots, fields, opts.fileName)) : toFdf(doc, annots, fields, opts.fileName);
  return { data, comments, fields: fields.length };
}

function flagsText(f: number | undefined): string | undefined {
  if (!f) return undefined;
  const list = FLAGS.filter(([, bit]) => f & bit).map(([name]) => name);
  return list.length ? list.join(',') : undefined;
}

function pairs(v: number[]): string {
  const out: string[] = [];
  for (let i = 0; i + 1 < v.length; i += 2) out.push(`${fmt(v[i])},${fmt(v[i + 1])}`);
  return out.join(';');
}

function xfdfAnnot(a: PageAnnot, doc: PDFDocument): string {
  const d = a.dict;
  const get = (k: string) => d.lookup(N(k));
  const attrs: [string, string | undefined][] = [];
  const add = (k: string, v: string | undefined) => v !== undefined && v !== '' && attrs.push([k, v]);
  const r = nums(get('Rect'));
  add('page', String(a.page));
  add('rect', r.length === 4 ? r.map(fmt).join(',') : undefined);
  add('color', colorHex(get('C')));
  add('interior-color', colorHex(get('IC')));
  add('name', str(get('NM')));
  add('title', str(get('T')));
  add('subject', str(get('Subj')));
  add('date', str(get('M')));
  add('creationdate', str(get('CreationDate')));
  add('flags', flagsText(num(get('F'))));
  const ca = num(get('CA'));
  if (ca !== undefined && ca !== 1) add('opacity', fmt(ca));
  const bs = get('BS');
  const width = bs instanceof PDFDict ? num(bs.lookup(N('W'))) : nums(get('Border'))[2];
  if (width !== undefined) add('width', fmt(width));
  const dash = bs instanceof PDFDict ? nameOrStr(bs.lookup(N('S'))) : undefined;
  const be = get('BE');
  const effect = be instanceof PDFDict ? nameOrStr(be.lookup(N('S'))) : undefined;
  // The standard effect is /C; some writers (this app among them) spell it out.
  if (be instanceof PDFDict && (effect === 'C' || effect === 'Cloudy')) {
    add('style', 'cloudy');
    add('intensity', fmt(num(be.lookup(N('I'))) ?? 1));
  } else if (dash === 'D') add('style', 'dash');
  const irt = d.get(N('IRT'));
  if (irt instanceof PDFRef) {
    const parent = doc.context.lookup(irt);
    add('inreplyto', parent instanceof PDFDict ? str(parent.lookup(N('NM'))) : undefined);
    add('replyType', nameOrStr(get('RT')) === 'Group' ? 'group' : 'reply');
  }
  add('state', nameOrStr(get('State')));
  add('statemodel', nameOrStr(get('StateModel')));
  add('icon', nameOrStr(get('Name')));
  const rot = num(get('Rotate'));
  if (rot) add('rotation', fmt(rot));
  const rd = nums(get('RD'));
  if (rd.length === 4) add('fringe', rd.map(fmt).join(','));
  const qp = nums(get('QuadPoints'));
  if (qp.length) add('coords', qp.map(fmt).join(','));
  if (a.subtype === 'Line') {
    const l = nums(get('L'));
    if (l.length === 4) {
      add('start', `${fmt(l[0])},${fmt(l[1])}`);
      add('end', `${fmt(l[2])},${fmt(l[3])}`);
    }
    const le = get('LE');
    const ends = le instanceof PDFArray ? le.asArray().map((x) => nameOrStr(x) ?? 'None') : [];
    if (ends[0]) add('head', ends[0]);
    if (ends[1]) add('tail', ends[1]);
  }
  if (a.subtype === 'Text' && get('Open') === PDFBool.True) add('open', 'yes');

  const inner: string[] = [];
  const contents = str(get('Contents'));
  if (contents) inner.push(`<contents>${escapeText(contents)}</contents>`);
  const da = str(get('DA'));
  if (da) inner.push(`<defaultappearance>${escapeText(da)}</defaultappearance>`);
  const ds = str(get('DS'));
  if (ds) inner.push(`<defaultstyle>${escapeText(ds)}</defaultstyle>`);
  if (a.subtype === 'Polygon' || a.subtype === 'PolyLine') inner.push(`<vertices>${pairs(nums(get('Vertices')))}</vertices>`);
  if (a.subtype === 'Ink') {
    const list = get('InkList');
    const paths = list instanceof PDFArray ? list.asArray().map((p) => nums(doc.context.lookup(p))) : [];
    inner.push(`<inklist>${paths.map((p) => `<gesture>${pairs(p)}</gesture>`).join('')}</inklist>`);
  }
  const popup = get('Popup');
  if (popup instanceof PDFDict) {
    const pr = nums(popup.lookup(N('Rect')));
    const pa: string[] = [`page="${a.page}"`];
    if (pr.length === 4) pa.push(`rect="${pr.map(fmt).join(',')}"`);
    pa.push(`open="${popup.lookup(N('Open')) === PDFBool.True ? 'yes' : 'no'}"`);
    const pf = flagsText(num(popup.lookup(N('F'))));
    if (pf) pa.push(`flags="${pf}"`);
    inner.push(`<popup ${pa.join(' ')}/>`);
  }
  const head = `<${XFDF_NAMES[a.subtype]} ${attrs.map(([k, v]) => `${k}="${escapeAttr(v!)}"`).join(' ')}`;
  return inner.length ? `${head}>${inner.join('')}</${XFDF_NAMES[a.subtype]}>` : `${head}/>`;
}

function xfdfFields(nodes: FieldNode[]): string {
  return nodes
    .map((n) => {
      const values = n.entry ? n.entry.values.map((v) => `<value>${escapeText(v)}</value>`).join('') : '';
      return `<field name="${escapeAttr(n.part)}">${values}${xfdfFields(n.kids)}</field>`;
    })
    .join('');
}

function toXfdf(doc: PDFDocument, annots: PageAnnot[], fields: FieldEntry[], fileName: string): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">'];
  if (annots.length) lines.push('<annots>', ...annots.map((a) => xfdfAnnot(a, doc)), '</annots>');
  if (fields.length) lines.push(`<fields>${xfdfFields(fieldTree(fields))}</fields>`);
  lines.push(`<f href="${escapeAttr(fileName)}"/>`);
  const ids = fileIds(doc);
  if (ids) lines.push(`<ids original="${ids[0]}" modified="${ids[1]}"/>`);
  lines.push('</xfdf>', '');
  return lines.join('\n');
}

/** Keys that tie an annotation to its document (its page, its place in the structure tree). */
const DOC_KEYS = ['P', 'StructParent', 'Parent'];

function toFdf(doc: PDFDocument, annots: PageAnnot[], fields: FieldEntry[], fileName: string): Uint8Array {
  const ctx = doc.context;
  const exported = new Set(annots.map((a) => a.ref.toString()));
  const list: PDFRef[] = [];
  for (const a of annots) {
    for (const k of DOC_KEYS) if (k !== 'Parent') a.dict.delete(N(k));
    a.dict.set(N('Page'), PDFNumber.of(a.page));
    list.push(a.ref);
    // The popup goes along, in the list too (with its page), as Acrobat writes it.
    const popRef = a.dict.get(N('Popup'));
    const pop = ctx.lookup(popRef);
    if (popRef instanceof PDFRef && pop instanceof PDFDict && !exported.has(popRef.toString())) {
      pop.delete(N('P'));
      pop.delete(N('StructParent'));
      pop.set(N('Page'), PDFNumber.of(a.page));
      exported.add(popRef.toString());
      list.push(popRef);
    }
  }
  // Everything the annotations refer to (popups, the comments replies answer, appearance
  // streams with their fonts and images), and nothing that leads back into the document.
  const keep = new Map<string, [PDFRef, PDFObject]>();
  const visit = (o: PDFObject | undefined, isRoot = false): void => {
    if (o instanceof PDFRef) {
      if (keep.has(o.toString())) return;
      const target = ctx.lookup(o);
      if (!target) return;
      const type = target instanceof PDFDict ? nameOrStr(target.lookup(N('Type'))) : undefined;
      if (!isRoot && type && ['Page', 'Pages', 'Catalog', 'StructElem', 'StructTreeRoot'].includes(type)) return;
      keep.set(o.toString(), [o, target]);
      visit(target);
    } else if (o instanceof PDFDict) {
      for (const [k, v] of o.entries()) {
        // A popup's parent is its annotation (kept); any other parent leads into the document.
        if (k === N('P') || (k === N('Parent') && !(v instanceof PDFRef && exported.has(v.toString())))) continue;
        visit(v);
      }
    } else if (o instanceof PDFStream) {
      visit(o.dict);
    } else if (o instanceof PDFArray) {
      for (const v of o.asArray()) visit(v);
    }
  };
  for (const ref of list) visit(ref, true);

  const fdf = ctx.obj({}) as PDFDict;
  fdf.set(N('F'), PDFHexString.fromText(fileName));
  const ids = fileIds(doc);
  if (ids) fdf.set(N('ID'), ctx.obj([PDFHexString.of(ids[0]), PDFHexString.of(ids[1])]));
  if (list.length) fdf.set(N('Annots'), ctx.obj(list));
  if (fields.length) {
    const build = (nodes: FieldNode[]): PDFDict[] =>
      nodes.map((n) => {
        const d = ctx.obj({}) as PDFDict;
        d.set(N('T'), PDFHexString.fromText(n.part));
        if (n.entry) {
          const raw = n.entry.raw;
          if (raw instanceof PDFName || raw instanceof PDFString || raw instanceof PDFHexString) d.set(N('V'), raw);
          else if (raw instanceof PDFArray) d.set(N('V'), ctx.obj(raw.asArray().map((x) => (x instanceof PDFName ? x : PDFHexString.fromText(nameOrStr(x) ?? '')))));
          else d.set(N('V'), n.entry.values[0] === 'Off' ? N('Off') : PDFHexString.fromText(n.entry.values[0] ?? ''));
        }
        if (n.kids.length) d.set(N('Kids'), ctx.obj(build(n.kids)));
        return d;
      });
    fdf.set(N('Fields'), ctx.obj(build(fieldTree(fields))));
  }
  const rootNum = ctx.largestObjectNumber + 1;
  const root = ctx.obj({ FDF: fdf });
  const parts: Uint8Array[] = [utf8('%FDF-1.2\n'), new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])];
  const write = (numGen: string, o: PDFObject) => parts.push(utf8(`${numGen} obj\n`), objectBytes(o), utf8('\nendobj\n'));
  write(`${rootNum} 0`, root);
  const sorted = [...keep.values()].sort((a, b) => a[0].objectNumber - b[0].objectNumber);
  for (const [ref, o] of sorted) write(`${ref.objectNumber} ${ref.generationNumber}`, o);
  parts.push(utf8(`trailer\n<< /Root ${rootNum} 0 R >>\n%%EOF\n`));
  return concat(parts);
}

// ---------------------------------------------------------------- import

export interface ImportDataResult {
  /** New annotations per page index (ids from the file's /NM, or given by newId). */
  annotations: Annotation[][];
  /** Comments read (replies and review states, which join their comment, not counted). */
  count: number;
  /** Comments of kinds the editor does not handle, or for pages the document lacks. */
  skipped: number;
  /** Values for the document's fields, as the store keeps edits (FieldValue). */
  fields: Record<string, FieldValue>;
  /** Field names in the file that the document does not have. */
  unknownFields: string[];
}

/** What a file looks like: FDF starts with its header, XFDF is XML. */
export function detectFormat(data: Uint8Array): DataFormat | null {
  const head = new TextDecoder('latin1').decode(data.subarray(0, 1024)).replace(/^﻿|^\xef\xbb\xbf/, '');
  if (/%FDF-\d/.test(head)) return 'fdf';
  if (/<(?:\w+:)?xfdf[\s>]/.test(head) || /^\s*<\?xml/.test(head)) return 'xfdf';
  return null;
}

interface RawAnnots {
  /** Builds the annotation dictionaries in the scratch document; returns them with their page. */
  build(ctx: PDFContext): { page: number; ref: PDFRef; dict: PDFDict }[];
  fields: Map<string, string[]>;
}

// ---- XFDF

function flagsOf(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const words = s.toLowerCase().split(/[\s,]+/).filter(Boolean);
  return FLAGS.reduce((acc, [name, bit]) => (words.includes(name) ? acc | bit : acc), 0);
}

function readXfdf(xml: string): RawAnnots {
  const root = parseXml(xml);
  if (root.name !== 'xfdf') throw new Error('This is not an XFDF file.');
  const fields = new Map<string, string[]>();
  const walk = (el: XmlElement, prefix: string) => {
    for (const f of childElements(el, 'field')) {
      const name = prefix + (f.attrs.name ?? '');
      const values = childElements(f).filter((c) => c.name === 'value' || c.name === 'value-richtext').map(textContent);
      if (values.length) fields.set(name, values);
      walk(f, name + '.');
    }
  };
  for (const fs of childElements(root, 'fields')) walk(fs, '');
  const elements = childElements(root, 'annots').flatMap((a) => childElements(a)).filter((e) => XFDF_SUBTYPES[e.name]);
  return { fields, build: (ctx) => buildXfdfAnnots(ctx, elements) };
}

function buildXfdfAnnots(ctx: PDFContext, elements: XmlElement[]) {
  const out: { page: number; ref: PDFRef; dict: PDFDict }[] = [];
  const byName = new Map<string, PDFRef>();
  const pending: { dict: PDFDict; parent: string }[] = [];
  for (const el of elements) {
    const at = el.attrs;
    const subtype = XFDF_SUBTYPES[el.name];
    const page = Number(at.page ?? 0);
    const rect = numberList(at.rect);
    if (!Number.isInteger(page) || rect.length !== 4) continue;
    const dict = ctx.obj({ Type: 'Annot', Subtype: subtype, Rect: rect }) as PDFDict;
    const set = (k: string, v: PDFObject | undefined) => v && dict.set(N(k), v);
    const text = (s: string | undefined) => (s ? PDFHexString.fromText(s) : undefined);
    const color = (s: string | undefined) => {
      const c = hexColor(s);
      return c ? ctx.obj(c) : undefined;
    };
    set('C', color(at.color));
    set('IC', color(at['interior-color']));
    set('NM', text(at.name));
    set('T', text(at.title));
    set('Subj', text(at.subject));
    set('M', at.date ? PDFString.of(at.date) : undefined);
    set('CreationDate', at.creationdate ? PDFString.of(at.creationdate) : undefined);
    const flags = flagsOf(at.flags);
    if (flags !== undefined) set('F', PDFNumber.of(flags));
    if (at.opacity !== undefined && Number.isFinite(Number(at.opacity))) set('CA', PDFNumber.of(Number(at.opacity)));
    if (at.width !== undefined || at.style === 'dash') {
      const bs = ctx.obj({ W: Number(at.width ?? 1) || 0, S: at.style === 'dash' ? 'D' : 'S' }) as PDFDict;
      if (at.style === 'dash') bs.set(N('D'), ctx.obj(numberList(at.dashes).length ? numberList(at.dashes) : [3]));
      set('BS', bs);
    }
    if (at.style === 'cloudy') set('BE', ctx.obj({ S: 'C', I: Number(at.intensity ?? 1) || 1 }));
    if (at.icon) set('Name', N(at.icon.replace(/[^\x21-\x7e]/g, '') || 'Note'));
    if (at.rotation !== undefined && Number(at.rotation)) set('Rotate', PDFNumber.of(Number(at.rotation)));
    if (at.state) set('State', PDFString.of(at.state));
    if (at.statemodel) set('StateModel', PDFString.of(at.statemodel));
    if (at.open === 'yes' && subtype === 'Text') set('Open', PDFBool.True);
    const fringe = numberList(at.fringe);
    if (fringe.length === 4) set('RD', ctx.obj(fringe));
    const coords = numberList(at.coords);
    if (coords.length >= 8) set('QuadPoints', ctx.obj(coords));
    if (subtype === 'Line') {
      const l = [...numberList(at.start), ...numberList(at.end)];
      if (l.length === 4) set('L', ctx.obj(l));
      if (at.head || at.tail) set('LE', ctx.obj([N(at.head || 'None'), N(at.tail || 'None')]));
    }
    // Contents: plain text, or the text of the rich text when that is all there is.
    const contents = childElement(el, 'contents');
    const rich = childElement(el, 'contents-richtext');
    if (contents) set('Contents', text(textContent(contents)));
    else if (rich) set('Contents', text(richToPlain(rich)));
    const da = childElement(el, 'defaultappearance');
    if (da) set('DA', PDFString.of(textContent(da)));
    const ds = childElement(el, 'defaultstyle');
    if (ds) set('DS', PDFString.of(textContent(ds)));
    const vertices = childElement(el, 'vertices');
    if (vertices) set('Vertices', ctx.obj(numberList(textContent(vertices))));
    const ink = childElement(el, 'inklist');
    if (ink) set('InkList', ctx.obj(childElements(ink, 'gesture').map((g) => numberList(textContent(g)))));
    if (at.inreplyto) {
      set('RT', N(at.replyType?.toLowerCase() === 'group' ? 'Group' : 'R'));
      pending.push({ dict, parent: at.inreplyto });
    }
    const ref = ctx.register(dict);
    if (at.name) byName.set(at.name, ref);
    out.push({ page, ref, dict });
    const popup = childElement(el, 'popup');
    const pr = numberList(popup?.attrs.rect);
    if (popup && pr.length === 4) {
      const pd = ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: pr, Parent: ref, Open: popup.attrs.open === 'yes' }) as PDFDict;
      const pf = flagsOf(popup.attrs.flags);
      if (pf !== undefined) pd.set(N('F'), PDFNumber.of(pf));
      const pref = ctx.register(pd);
      dict.set(N('Popup'), pref);
      out.push({ page, ref: pref, dict: pd });
    }
  }
  for (const { dict, parent } of pending) {
    const ref = byName.get(parent);
    if (ref) dict.set(N('IRT'), ref);
  }
  return out;
}

/** The text of an XHTML rich text body, one line per paragraph. */
function richToPlain(el: XmlElement): string {
  const out: string[] = [];
  const walk = (n: XmlElement) => {
    let line = '';
    for (const c of n.children) {
      if (typeof c === 'string') line += c;
      else if (c.name === 'p' || c.name === 'div') {
        if (line) out.push(line), (line = '');
        walk(c);
      } else if (c.name === 'body' || c.name === 'html') {
        walk(c);
      } else if (c.name === 'br') line += '\n';
      else line += textContent(c);
    }
    if (line) out.push(line);
  };
  walk(el);
  return out.join('\n').replace(/\r\n?/g, '\n');
}

// ---- FDF

async function readFdf(bytes: Uint8Array): Promise<RawAnnots> {
  const copy = bytes.slice();
  // pdf-lib's parser reads FDF syntax as it is, given a PDF header.
  const head = new TextDecoder('latin1').decode(copy.subarray(0, 1024));
  const at = head.indexOf('%FDF-');
  if (at < 0) throw new Error('This is not an FDF file.');
  copy.set(utf8('%PDF-'), at);
  const src = await PDFParser.forBytesWithOptions(copy, Infinity, false, false).parseDocument();
  let root = src.lookup(src.trailerInfo.Root);
  if (!(root instanceof PDFDict) || !(root.lookup(N('FDF')) instanceof PDFDict)) {
    // No usable trailer: the catalog is the object with the /FDF dictionary.
    root = src.enumerateIndirectObjects().map(([, o]) => o).find((o) => o instanceof PDFDict && o.lookup(N('FDF')) instanceof PDFDict);
  }
  if (!(root instanceof PDFDict)) throw new Error('This FDF file has no form data or comments.');
  const fdf = root.lookup(N('FDF')) as PDFDict;

  const fields = new Map<string, string[]>();
  const walk = (list: PDFObject | undefined, prefix: string, depth: number) => {
    if (!(list instanceof PDFArray) || depth > 32) return;
    for (const item of list.asArray()) {
      const f = src.lookup(item);
      if (!(f instanceof PDFDict)) continue;
      const t = str(f.lookup(N('T')));
      const name = t === undefined ? prefix.replace(/\.$/, '') : prefix + t;
      const v = rawValues(f.lookup(N('V')));
      if (v && name) fields.set(name, v);
      walk(f.lookup(N('Kids')), name ? name + '.' : '', depth + 1);
    }
  };
  walk(fdf.lookup(N('Fields')), '', 0);

  const annots = fdf.lookup(N('Annots'));
  const entries = annots instanceof PDFArray ? annots.asArray() : [];
  return {
    fields,
    build(ctx) {
      const copier = PDFObjectCopier.for(src, ctx);
      const out: { page: number; ref: PDFRef; dict: PDFDict }[] = [];
      for (const e of entries) {
        const own = src.lookup(e);
        if (!(own instanceof PDFDict)) continue;
        const page = num(own.lookup(N('Page'))) ?? 0;
        const ref = copier.copy(e instanceof PDFRef ? e : src.register(own));
        const dict = ctx.lookup(ref);
        if (!(dict instanceof PDFDict)) continue;
        dict.delete(N('Page'));
        out.push({ page, ref, dict });
      }
      return out;
    },
  };
}

/** Raw field values as the store keeps edits, for the document's fields. */
function fieldValues(doc: PDFDocument, raw: Map<string, string[]>): { fields: Record<string, FieldValue>; unknown: string[] } {
  const fields: Record<string, FieldValue> = {};
  const unknown: string[] = [];
  let form;
  try {
    form = doc.getForm();
  } catch {
    return { fields, unknown: [...raw.keys()] };
  }
  for (const [name, values] of raw) {
    const f = form.getFieldMaybe(name);
    const v = values[0] ?? '';
    if (f instanceof PDFTextField) {
      // Longer than the field allows: pdf-lib refuses the value at every later save.
      const max = f.getMaxLength();
      const text = values.join('\n').replace(/\r\n?/g, '\n');
      fields[name] = max !== undefined && max > 0 ? text.slice(0, max) : text;
    }
    else if (f instanceof PDFCheckBox) fields[name] = v !== '' && v !== 'Off';
    else if (f instanceof PDFRadioGroup) {
      if (v === '' || v === 'Off') fields[name] = '';
      else if (f.getOptions().includes(v)) fields[name] = v;
      else unknown.push(name);
    } else if (f instanceof PDFDropdown) {
      if (v === '' || v === 'Off') fields[name] = '';
      else if (f.getOptions().includes(v) || f.isEditable()) fields[name] = v;
      else unknown.push(name);
    } else if (f instanceof PDFOptionList) fields[name] = values.filter((x) => f.getOptions().includes(x));
    else if (!f) unknown.push(name);
  }
  return { fields, unknown };
}

/**
 * Read an FDF or XFDF file for the document `pdfBytes`: its comments as model annotations
 * (page by page) and its field values. The document itself is not changed.
 */
export async function importData(pdfBytes: Uint8Array, data: Uint8Array, newId: () => string): Promise<ImportDataResult> {
  const format = detectFormat(data);
  if (!format) throw new Error('This is not an FDF or XFDF file.');
  let raw: RawAnnots;
  try {
    raw = format === 'fdf' ? await readFdf(data) : readXfdf(new TextDecoder('utf-8').decode(data));
  } catch (e) {
    // Our own messages stay; a parser's error (with its byte offset) says nothing to people.
    if (e instanceof Error && /^This /.test(e.message)) throw e;
    console.error(e);
    throw new Error(format === 'fdf' ? 'This FDF file is damaged and cannot be read.' : 'This XFDF file is damaged and cannot be read.');
  }
  const doc = await load(pdfBytes);
  const pages = doc.getPages();
  // Only the file's annotations are read: the document's own stay out of the scratch copy.
  for (const p of pages) p.node.delete(N('Annots'));
  let roots = 0;
  let outside = 0;
  for (const { page, ref, dict } of raw.build(doc.context)) {
    const isRoot = nameOrStr(dict.lookup(N('Subtype'))) !== 'Popup' && !dict.get(N('IRT'));
    const p = pages[page];
    if (!p) {
      if (isRoot) outside++;
      continue;
    }
    if (isRoot) roots++;
    dict.set(N('P'), p.ref);
    p.node.addAnnot(ref);
  }
  const res = await importAnnotations(doc, pages.map(geomOf), newId);
  // Nothing of ours (no private model) came from a foreign file: what importAnnotations kept
  // as "the file's own keys" would point at the scratch copy, so imported comments are new.
  for (const list of res.annotations) for (const a of list) delete a.foreign;
  const { fields, unknown } = fieldValues(doc, raw.fields);
  return { annotations: res.annotations, count: res.count, skipped: outside + Math.max(0, roots - res.count), fields, unknownFields: unknown };
}
