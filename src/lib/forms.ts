/**
 * Form fields: reading their properties, and designing forms (create, delete,
 * move and resize fields; change flags such as read-only, required and locked).
 */
import {
  PDFArray,
  PDFButton,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFField,
  PDFFont,
  PDFHexString,
  PDFName,
  PDFOptionList,
  PDFRadioGroup,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  PDFTextField,
  PDFWidgetAnnotation,
  StandardFonts,
  decodePDFRawStream,
  rgb,
} from '@cantoo/pdf-lib';
import { dateFormatOfScript, formatDate, formatScript, keystrokeScript, parseDate } from './formDates';
import type { Rect } from './types';
import { dropXfa, saveDoc } from './pdfSave';
import { loadForEdit } from './pageTree';

// Annotation flags (ISO 32000-1, table 165).
const F_HIDDEN = 1 << 1;
const F_PRINT = 1 << 2;
const F_NOVIEW = 1 << 5;
const F_READONLY = 1 << 6;
const F_LOCKED = 1 << 7;
const F_LOCKED_CONTENTS = 1 << 9;
/** Marks a placeholder for others to fill (see placeholders.ts). */
const PLACEHOLDER = PDFName.of('PXPlaceholder');

export type Visibility = 'visible' | 'hidden' | 'noPrint' | 'printOnly';
export type Alignment = 'left' | 'center' | 'right';
export type FieldKind = 'text' | 'checkbox' | 'radio' | 'dropdown' | 'list' | 'image' | 'signature' | 'button' | 'other';

/**
 * The order Tab moves through a page's fields (the page's /Tabs): by rows, by columns, by
 * the document structure, or as listed (the order of the page's annotations, set by hand).
 */
export type TabMode = 'row' | 'column' | 'structure' | 'manual';

export interface WidgetInfo {
  page: number;
  rect: Rect;
  /** The widget's object number as pdf.js names annotations ("12R"). */
  id: string;
  /** Its position in the page's annotation list (the manual tab order). */
  order: number;
  /** The tab order of its page. */
  tabs: TabMode;
}

/** Properties shared by all fields, plus the kind-specific ones where they apply. */
export interface FieldProps {
  tooltip: string;
  readOnly: boolean;
  required: boolean;
  noExport: boolean;
  /** The field's widgets may not be moved, resized or deleted (annotation flag Locked). */
  locked: boolean;
  /** The field's value may not be changed (annotation flag LockedContents). */
  lockedContents: boolean;
  visibility: Visibility;
  // text fields
  multiline?: boolean;
  password?: boolean;
  comb?: boolean;
  scroll?: boolean;
  spellcheck?: boolean;
  maxLength?: number;
  alignment?: Alignment;
  /** 0 = auto. */
  fontSize?: number;
  // choice fields
  options?: string[];
  editable?: boolean;
  sort?: boolean;
  multiselect?: boolean;
  /** Date fields (text fields with an AFDate format): the format, such as "dd.mm.yyyy". */
  dateFormat?: string;
}

interface Base {
  name: string;
  /** Read-only for filling: the read-only flag or locked contents. */
  readOnly: boolean;
  props: FieldProps;
  widgets: WidgetInfo[];
  /** A placeholder for others to fill (Fill & Sign › Placeholder): what goes in it, shown while empty. */
  hint?: string;
}

export type FieldInfo = Base &
  (
    | { kind: 'text'; value: string; multiline: boolean }
    | { kind: 'checkbox'; value: boolean }
    | { kind: 'radio' | 'dropdown'; value: string; options: string[] }
    | { kind: 'list'; value: string[]; options: string[] }
    | { kind: 'image'; hasImage: boolean }
    | { kind: 'signature'; signed: boolean }
    | { kind: 'button' | 'other' }
  );

export type FieldValue = string | boolean | string[];

export type FieldPatch = Partial<FieldProps> & { name?: string };

/** Each kind of field's name in the app: English labels (translation keys). */
export const KIND_LABEL: Record<FieldKind, string> = {
  text: 'Text field', checkbox: 'Check box', radio: 'Radio buttons', dropdown: 'Dropdown', list: 'List box', image: 'Image field',
  signature: 'Signature field', button: 'Button', other: 'Field',
};

/** A field's kind in words (translation key): date fields are text fields with a date format. */
export function kindLabel(f: FieldInfo): string {
  return f.kind === 'text' && f.props.dateFormat ? 'Date field' : KIND_LABEL[f.kind];
}

/** A field's value as shown: the unsaved edit if there is one, otherwise the value in the file. */
export function fieldValue(f: FieldInfo, edits: Record<string, FieldValue>): FieldValue | undefined {
  if (f.name in edits) return edits[f.name];
  return 'value' in f ? f.value : undefined;
}

// ---------------------------------------------------------------- helpers

