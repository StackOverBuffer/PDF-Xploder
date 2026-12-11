/**
 * Placeholders for others to fill (Comment › Fill & Sign › Placeholder, as in PDF-XChange):
 * "Sign here", initials, date and name boxes, so whoever receives the file knows where to
 * fill in. Each one is a real form field, so Acrobat and other readers offer it too: a
 * signature field for "Sign here" (clicking it signs there), text fields for initials and
 * name, and a date field (AFDate format) for the date. While a placeholder is empty, its
 * appearance shows what goes in it ("Name", "Date"…) on a tinted box.
 * Loaded on demand.
 */
import { PDFArray, PDFHexString, PDFName, PDFNumber, PDFString, PDFTextField, PDFWidgetAnnotation, StandardFonts, TextAlignment, rgb, type PDFDocument, type PDFField, type PDFFont } from '@cantoo/pdf-lib';
import { saveForm, setDateFormat } from './forms';
import { loadForEdit } from './pageTree';
import type { Rect } from './types';

export type PlaceholderKind = 'signature' | 'initials' | 'date' | 'name';

export const PLACEHOLDER_KINDS: PlaceholderKind[] = ['signature', 'initials', 'date', 'name'];

/** What each placeholder says while it is empty (English: translation keys). */
export const PLACEHOLDER_LABEL: Record<PlaceholderKind, string> = { signature: 'Sign here', initials: 'Initials', date: 'Date', name: 'Name' };

/** Field names (kept English: they are what form data is exported under). */
const NAME_PREFIX: Record<PlaceholderKind, string> = { signature: 'Signature', initials: 'Initials', date: 'Date', name: 'Name' };

/** Size of a placeholder placed with a click, in points: [width, height] as seen upright. */
export const PLACEHOLDER_SIZE: Record<PlaceholderKind, [number, number]> = { signature: [180, 40], initials: [60, 26], date: [110, 22], name: [180, 22] };

/** Marks a field as a placeholder (its kind), so it gets its label back when resized. */
const MARK = PDFName.of('PXPlaceholder');

const BG = [1, 0.96, 0.8];
const BORDER = [0.85, 0.6, 0.1];
const INK = [0.45, 0.33, 0.05];

export interface PlaceholderOptions {
  /** The label in the interface language ("Sign here", "Datum"…); also the field's tooltip. */
  label: string;
  /** The date field's format, such as dd.mm.yyyy. */
  dateFormat: string;
}

