/**
 * Form field recognition for whole documents: gathers each page's lines, boxes and
 * text, proposes fields (detect.ts), and turns accepted proposals into AcroForm fields.
 * Loaded on demand (Form › Detect fields).
 */
import { PDFArray, PDFCheckBox, PDFHexString, PDFName, PDFNumber, PDFRadioGroup, PDFTextField, type PDFWidgetAnnotation, StandardFonts, type PDFDocument } from '@cantoo/pdf-lib';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { FieldInfo } from '../forms';
import { placeField, saveForm } from '../forms';
import { loadForEdit } from '../pageTree';
import type { Rect } from '../types';
import { apply, inv, mul, type M } from '../content/matrix';
import type { Raster } from '../ocr/raster';
import { assignNames, detectPage, type Candidate, type TextItemIn } from './detect';
import { pageVectors, type Line, type Shape } from './vectors';
import { rasterVectors } from './raster';

export { assignNames, detectPage, nameFromLabel, kindFromLabel, type ProposalKind } from './detect';

export interface Proposal extends Candidate {
  id: string;
  name: string;
}

/** Resolution for reading the rulings of scanned pages. */
export const SCAN_DPI = 120;

export interface DetectOptions {
  /** Pages to look at (0-based). */
  pages: number[];
  /** Fields already in the document (their widgets are skipped, their names kept free). */
  fields: FieldInfo[];
  /** Render a page (for scans without vector content), at `dpi`, upright. */
  render?: (page: PDFPageProxy, dpi: number) => Promise<Raster | null>;
  onProgress?: (done: number, total: number) => void;
}

const bounds = (pts: { x: number; y: number }[]): Rect => {
  const xs = pts.map((q) => q.x);
  const ys = pts.map((q) => q.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
};
const mapRect = (m: M, r: Rect): Rect => bounds([apply(m, r.x, r.y), apply(m, r.x + r.w, r.y), apply(m, r.x, r.y + r.h), apply(m, r.x + r.w, r.y + r.h)]);

function mapLine(m: M, l: Line): Line {
  const [p, q] = l.dir === 'h' ? [apply(m, l.a0, l.at), apply(m, l.a1, l.at)] : [apply(m, l.at, l.a0), apply(m, l.at, l.a1)];
  return Math.abs(p.y - q.y) < Math.abs(p.x - q.x)
    ? { dir: 'h', a0: Math.min(p.x, q.x), a1: Math.max(p.x, q.x), at: (p.y + q.y) / 2, thickness: l.thickness }
    : { dir: 'v', a0: Math.min(p.y, q.y), a1: Math.max(p.y, q.y), at: (p.x + q.x) / 2, thickness: l.thickness };
}

/** Horizontal text of the text layer, in the upright frame `m`. */
async function textItems(page: PDFPageProxy, m: M): Promise<TextItemIn[]> {
  const tc = await page.getTextContent();
  const out: TextItemIn[] = [];
  for (const item of tc.items) {
    if (!('str' in item) || !item.str) continue;
    const t = mul(item.transform as M, m);
    const size = Math.hypot(t[0], t[1]);
    if (size <= 0 || t[0] <= 0 || Math.abs(t[1]) > 0.02 * size) continue;
    out.push({ str: item.str, x: t[4], y: t[5], w: item.width, size });
  }
  return out;
}

/** Propose fields for the pages of a document. */
export async function detectFields(bytes: Uint8Array, pdf: { getPage(n: number): Promise<PDFPageProxy> }, o: DetectOptions): Promise<Proposal[]> {
  const doc = await loadForEdit(bytes);
  const all: Candidate[] = [];
  let done = 0;
  for (const index of o.pages) {
    const page = await pdf.getPage(index + 1);
    // Detect in the page as shown (upright, y up): user space → this frame.
    const vp = page.getViewport({ scale: 1 });
    const toUpright = mul(vp.transform as M, [1, 0, 0, -1, 0, vp.height]);
    const back = inv(toUpright)!;
    const box = { x: 0, y: 0, w: vp.width, h: vp.height };
    let lines: Line[] = [];
    let shapes: Shape[] = [];
    let other: Rect[] = [];
    let imageCover = 0;
    try {
      const v = pageVectors(doc.getPage(index));
      lines = v.lines.map((l) => mapLine(toUpright, l));
      shapes = v.shapes.map((s) => ({ ...s, rect: mapRect(toUpright, s.rect) }));
      other = v.other.map((r) => mapRect(toUpright, r));
      imageCover = v.imageCover;
    } catch (e) {
      console.warn('Form detection: cannot read the content of page', index + 1, e);
    }
    // A scan: read the rulings from the picture.
    if (o.render && lines.length + shapes.length < 3 && imageCover > 0.5) {
      const img = await o.render(page, SCAN_DPI);
      if (img) ({ lines, shapes } = rasterVectors(img, SCAN_DPI, box.h));
    }
    const existing = o.fields.flatMap((f) => f.widgets.filter((w) => w.page === index).map((w) => mapRect(toUpright, w.rect)));
    const text = await textItems(page, toUpright);
    for (const c of detectPage({ page: index, box, text, lines, shapes, existing, other })) all.push({ ...c, rect: mapRect(back, c.rect) });
    o.onProgress?.(++done, o.pages.length);
  }
  let n = 0;
  return assignNames(all, o.fields.map((f) => f.name)).map((c) => ({ ...c, id: `fp${++n}` }));
}

/** An unsigned signature field (pdf-lib has no way to create one). */
function addSignatureField(doc: PDFDocument, page: number, r: Rect, name: string) {
  const ctx = doc.context;
  const pg = doc.getPage(page);
  const ap = ctx.register(ctx.formXObject([], { BBox: [0, 0, r.w, r.h] }));
  const widget = ctx.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    T: PDFHexString.fromText(name),
    Rect: [r.x, r.y, r.x + r.w, r.y + r.h],
    F: 4,
    P: pg.ref,
    AP: { N: ap },
  });
  const ref = ctx.register(widget);
  pg.node.addAnnot(ref);
  const form = doc.getForm(); // creates the AcroForm when missing
  const fields = form.acroForm.dict.lookup(PDFName.of('Fields'));
  if (fields instanceof PDFArray) fields.push(ref);
  else form.acroForm.dict.set(PDFName.of('Fields'), ctx.obj([ref]));
}