/** Widget annotations of a field with their indirect references. */
function widgetsOf(field: PDFField): { widget: PDFWidgetAnnotation; ref: PDFRef }[] {
  const widgets = field.acroField.getWidgets();
  const kids = field.acroField.dict.lookup(PDFName.of('Kids'));
  const refs: PDFRef[] = kids instanceof PDFArray ? kids.asArray().filter((r): r is PDFRef => r instanceof PDFRef) : [field.ref];
  return widgets.map((widget, i) => {
    const ref = refs.find((r) => field.doc.context.lookup(r) === widget.dict) ?? refs[i] ?? field.ref;
    return { widget, ref };
  });
}

/** Page lookups for widgets (built once when listing all fields: forms can have thousands of widgets). */
type PageMaps = { byPage: Map<string, number>; byAnnot: Map<string, number>; annotIndex: Map<string, number>; tabs: TabMode[] };
function pageMapsOf(doc: PDFDocument): PageMaps {
  const byPage = new Map<string, number>();
  const byAnnot = new Map<string, number>();
  const annotIndex = new Map<string, number>();
  const tabs: TabMode[] = [];
  doc.getPages().forEach((pg, i) => {
    byPage.set(pg.ref.toString(), i);
    tabs.push(tabModeOf(pg.node.get(PDFName.of('Tabs'))));
    const annots = pg.node.Annots();
    if (annots) annots.asArray().forEach((a, k) => {
      if (a instanceof PDFRef && !byAnnot.has(a.toString())) {
        byAnnot.set(a.toString(), i);
        annotIndex.set(a.toString(), k);
      }
    });
  });
  return { byPage, byAnnot, annotIndex, tabs };
}

const TABS: Record<string, TabMode> = { '/R': 'row', '/C': 'column', '/S': 'structure' };
function tabModeOf(v: unknown): TabMode {
  return (v instanceof PDFName && TABS[v.toString()]) || 'manual';
}

/** A reference as pdf.js names annotations: "12R", or "12R3" for generation 3. */
const pdfjsId = (r: PDFRef) => `${r.objectNumber}R${r.generationNumber ? r.generationNumber : ''}`;

/** The text of a JavaScript action (a string or a stream). */
function scriptOf(action: unknown): string {
  if (!(action instanceof PDFDict)) return '';
  const js = action.lookup(PDFName.of('JS'));
  if (js instanceof PDFString || js instanceof PDFHexString) return js.decodeText();
  if (js instanceof PDFRawStream) {
    try {
      return new TextDecoder('latin1').decode(decodePDFRawStream(js).decode());
    } catch {
      return '';
    }
  }
  return '';
}

/** Additional actions (/AA) of the field and its widgets: Format, Keystroke… */
function additionalAction(f: PDFField, key: string): string {
  const dicts = [f.acroField.dict, ...f.acroField.getWidgets().map((w) => w.dict)];
  for (const d of dicts) {
    const aa = d.lookup(PDFName.of('AA'));
    const js = aa instanceof PDFDict ? scriptOf(aa.lookup(PDFName.of(key))) : '';
    if (js) return js;
  }
  return '';
}

function dateFormatOf(f: PDFField): string {
  return dateFormatOfScript(additionalAction(f, 'F')) || dateFormatOfScript(additionalAction(f, 'K'));
}

/** Image fields are push buttons that import an image as their icon when clicked (as Acrobat makes them). */
function isImageField(f: PDFField): boolean {
  if (!(f instanceof PDFButton)) return false;
  const dicts = [f.acroField.dict, ...f.acroField.getWidgets().map((w) => w.dict)];
  return dicts.some((d) => {
    if (/buttonImportIcon/.test(scriptOf(d.lookup(PDFName.of('A'))))) return true;
    const aa = d.lookup(PDFName.of('AA'));
    return aa instanceof PDFDict && ['U', 'D'].some((k) => /buttonImportIcon/.test(scriptOf(aa.lookup(PDFName.of(k)))));
  });
}

function iconOf(w: PDFWidgetAnnotation): PDFRef | undefined {
  const mk = w.dict.lookup(PDFName.of('MK'));
  const i = mk instanceof PDFDict ? mk.get(PDFName.of('I')) : undefined;
  return i instanceof PDFRef ? i : undefined;
}

function pageIndexOf(maps: PageMaps, ref: PDFRef, widget: PDFWidgetAnnotation): number {
  const { byPage, byAnnot } = maps;
  const p = widget.P();
  const i = p ? byPage.get(p.toString()) : undefined;
  return i ?? byAnnot.get(ref.toString()) ?? -1;
}

