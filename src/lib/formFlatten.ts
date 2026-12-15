/**
 * Flattening a form: every field is painted into its page as a reader shows it, then removed.
 *
 * pdf-lib's own form.flatten() is not used: it painted hidden fields too, ignored the
 * appearance's /Matrix (a field Acrobat turned with its page landed beside its box), and a
 * widget whose appearance it could not find lost its value without a word.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState, type PDFDocument, type PDFPage } from '@cantoo/pdf-lib';
import { normalAppearance, transformedBox } from './foreignAppearance';

const N = PDFName.of;
// Annotation flags: Hidden (2) and NoView (6) keep a field off the screen.
const HIDDEN = 1 << 1;
const NO_VIEW = 1 << 5;

const nums = (o: unknown): number[] => (o instanceof PDFArray ? o.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : NaN)) : []);

/** The widget's normal appearance; a check box or radio button without /AS shows its field's value. */
function appearanceOf(widget: PDFDict, field: PDFDict | undefined): PDFStream | undefined {
  const own = normalAppearance(widget);
  if (own || widget.has(N('AS'))) return own;
  const states = (widget.lookup(N('AP')) as PDFDict | undefined)?.lookup?.(N('N'));
  if (!(states instanceof PDFDict) || states instanceof PDFStream) return undefined;
  let v: unknown;
  for (let d: PDFDict | undefined = field ?? widget, i = 0; d && v === undefined && i < 32; d = d.lookup(N('Parent')) as PDFDict | undefined, i++) v = d.lookup(N('V'));
  const state = (v instanceof PDFName ? states.lookup(v) : undefined) ?? states.lookup(N('Off'));
  return state instanceof PDFStream ? state : undefined;
}

function contentOf(stream: PDFStream): string {
  let bytes: Uint8Array;
  if (stream instanceof PDFRawStream) bytes = stream.dict.has(N('Filter')) ? decodePDFRawStream(stream).decode() : stream.contents;
  else bytes = (stream as PDFStream & { getUnencodedContents?(): Uint8Array }).getUnencodedContents?.() ?? stream.getContents();
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

const DEVICE_SPACES = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Pattern']);

/**
 * Whether an appearance uses a font, colour space, picture or graphics state it does not
 * carry in its /Resources. Readers then draw it wrongly or leave it out (a field's
 * appearance written for another document, or cut down by a program that rewrote it).
 */
export function appearanceMissesResources(stream: PDFStream): boolean {
  let content: string;
  try {
    content = contentOf(stream);
  } catch {
    return true;
  }
  const res = stream.dict.lookup(N('Resources'));
  const has = (cat: string, name: string) => {
    const d = res instanceof PDFDict ? res.lookup(N(cat)) : undefined;
    return d instanceof PDFDict && d.has(N(name));
  };
  const name = String.raw`\/([^\s\/<>\[\]()%{}]+)`;
  const uses: [RegExp, string][] = [
    [new RegExp(String.raw`${name}\s+[-+.\d]+\s+Tf\b`, 'g'), 'Font'],
    [new RegExp(String.raw`${name}\s+(?:cs|CS)\b`, 'g'), 'ColorSpace'],
    [new RegExp(String.raw`${name}\s+Do\b`, 'g'), 'XObject'],
    [new RegExp(String.raw`${name}\s+gs\b`, 'g'), 'ExtGState'],
  ];
  for (const [re, cat] of uses) {
    for (const m of content.matchAll(re)) {
      if (cat === 'ColorSpace' && DEVICE_SPACES.has(m[1])) continue;
      if (!has(cat, m[1])) return true;
    }
  }
  return false;
}

/** Whether a field shows its value through an appearance a reader cannot draw as it is. */
export function hasBrokenAppearance(widgets: PDFDict[]): boolean {
  return widgets.some((w) => {
    const ap = normalAppearance(w);
    return !!ap && appearanceMissesResources(ap);
  });
}

/** Draws one widget's appearance into the page, fitted into its /Rect as viewers fit it. */
function paintWidget(doc: PDFDocument, page: PDFPage, widget: PDFDict, field?: PDFDict) {
  const flags = widget.lookup(N('F'));
  if (flags instanceof PDFNumber && flags.asNumber() & (HIDDEN | NO_VIEW)) return;
  const stream = appearanceOf(widget, field);
  if (!stream) return;
  const r = nums(widget.lookup(N('Rect')));
  const box = transformedBox(stream);
  if (r.length !== 4 || r.some((x) => !Number.isFinite(x)) || !box) return;
  const [x0, x1] = [Math.min(r[0], r[2]), Math.max(r[0], r[2])];
  const [y0, y1] = [Math.min(r[1], r[3]), Math.max(r[1], r[3])];
  const [bx0, by0, bx1, by1] = box;
  if (!(bx1 > bx0 && by1 > by0 && x1 > x0 && y1 > y0)) return;
  // An appearance is a form XObject, even where its writer left out /Type and /Subtype:
  // without /Subtype /Form, readers refuse to draw it on the page.
  if (!stream.dict.has(N('Type'))) stream.dict.set(N('Type'), N('XObject'));
  if (!stream.dict.has(N('Subtype'))) stream.dict.set(N('Subtype'), N('Form'));
  const ref = doc.context.getObjectRef(stream) ?? doc.context.register(stream);
  const name = page.node.newXObject('FlatWidget', ref);
  const a = (x1 - x0) / (bx1 - bx0);
  const d = (y1 - y0) / (by1 - by0);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(a, 0, 0, d, x0 - a * bx0, y0 - d * by0), drawObject(name), popGraphicsState());
}

/**
 * Paints every field's current appearances into the pages and removes the form's fields and
 * widgets. Appearances are used as they are: update the ones that need it first.
 */
export function flattenForm(doc: PDFDocument): void {
  const form = doc.getForm();
  const pages = doc.getPages();
  const pageOfAnnot = new Map<PDFRef, PDFPage>();
  for (const page of pages) {
    for (const ref of page.node.Annots()?.asArray() ?? []) if (ref instanceof PDFRef) pageOfAnnot.set(ref, page);
  }
  const pageOf = (widget: PDFDict) => {
    const ref = doc.context.getObjectRef(widget);
    const p = widget.get(N('P'));
    return (ref && pageOfAnnot.get(ref)) ?? pages.find((pg) => pg.ref === p);
  };
  for (const field of form.getFields()) {
    for (const widget of field.acroField.getWidgets()) {
      const page = pageOf(widget.dict);
      try {
        if (page) paintWidget(doc, page, widget.dict, field.acroField.dict);
      } catch (e) {
        console.warn(`Could not flatten a widget of ${field.getName()}`, e);
      }
    }
    try {
      form.removeField(field);
    } catch (e) {
      console.warn(`Could not remove the field ${field.getName()}`, e);
    }
  }
  // Widgets the form does not list (no entry in /Fields): painted and removed as well.
  for (const page of pages) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const dict = annots.lookup(i);
      if (!(dict instanceof PDFDict) || dict.lookup(N('Subtype')) !== N('Widget')) continue;
      try {
        paintWidget(doc, page, dict);
      } catch (e) {
        console.warn('Could not flatten a widget', e);
      }
      annots.remove(i);
    }
  }
}