/** A free field name like "Initials2". */
export function placeholderName(existing: string[], kind: PlaceholderKind): string {
  const prefix = NAME_PREFIX[kind];
  let n = 1;
  while (existing.includes(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** Add a placeholder at `rect` (user space) on page `page`; returns the document and the field's name. */
export async function addPlaceholder(bytes: Uint8Array, kind: PlaceholderKind, page: number, rect: Rect, o: PlaceholderOptions): Promise<{ bytes: Uint8Array; name: string }> {
  const doc = await loadForEdit(bytes);
  const form = doc.getForm();
  const name = placeholderName(form.getFields().map((f) => f.getName()), kind);
  const pg = doc.getPage(page);
  const rot = ((pg.getRotation().angle % 360) + 360) % 360;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const r = { x: rect.x, y: rect.y, w: Math.max(8, rect.w), h: Math.max(8, rect.h) };
  const label = o.label.trim() || PLACEHOLDER_LABEL[kind];

  if (kind === 'signature') {
    const ctx = doc.context;
    const widget = ctx.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFHexString.fromText(name),
      TU: PDFHexString.fromText(label),
      Rect: [r.x, r.y, r.x + r.w, r.y + r.h],
      F: 4,
      P: pg.ref,
      MK: { BG, BC: BORDER, R: rot },
      BS: { W: 1, S: 'S' },
    });
    widget.set(MARK, PDFName.of(kind));
    const ref = ctx.register(widget);
    pg.node.addAnnot(ref);
    const fields = form.acroForm.dict.lookup(PDFName.of('Fields'));
    if (fields instanceof PDFArray) fields.push(ref);
    else form.acroForm.dict.set(PDFName.of('Fields'), ctx.obj([ref]));
    // Readers treat the document as one with signature fields.
    if (!form.acroForm.dict.has(PDFName.of('SigFlags'))) form.acroForm.dict.set(PDFName.of('SigFlags'), PDFNumber.of(1));
    drawLabel(doc, PDFWidgetAnnotation.fromDict(widget), kind, label, font, rot);
    return { bytes: await saveForm(doc), name };
  }

  const f = form.createTextField(name);
  f.addToPage(pg, { x: r.x, y: r.y, width: r.w, height: r.h, font, borderWidth: 1, backgroundColor: rgb(BG[0], BG[1], BG[2]), borderColor: rgb(BORDER[0], BORDER[1], BORDER[2]) });
  f.acroField.dict.set(PDFName.of('TU'), PDFHexString.fromText(label));
  f.acroField.dict.set(MARK, PDFName.of(kind));
  f.enableRequired();
  f.setFontSize(kind === 'initials' ? 12 : 10);
  if (kind === 'initials') f.setAlignment(TextAlignment.Center);
  if (kind === 'date') setDateFormat(f, o.dateFormat);
  for (const w of f.acroField.getWidgets()) {
    // pdf-lib grows the box by half the border; place it exactly where it was drawn, upright on the page.
    w.setRectangle({ x: r.x, y: r.y, width: r.w, height: r.h });
    w.getOrCreateAppearanceCharacteristics().setRotation(rot);
    drawLabel(doc, w, kind, label, font, rot);
  }
  form.markFieldAsClean(f.ref);
  return { bytes: await saveForm(doc), name };
}

/**
 * The empty placeholder's look: the tinted box, its border and the label in it (for
 * "Sign here" also a line to sign on, with a pointer). Drawn upright on the page:
 * rotated with the page (/MK /R) through the form's matrix.
 */
function drawLabel(doc: PDFDocument, w: PDFWidgetAnnotation, kind: PlaceholderKind, label: string, font: PDFFont, rot: number) {
  const rect = w.getRectangle();
  const turned = rot % 180 !== 0;
  const vw = turned ? rect.height : rect.width;
  const vh = turned ? rect.width : rect.height;
  const n = (x: number) => +x.toFixed(2);
  const col = (c: number[]) => c.join(' ');
  let ops = `q ${col(BG)} rg 0 0 ${n(vw)} ${n(vh)} re f Q\n`;
  ops += `q ${col(BORDER)} RG 1 w 0.5 0.5 ${n(vw - 1)} ${n(vh - 1)} re S Q\n`;
  let text: PDFHexString | null = null;
  try {
    text = font.encodeText(label);
  } catch {
    // A character Helvetica cannot write: leave the box without a label (the tooltip still says it).
  }
  if (kind === 'signature') {
    const size = n(Math.max(5, Math.min(11, vh * 0.3)));
    const line = n(Math.max(2, vh * 0.25));
    const pad = n(Math.min(8, vw * 0.05));
    const tri = size * 0.7;
    ops += `q ${col(BORDER)} RG 0.75 w ${pad} ${line} m ${n(vw - pad)} ${line} l S Q\n`;
    const base = line + 3;
    ops += `q ${col(BORDER)} rg ${pad} ${n(base)} m ${pad} ${n(base + tri)} l ${n(pad + tri * 0.8)} ${n(base + tri / 2)} l f Q\n`;
    if (text) ops += `q 0 0 ${n(vw)} ${n(vh)} re W n BT ${col(INK)} rg /Helv ${size} Tf ${n(pad + tri * 0.8 + 4)} ${n(base)} Td ${text.toString()} Tj ET Q\n`;
  } else if (text) {
    const size = n(Math.max(4, Math.min(10, vh * 0.5)));
    const width = font.widthOfTextAtSize(label, size);
    const x = kind === 'initials' ? Math.max(2, (vw - width) / 2) : 3;
    const y = (vh - size * 0.7) / 2;
    ops += `q 0 0 ${n(vw)} ${n(vh)} re W n BT ${col(INK)} rg /Helv ${size} Tf ${n(x)} ${n(y)} Td ${text.toString()} Tj ET Q\n`;
  }
  const rad = (rot * Math.PI) / 180;
  const [c, s] = [Math.round(Math.cos(rad)), Math.round(Math.sin(rad))];
  const ap = doc.context.register(
    doc.context.stream(ops, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, n(vw), n(vh)], Matrix: [c, s, -s, c, 0, 0], Resources: { Font: { Helv: font.ref } } }),
  );
  w.dict.set(PDFName.of('AP'), doc.context.obj({ N: ap }));
}

/** The placeholder kind a field was made as, if it is one. */
export function placeholderKindOf(f: PDFField): PlaceholderKind | null {
  const v = f.acroField.dict.get(MARK);
  const k = v instanceof PDFName ? v.decodeText() : '';
  return (PLACEHOLDER_KINDS as string[]).includes(k) ? (k as PlaceholderKind) : null;
}

/**
 * After a placeholder was moved or resized: draw its empty look again at the new size
 * (a filled-in or signed one keeps the appearance its value gave it).
 */
export async function redrawPlaceholder(doc: PDFDocument, f: PDFField): Promise<boolean> {
  const kind = placeholderKindOf(f);
  if (!kind) return false;
  if (f instanceof PDFTextField ? f.getText() : f.acroField.dict.has(PDFName.of('V'))) return false;
  const tu = f.acroField.dict.lookup(PDFName.of('TU'));
  const label = tu instanceof PDFHexString || tu instanceof PDFString ? tu.decodeText() : PLACEHOLDER_LABEL[kind];
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const w of f.acroField.getWidgets()) {
    const mk = w.getAppearanceCharacteristics();
    drawLabel(doc, w, kind, label, font, mk?.getRotation() ?? 0);
  }
  doc.getForm().markFieldAsClean(f.ref);
  return true;
}