function kindOf(f: PDFField): FieldKind {
  if (isImageField(f)) return 'image';
  if (f instanceof PDFTextField) return 'text';
  if (f instanceof PDFCheckBox) return 'checkbox';
  if (f instanceof PDFRadioGroup) return 'radio';
  if (f instanceof PDFDropdown) return 'dropdown';
  if (f instanceof PDFOptionList) return 'list';
  const ft = f.acroField.dict.lookup(PDFName.of('FT'))?.toString();
  if (ft === '/Sig') return 'signature';
  if (ft === '/Btn') return 'button';
  return 'other';
}

function visibilityOf(flags: number): Visibility {
  if (flags & F_HIDDEN) return 'hidden';
  if (flags & F_NOVIEW) return flags & F_PRINT ? 'printOnly' : 'hidden';
  return flags & F_PRINT ? 'visible' : 'noPrint';
}

function applyVisibility(w: PDFWidgetAnnotation, v: Visibility) {
  let f = w.getFlags() & ~(F_HIDDEN | F_PRINT | F_NOVIEW);
  if (v === 'visible') f |= F_PRINT;
  if (v === 'hidden') f |= F_HIDDEN;
  if (v === 'printOnly') f |= F_NOVIEW | F_PRINT;
  w.setFlags(f);
}

const ALIGN: Alignment[] = ['left', 'center', 'right'];

function fontSizeOf(f: PDFField): number {
  const da = f.acroField.getDefaultAppearance() ?? '';
  const m = da.match(/([\d.]+)\s+Tf/);
  return m ? Number(m[1]) : 0;
}

function tooltipOf(f: PDFField): string {
  const t = f.acroField.dict.lookup(PDFName.of('TU'));
  return t instanceof PDFString || t instanceof PDFHexString ? t.decodeText() : '';
}

export function describeField(doc: PDFDocument, f: PDFField, maps: PageMaps = pageMapsOf(doc)): FieldInfo {
  const ws = widgetsOf(f);
  const flags = ws.reduce((acc, { widget }) => acc | widget.getFlags(), 0);
  const kind = kindOf(f);
  const props: FieldProps = {
    tooltip: tooltipOf(f),
    // Read-only can be set on the field (Ff bit 1) or, by some producers, on its widgets (F bit 7).
    readOnly: f.isReadOnly() || ws.some(({ widget }) => widget.hasFlag(F_READONLY)),
    required: f.isRequired(),
    noExport: !f.isExported(),
    locked: ws.some(({ widget }) => widget.hasFlag(F_LOCKED)),
    lockedContents: ws.some(({ widget }) => widget.hasFlag(F_LOCKED_CONTENTS)),
    visibility: visibilityOf(ws[0]?.widget.getFlags() ?? flags),
  };
  if (f instanceof PDFTextField) {
    Object.assign(props, {
      multiline: f.isMultiline(), password: f.isPassword(), comb: f.isCombed(), scroll: f.isScrollable(),
      spellcheck: f.isSpellChecked(), maxLength: f.getMaxLength(), alignment: ALIGN[f.getAlignment() as number] ?? 'left',
      fontSize: fontSizeOf(f),
    });
    const fmt = dateFormatOf(f);
    if (fmt) props.dateFormat = fmt;
  } else if (f instanceof PDFDropdown) {
    Object.assign(props, { options: f.getOptions(), editable: f.isEditable(), sort: f.isSorted(), multiselect: f.isMultiselect(), fontSize: fontSizeOf(f) });
  } else if (f instanceof PDFOptionList) {
    Object.assign(props, { options: f.getOptions(), sort: f.isSorted(), multiselect: f.isMultiselect(), fontSize: fontSizeOf(f) });
  } else if (f instanceof PDFRadioGroup) {
    Object.assign(props, { options: f.getOptions() });
  }
  const widgets = ws
    .map(({ widget, ref }) => {
      const r = widget.getRectangle();
      const page = pageIndexOf(maps, ref, widget);
      return { page, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, id: pdfjsId(ref), order: maps.annotIndex.get(ref.toString()) ?? -1, tabs: maps.tabs[page] ?? 'manual' };
    })
    .filter((w) => w.page >= 0);
  const base = { name: f.getName(), readOnly: props.readOnly || props.lockedContents, props, widgets, ...(f.acroField.dict.has(PLACEHOLDER) && { hint: props.tooltip }) };
  if (f instanceof PDFTextField) return { ...base, kind: 'text', value: f.getText() ?? '', multiline: f.isMultiline() };
  if (f instanceof PDFCheckBox) return { ...base, kind: 'checkbox', value: f.isChecked() };
  if (f instanceof PDFRadioGroup) return { ...base, kind: 'radio', value: f.getSelected() ?? '', options: f.getOptions() };
  if (f instanceof PDFDropdown) return { ...base, kind: 'dropdown', value: f.getSelected()[0] ?? '', options: f.getOptions() };
  if (f instanceof PDFOptionList) return { ...base, kind: 'list', value: f.getSelected(), options: f.getOptions() };
  if (kind === 'image') return { ...base, kind, hasImage: ws.some(({ widget }) => !!iconOf(widget)) };
  if (kind === 'signature') return { ...base, kind, signed: f.acroField.dict.has(PDFName.of('V')) };
  return { ...base, kind: kind as 'button' | 'other' };
}

