/**
 * Flattening a form: every field is painted into its page as a reader shows it, then removed.
 *
 * pdf-lib's own form.flatten() is not used: it painted hidden fields too, ignored the
 * appearance's /Matrix (a field Acrobat turned with its page landed beside its box), and a
 * widget whose appearance it could not find lost its value without a word.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState, type PDFDocument, type PDFPage } from '@cantoo/pdf-lib';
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
  // An appearance is a form XObject, even where its writer left out /Subtype.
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