/**
 * No border and no background: the page already draws the box or line the field sits on
 * (and a flattened value in it stays visible). Redraw the appearance afterwards.
 */
function plain(w: PDFWidgetAnnotation, r: Rect) {
  w.setRectangle({ x: r.x, y: r.y, width: Math.max(4, r.w), height: Math.max(4, r.h) });
  const mk = w.getAppearanceCharacteristics();
  mk?.dict.delete(PDFName.of('BG'));
  mk?.dict.delete(PDFName.of('BC'));
  w.getOrCreateBorderStyle().setWidth(0);
}

/** Radio export values: names without characters that need escaping. */
const exportValue = (label: string, i: number) => label.replace(/[\s.]+/g, ' ').trim().slice(0, 40) || `Choice${i + 1}`;

/** Turn proposals into form fields; returns the new document and the names created. */
export async function createProposedFields(bytes: Uint8Array, proposals: Proposal[]): Promise<{ bytes: Uint8Array; names: string[] }> {
  const doc = await loadForEdit(bytes);
  const form = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const names: string[] = [];
  for (const p of proposals) {
    const existing = form.getFieldMaybe(p.name);
    if (p.kind === 'radio') {
      const options = existing instanceof PDFRadioGroup ? existing.getOptions() : [];
      if (existing && !(existing instanceof PDFRadioGroup)) throw new Error(`A field named “${p.name}” already exists.`);
      const group = existing instanceof PDFRadioGroup ? existing : form.createRadioGroup(p.name);
      let value = exportValue(p.label, options.length);
      for (let i = 2; options.includes(value); i++) value = `${exportValue(p.label, options.length)} ${i}`;
      group.addOptionToPage(value, doc.getPage(p.page), { x: p.rect.x, y: p.rect.y, width: p.rect.w, height: p.rect.h });
      const ws = group.acroField.getWidgets();
      plain(ws[ws.length - 1], p.rect);
      group.updateAppearances();
      if (!names.includes(p.name)) names.push(p.name);
      continue;
    }
    if (existing) throw new Error(`A field named “${p.name}” already exists.`);
    if (p.kind === 'signature') addSignatureField(doc, p.page, p.rect, p.name);
    else {
      const f = placeField(doc, p.kind === 'checkbox' ? 'checkbox' : 'text', p.page, p.rect, p.name, font);
      plain(f.acroField.getWidgets()[0], p.rect);
      if (f instanceof PDFTextField) f.updateAppearances(font);
      else if (f instanceof PDFCheckBox) f.updateAppearances();
      if (f instanceof PDFTextField) {
        if (p.multiline) f.enableMultiline();
        if (p.comb && p.comb > 1) {
          f.setMaxLength(p.comb);
          f.enableCombing();
        }
        if (p.label && p.label !== p.name) f.acroField.dict.set(PDFName.of('TU'), PDFHexString.fromText(p.label.slice(0, 200)));
      }
    }
    names.push(p.name);
  }
  // Signature fields ask viewers to treat the document as one to sign.
  if (proposals.some((p) => p.kind === 'signature') && !form.acroForm.dict.has(PDFName.of('SigFlags'))) form.acroForm.dict.set(PDFName.of('SigFlags'), PDFNumber.of(1));
  return { bytes: await saveForm(doc), names };
}