async function load(bytes: Uint8Array) {
  return loadForEdit(bytes);
}

export async function getFormFields(bytes: Uint8Array): Promise<FieldInfo[]> {
  const doc = await load(bytes);
  const maps = pageMapsOf(doc);
  return doc.getForm().getFields().map((f) => describeField(doc, f, maps));
}

/** Save after form changes, regenerating field appearances where pdf-lib needs to. */
export async function saveForm(doc: PDFDocument, unicodeFont?: () => Promise<Uint8Array | null>): Promise<Uint8Array> {
  // saveForm runs after the form changed (values, design, locks): the XFA data would
  // disagree with the standard fields, so it goes.
  dropXfa(doc);
  try {
    return await saveDoc(doc);
  } catch (e) {
    // Values Helvetica cannot encode: regenerate appearances with a Unicode font.
    if (!unicodeFont || !/encode|WinAnsi/i.test(String((e as Error).message))) throw e;
    const bytes = await unicodeFont();
    if (!bytes) throw e;
    const { loadFontkit } = await import('./fonts');
    doc.registerFontkit(await loadFontkit());
    doc.getForm().updateFieldAppearances(await doc.embedFont(bytes, { subset: false }));
    return saveDoc(doc);
  }
}

function fieldNamed(doc: PDFDocument, name: string): PDFField {
  const f = doc.getForm().getFieldMaybe(name);
  if (!f) throw new Error(`No form field named “${name}”.`);
  return f;
}

// ---------------------------------------------------------------- design

/** Change field properties. Locked fields only accept changes to the lock itself. */
export async function updateField(bytes: Uint8Array, name: string, patch: FieldPatch): Promise<Uint8Array> {
  const doc = await load(bytes);
  const f = fieldNamed(doc, name);
  const ws = widgetsOf(f).map((w) => w.widget);
  const current = describeField(doc, f).props;
  const onlyLock = Object.keys(patch).every((k) => k === 'locked');
  if (current.locked && patch.locked !== false && !onlyLock) throw new Error(`“${name}” is locked. Unlock it first.`);

  if (patch.name !== undefined && patch.name !== name) {
    const trimmed = patch.name.trim();
    if (!trimmed || /\./.test(trimmed)) throw new Error('Field names must be non-empty and contain no dots.');
    const parent = name.includes('.') ? name.slice(0, name.lastIndexOf('.') + 1) : '';
    if (doc.getForm().getFieldMaybe(parent + trimmed)) throw new Error(`A field named “${parent + trimmed}” already exists.`);
    f.acroField.setPartialName(trimmed);
  }
  if (patch.tooltip !== undefined) {
    if (patch.tooltip) f.acroField.dict.set(PDFName.of('TU'), PDFHexString.fromText(patch.tooltip));
    else f.acroField.dict.delete(PDFName.of('TU'));
  }
  if (patch.readOnly !== undefined) {
    if (patch.readOnly) f.enableReadOnly();
    else {
      f.disableReadOnly();
      ws.forEach((w) => w.setFlagTo(F_READONLY, false));
    }
  }
  if (patch.required !== undefined) (patch.required ? f.enableRequired() : f.disableRequired());
  if (patch.noExport !== undefined) (patch.noExport ? f.disableExporting() : f.enableExporting());
  if (patch.locked !== undefined) ws.forEach((w) => w.setFlagTo(F_LOCKED, patch.locked!));
  if (patch.lockedContents !== undefined) ws.forEach((w) => w.setFlagTo(F_LOCKED_CONTENTS, patch.lockedContents!));
  if (patch.visibility) ws.forEach((w) => applyVisibility(w, patch.visibility!));

  if (f instanceof PDFTextField) {
    if (patch.multiline !== undefined) (patch.multiline ? f.enableMultiline() : f.disableMultiline());
    if (patch.password !== undefined) (patch.password ? f.enablePassword() : f.disablePassword());
    if (patch.scroll !== undefined) (patch.scroll ? f.enableScrolling() : f.disableScrolling());
    if (patch.spellcheck !== undefined) (patch.spellcheck ? f.enableSpellChecking() : f.disableSpellChecking());
    if ('maxLength' in patch) {
      const max = patch.maxLength && patch.maxLength > 0 ? Math.floor(patch.maxLength) : undefined;
      if (max !== undefined && (f.getText() ?? '').length > max) f.setText((f.getText() ?? '').slice(0, max));
      if (!max && (patch.comb ?? f.isCombed())) f.disableCombing();
      f.setMaxLength(max);
    }
    if (patch.comb !== undefined) {
      if (patch.comb && !f.getMaxLength()) throw new Error('Comb fields need a maximum length.');
      if (patch.comb) f.enableCombing();
      else f.disableCombing();
    }
    if (patch.dateFormat !== undefined) setDateFormat(f, patch.dateFormat);
    if (patch.alignment) f.setAlignment(ALIGN.indexOf(patch.alignment) as never);
    if (patch.fontSize !== undefined) f.setFontSize(Math.max(0, patch.fontSize));
  }
  if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
    if (patch.options) {
      const options = patch.options.map((o) => o.trim()).filter(Boolean);
      const selected = f.getSelected().filter((s) => options.includes(s));
      f.setOptions(options);
      if (selected.length) f.select(f instanceof PDFDropdown ? selected[0] : selected);
    }
    if (patch.sort !== undefined) (patch.sort ? f.enableSorting() : f.disableSorting());
    if (patch.multiselect !== undefined) (patch.multiselect ? f.enableMultiselect() : f.disableMultiselect());
    if (patch.fontSize !== undefined) f.setFontSize(Math.max(0, patch.fontSize));
  }
  if (f instanceof PDFDropdown && patch.editable !== undefined) (patch.editable ? f.enableEditing() : f.disableEditing());
  return saveForm(doc);
}

export type NewFieldKind = 'text' | 'checkbox' | 'dropdown' | 'list' | 'radio' | 'date' | 'image';

/** Pick a free field name like "Text3". */
export function uniqueFieldName(existing: string[], kind: NewFieldKind): string {
  const prefix = { text: 'Text', checkbox: 'Check', dropdown: 'Dropdown', list: 'List', radio: 'Radio', date: 'Date', image: 'Image' }[kind];
  let n = 1;
  while (existing.includes(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** `dateFormat`: the format of a new date field (dd.mm.yyyy when not given). */
export async function createField(bytes: Uint8Array, kind: NewFieldKind, page: number, rect: Rect, name?: string, opts: { dateFormat?: string } = {}): Promise<{ bytes: Uint8Array; name: string }> {
  const doc = await load(bytes);
  const form = doc.getForm();
  const fieldName = name ?? uniqueFieldName(form.getFields().map((f) => f.getName()), kind);
  if (form.getFieldMaybe(fieldName)) throw new Error(`A field named “${fieldName}” already exists.`);
  const f = placeField(doc, kind, page, rect, fieldName, await doc.embedFont(StandardFonts.Helvetica));
  if (kind === 'date' && f instanceof PDFTextField) setDateFormat(f, opts.dateFormat || 'dd.mm.yyyy');
  return { bytes: await saveForm(doc), name: fieldName };
}

/** Add a new field with one widget at `rect` (user space) to a loaded document. */
export function placeField(doc: PDFDocument, kind: NewFieldKind, page: number, rect: Rect, fieldName: string, font: PDFFont): PDFField {
  const form = doc.getForm();
  const pg = doc.getPage(page);
  // pdf-lib grows the widget by half its border width on each side; compensate.
  const b = 0.5;
  const at = { x: rect.x + b, y: rect.y + b, width: Math.max(4, rect.w - 2 * b), height: Math.max(4, rect.h - 2 * b), font };
  switch (kind) {
    case 'text':
    case 'date': {
      const f = form.createTextField(fieldName);
      f.addToPage(pg, at);
      return f;
    }
    case 'checkbox': {
      const f = form.createCheckBox(fieldName);
      f.addToPage(pg, at);
      return f;
    }
    case 'dropdown': {
      const d = form.createDropdown(fieldName);
      d.addOptions(['Option 1', 'Option 2', 'Option 3']);
      d.addToPage(pg, at);
      return d;
    }
    case 'list': {
      const l = form.createOptionList(fieldName);
      l.addOptions(['Option 1', 'Option 2', 'Option 3']);
      l.addToPage(pg, at);
      return l;
    }
    case 'radio': {
      const r = form.createRadioGroup(fieldName);
      r.addOptionToPage('Choice1', pg, at);
      return r;
    }
    case 'image': {
      const btn = form.createButton(fieldName);
      btn.addToPage('', pg, { ...at, borderWidth: 1, borderColor: rgb(0.6, 0.6, 0.6) });
      // As Acrobat makes image fields: clicking imports an image as the button's icon, shown alone.
      btn.acroField.dict.set(PDFName.of('A'), doc.context.obj({ S: 'JavaScript', JS: scriptString('event.target.buttonImportIcon();') }));
      for (const { widget } of widgetsOf(btn)) {
        const mk = widget.getOrCreateAppearanceCharacteristics();
        mk.dict.delete(PDFName.of('BG'));
        mk.dict.delete(PDFName.of('CA'));
        mk.dict.set(PDFName.of('TP'), PDFNumber.of(1));
        mk.dict.set(PDFName.of('IF'), doc.context.obj({ SW: 'A', S: 'P', A: [0.5, 0.5], FB: true }));
        drawImageAppearance(doc, widget);
      }
      return btn;
    }
  }
}

// ---------------------------------------------------------------- date fields

/** A script as a PDF string (hex: no escaping to get wrong). */
function scriptString(js: string): PDFHexString {
  return /^[\x20-\x7e]*$/.test(js) ? PDFHexString.of([...js].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')) : PDFHexString.fromText(js);
}

/**
 * Make a text field a date field in `fmt` (Format and Keystroke actions calling AFDate, as
 * Acrobat writes them), or a plain text field again (empty `fmt`). Other actions stay.
 */
export function setDateFormat(f: PDFTextField, fmt: string) {
  const doc = f.doc;
  const old = dateFormatOf(f);
  for (const d of [f.acroField.dict, ...f.acroField.getWidgets().map((w) => w.dict)]) {
    const aa = d.lookup(PDFName.of('AA'));
    if (!(aa instanceof PDFDict)) continue;
    for (const k of ['F', 'K']) if (dateFormatOfScript(scriptOf(aa.lookup(PDFName.of(k))))) aa.delete(PDFName.of(k));
    if (!aa.keys().length) d.delete(PDFName.of('AA'));
  }
  if (!fmt) return;
  let aa = f.acroField.dict.lookup(PDFName.of('AA'));
  if (!(aa instanceof PDFDict)) {
    aa = doc.context.obj({});
    f.acroField.dict.set(PDFName.of('AA'), aa as PDFDict);
  }
  (aa as PDFDict).set(PDFName.of('F'), doc.context.obj({ S: 'JavaScript', JS: scriptString(formatScript(fmt)) }));
  (aa as PDFDict).set(PDFName.of('K'), doc.context.obj({ S: 'JavaScript', JS: scriptString(keystrokeScript(fmt)) }));
  // A date already filled in follows the new format.
  const text = f.getText() ?? '';
  const date = text ? parseDate(text, old || fmt) : null;
  if (date) f.setText(formatDate(date, fmt));
}

// ---------------------------------------------------------------- image fields

const colorOps = (c: unknown, stroke: boolean): string => {
  if (!(c instanceof PDFArray)) return '';
  const n = c.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0));
  const op = n.length === 1 ? 'g' : n.length === 3 ? 'rg' : n.length === 4 ? 'k' : '';
  return op ? `${n.join(' ')} ${stroke ? op.toUpperCase() : op}\n` : '';
};

/**
 * The look of an image field's widget: its background, its icon (/MK /I) scaled to fit
 * and centred, and its border. Written as the normal appearance, which every reader shows.
 */
function drawImageAppearance(doc: PDFDocument, w: PDFWidgetAnnotation) {
  const r = w.getRectangle();
  const mk = w.dict.lookup(PDFName.of('MK'));
  const bs = w.dict.lookup(PDFName.of('BS'));
  const bwRaw = bs instanceof PDFDict ? bs.lookup(PDFName.of('W')) : undefined;
  const bw = bwRaw instanceof PDFNumber ? bwRaw.asNumber() : 1;
  const bg = mk instanceof PDFDict ? colorOps(mk.lookup(PDFName.of('BG')), false) : '';
  const bc = mk instanceof PDFDict && bw > 0 ? colorOps(mk.lookup(PDFName.of('BC')), true) : '';
  const icon = iconOf(w);
  let ops = '';
  if (bg) ops += `q ${bg}0 0 ${r.width} ${r.height} re f Q\n`;
  const resources: { XObject?: { Icon: PDFRef } } = {};
  const iconStream = icon ? doc.context.lookup(icon) : undefined;
  if (icon && iconStream instanceof PDFStream) {
    const box = iconStream.dict.lookup(PDFName.of('BBox'));
    const [x0, y0, x1, y1] = box instanceof PDFArray ? box.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0)) : [0, 0, 1, 1];
    const iw = Math.abs(x1 - x0) || 1;
    const ih = Math.abs(y1 - y0) || 1;
    const inset = bc ? bw : 0;
    const s = Math.max(0, Math.min((r.width - 2 * inset) / iw, (r.height - 2 * inset) / ih));
    const tx = (r.width - iw * s) / 2 - Math.min(x0, x1) * s;
    const ty = (r.height - ih * s) / 2 - Math.min(y0, y1) * s;
    ops += `q ${s} 0 0 ${s} ${tx} ${ty} cm /Icon Do Q\n`;
    resources.XObject = { Icon: icon };
  }
  if (bc) ops += `q ${bc}${bw} w ${bw / 2} ${bw / 2} ${Math.max(0, r.width - bw)} ${Math.max(0, r.height - bw)} re S Q\n`;
  const ap = doc.context.register(doc.context.stream(ops, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, r.width, r.height], Resources: resources }));
  w.dict.set(PDFName.of('AP'), doc.context.obj({ N: ap }));
}

/**
 * Put an image into an image field (PNG or JPEG bytes), or take it out (null). The image
 * becomes the button's icon (/MK /I) and its appearance, as Acrobat stores it.
 */
export async function setFieldImage(bytes: Uint8Array, name: string, image: { bytes: Uint8Array; png: boolean } | null): Promise<Uint8Array> {
  const doc = await load(bytes);
  const f = fieldNamed(doc, name);
  if (!isImageField(f)) throw new Error(`“${name}” is not an image field.`);
  if (describeField(doc, f).readOnly) throw new Error(`“${name}” is read-only.`);
  let icon: PDFRef | undefined;
  if (image) {
    const img = image.png ? await doc.embedPng(image.bytes) : await doc.embedJpg(image.bytes);
    icon = doc.context.register(doc.context.stream(`q ${img.width} 0 0 ${img.height} 0 0 cm /Img Do Q`, {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, img.width, img.height], Resources: { XObject: { Img: img.ref } },
    }));
  }
  for (const { widget } of widgetsOf(f)) {
    const mk = widget.getOrCreateAppearanceCharacteristics();
    if (icon) mk.dict.set(PDFName.of('I'), icon);
    else mk.dict.delete(PDFName.of('I'));
    drawImageAppearance(doc, widget);
  }
  return saveForm(doc);
}

// ---------------------------------------------------------------- tab order

const TAB_NAMES: Record<Exclude<TabMode, 'manual'>, string> = { row: 'R', column: 'C', structure: 'S' };

/**
 * Set a page's tab order. Rows, columns and structure are the page's /Tabs entry. Manual
 * order is the order of the page's annotations with no /Tabs entry, as Acrobat writes it:
 * `order` lists widget ids (as WidgetInfo.id) in the new order; the page's other
 * annotations keep their places.
 */
export async function setTabOrder(bytes: Uint8Array, page: number, mode: TabMode, order?: string[]): Promise<Uint8Array> {
  const doc = await load(bytes);
  const pg = doc.getPage(page);
  if (mode === 'manual') {
    pg.node.delete(PDFName.of('Tabs'));
    const annots = pg.node.Annots();
    if (order && annots) {
      const items = annots.asArray();
      const rank = new Map(order.map((id, i) => [id, i]));
      const slots = items.flatMap((a, i) => (a instanceof PDFRef && rank.has(pdfjsId(a)) ? [i] : []));
      const moved = slots.map((i) => items[i] as PDFRef).sort((a, b) => rank.get(pdfjsId(a))! - rank.get(pdfjsId(b))!);
      slots.forEach((slot, k) => annots.set(slot, moved[k]));
    }
  } else {
    pg.node.set(PDFName.of('Tabs'), PDFName.of(TAB_NAMES[mode]));
  }
  return saveForm(doc);
}

export interface TabStop { name: string; widget: number; id: string }
type ViewBox = { left: number; top: number; width: number; height: number };

/**
 * The order Tab moves through the fields of a page. Rows and columns go by where the
 * widgets are as the page is shown (`toView`; unrotated page coordinates without it);
 * structure order falls back to the annotation order, as for untagged documents.
 */
export function tabSequence(fields: FieldInfo[], page: number, toView?: (r: Rect) => ViewBox): TabStop[] {
  const items = fields.flatMap((f) => f.widgets.flatMap((w, i) => (w.page === page ? [{ name: f.name, widget: i, id: w.id, w }] : [])));
  const mode = items[0]?.w.tabs ?? 'manual';
  if (mode === 'row' || mode === 'column') {
    const at = (r: Rect): ViewBox => (toView ? toView(r) : { left: r.x, top: -(r.y + r.h), width: r.w, height: r.h });
    const boxes = items.map((it) => ({ it, v: at(it.w.rect) }));
    // Across (rows) or down (columns): widgets that overlap by half their size share a line.
    const [main, cross, mainSize] = mode === 'row' ? (['top', 'left', 'height'] as const) : (['left', 'top', 'width'] as const);
    boxes.sort((a, b) => a.v[main] - b.v[main] || a.v[cross] - b.v[cross]);
    const lines: (typeof boxes)[] = [];
    for (const b of boxes) {
      const line = lines[lines.length - 1];
      if (line && b.v[main] < line[0].v[main] + Math.min(line[0].v[mainSize], b.v[mainSize]) / 2) line.push(b);
      else lines.push([b]);
    }
    return lines.flatMap((l) => l.sort((a, b) => a.v[cross] - b.v[cross])).map(({ it }) => ({ name: it.name, widget: it.widget, id: it.id }));
  }
  return items
    .map((it, k) => ({ it, k }))
    .sort((a, b) => (a.it.w.order < 0 ? 1e9 : a.it.w.order) - (b.it.w.order < 0 ? 1e9 : b.it.w.order) || a.k - b.k)
    .map(({ it }) => ({ name: it.name, widget: it.widget, id: it.id }));
}

/** Add another button to a radio group, below its last one. */
export async function addRadioOption(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const doc = await load(bytes);
  const f = fieldNamed(doc, name);
  if (!(f instanceof PDFRadioGroup)) throw new Error('Only radio groups take extra buttons.');
  const info = describeField(doc, f);
  const last = info.widgets[info.widgets.length - 1];
  if (!last) throw new Error('The radio group has no buttons on a page.');
  const options = f.getOptions();
  let n = options.length + 1;
  while (options.includes(`Choice${n}`)) n++;
  const b = 0.5; // see createField
  f.addOptionToPage(`Choice${n}`, doc.getPage(last.page), { x: last.rect.x + b, y: last.rect.y - last.rect.h * 1.6 + b, width: last.rect.w - 2 * b, height: last.rect.h - 2 * b });
  return saveForm(doc);
}

export async function deleteField(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const doc = await load(bytes);
  const f = fieldNamed(doc, name);
  if (describeField(doc, f).props.locked) throw new Error(`“${name}” is locked. Unlock it first.`);
  doc.getForm().removeField(f);
  return saveForm(doc);
}

/** Move/resize one widget of a field (user-space rectangle). */
export async function setWidgetRect(bytes: Uint8Array, name: string, index: number, rect: Rect): Promise<Uint8Array> {
  const doc = await load(bytes);
  const f = fieldNamed(doc, name);
  const ws = widgetsOf(f);
  const w = ws[index]?.widget;
  if (!w) throw new Error('No such widget.');
  if (w.hasFlag(F_LOCKED)) throw new Error(`“${name}” is locked. Unlock it first.`);
  w.setRectangle({ x: rect.x, y: rect.y, width: Math.max(4, rect.w), height: Math.max(4, rect.h) });
  // Regenerate the appearance at the new size: an image field's here (pdf-lib would
  // draw a plain button over its image), the others' on save.
  if (isImageField(f)) drawImageAppearance(doc, w);
  // An empty placeholder draws its label again at the new size.
  else if (!(f.acroField.dict.has(PLACEHOLDER) && (await (await import('./placeholders')).redrawPlaceholder(doc, f)))) doc.getForm().markFieldAsDirty(f.ref);
  return saveForm(doc);
}


/** Lock or unlock every field (or the named ones) at once. */
export async function setFieldsLocked(bytes: Uint8Array, locked: boolean, names?: string[]): Promise<{ bytes: Uint8Array; changed: number }> {
  const doc = await load(bytes);
  let changed = 0;
  for (const f of doc.getForm().getFields()) {
    if (names && !names.includes(f.getName())) continue;
    for (const { widget } of widgetsOf(f)) {
      if (widget.hasFlag(F_LOCKED) !== locked) {
        widget.setFlagTo(F_LOCKED, locked);
        changed++;
      }
    }
  }
  return { bytes: changed ? await saveForm(doc) : bytes, changed };
}

/** Why a field cannot be filled in, in words (empty when it can). */
export function fillBlockers(f: FieldInfo): string[] {
  const out: string[] = [];
  if (f.props.readOnly) out.push('it is marked read-only');
  if (f.props.lockedContents) out.push('its value is locked');
  if (f.kind === 'signature') out.push('it is a signature field (use Protect › Sign)');
  if (f.kind === 'button' || f.kind === 'other') out.push('this field type cannot be filled in here');
  return out;
}

/**
 * Make every field editable and fillable: clear read-only (field and widget
 * flags), value locks and the Locked flag.
 */
export async function makeFieldsEditable(bytes: Uint8Array): Promise<{ bytes: Uint8Array; changed: number }> {
  const doc = await load(bytes);
  let changed = 0;
  for (const f of doc.getForm().getFields()) {
    let touched = false;
    if (f.isReadOnly()) {
      f.disableReadOnly();
      touched = true;
    }
    for (const { widget } of widgetsOf(f)) {
      for (const flag of [F_READONLY, F_LOCKED, F_LOCKED_CONTENTS]) {
        if (widget.hasFlag(flag)) {
          widget.setFlagTo(flag, false);
          touched = true;
        }
      }
    }
    if (touched) changed++;
  }
  return { bytes: changed ? await saveForm(doc) : bytes, changed };
}
