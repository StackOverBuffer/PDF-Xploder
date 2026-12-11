/**
 * Reading and writing annotations as native PDF annotation dictionaries.
 *
 * Writing produces standard subtypes (Highlight, Ink, Square, FreeText, …)
 * with an appearance stream, so other viewers show them and other editors can
 * edit them. A private /AwesomePDF entry (the name is kept for files saved by earlier versions) keeps the exact model for lossless
 * round trips; standard keys still win where another editor changed them.
 */
import { UNITS, type Measure, type MeasureUnit } from './measure';
import {
  decodePDFRawStream,
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRawStream,
  PDFRef,
  PDFString,
} from '@cantoo/pdf-lib';
import { hexToRgbTuple } from './color';
import { SIGN_MARK_NAMES } from './fillSign';
import { buildAppearance, measureLabel, type AppearanceOptions, type DrawContext } from './appearance';
import { normRot, pdfToView, viewToPdf } from './geometry';
import { appearanceToPdf, fromBase64, keepsAppearance, normalAppearance, textBoxKey, toBase64 } from './foreignAppearance';
import type { Annotation, PageGeom, Pt, Rect, Reply, StatusEntry } from './types';
import { statusHistory } from './reviewStatus';
import { tagAnnotation, untagAnnotations } from './tagAnnots';
import { drawsDifferently, foreignKey, readKeys, restoreKeys } from './foreignKeys';
import { textString } from './pdfStrings';
import { calloutLine } from './callout';

const PRIVATE = PDFName.of('AwesomePDF');
const PRIVATE_SRC = PDFName.of('AwesomePDFSrc');
/** A stamp's own drawing (see StampAnnot.appearance), as a one-page PDF. */
const PRIVATE_AP = PDFName.of('AwesomePDFAppearance');
const IRT = PDFName.of('IRT');
/** The review states of StateModel 'Review' that our model knows (types.ts). */
const REVIEW_STATES: string[] = ['Accepted', 'Rejected', 'Cancelled', 'Completed', 'Reopened'];

// ---------------------------------------------------------------- helpers

const n = (o: unknown): number | undefined => (o instanceof PDFNumber ? o.asNumber() : undefined);

function numbers(o: unknown): number[] {
  return o instanceof PDFArray ? o.asArray().map((x) => n(x) ?? 0) : [];
}

function text(o: unknown): string | undefined {
  return o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : undefined;
}

/** States are names in Acrobat's files (/State /Accepted), but strings are allowed too. */
function nameOrText(o: unknown): string | undefined {
  return o instanceof PDFName ? o.decodeText() : text(o);
}

function toHex(c: number[]): string | undefined {
  let rgb: number[];
  if (c.length === 1) rgb = [c[0], c[0], c[0]];
  else if (c.length === 3) rgb = c;
  else if (c.length === 4) rgb = [0, 1, 2].map((i) => (1 - c[i]) * (1 - c[3]));
  else return undefined;
  return '#' + rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
}

/** Parse a PDF date string ("D:YYYYMMDDHHmmSSOHH'mm'"). */
export function parsePdfDate(s: string | undefined): number | undefined {
  const m = s?.match(/^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(\d{2})?'?(\d{2})?/);
  if (!m) return undefined;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', se = '00', tz, th = '00', tm = '00'] = m;
  let t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  if (tz === '+' || tz === '-') t -= (tz === '+' ? 1 : -1) * (+th * 60 + +tm) * 60_000;
  else if (!tz) t += new Date(t).getTimezoneOffset() * 60_000; // no zone: local time
  return t;
}

function rectOf(dict: PDFDict): Rect | undefined {
  const r = numbers(dict.get(PDFName.of('Rect')));
  if (r.length !== 4) return undefined;
  return { x: Math.min(r[0], r[2]), y: Math.min(r[1], r[3]), w: Math.abs(r[2] - r[0]), h: Math.abs(r[3] - r[1]) };
}

function borderWidth(dict: PDFDict, fallback = 1): number {
  const bs = dict.lookup(PDFName.of('BS'));
  if (bs instanceof PDFDict) {
    const w = n(bs.lookup(PDFName.of('W')));
    if (w !== undefined) return w;
  }
  const border = numbers(dict.lookup(PDFName.of('Border')));
  return border.length >= 3 ? border[2] : fallback;
}

function quadRects(dict: PDFDict): Rect[] {
  const q = numbers(dict.lookup(PDFName.of('QuadPoints')));
  const out: Rect[] = [];
  for (let i = 0; i + 7 < q.length; i += 8) {
    const xs = [q[i], q[i + 2], q[i + 4], q[i + 6]];
    const ys = [q[i + 1], q[i + 3], q[i + 5], q[i + 7]];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    out.push({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y });
  }
  return out;
}

function quadPoints(rects: Rect[]): number[] {
  // Upper-left, upper-right, lower-left, lower-right — the order Acrobat writes.
  return rects.flatMap((r) => [r.x, r.y + r.h, r.x + r.w, r.y + r.h, r.x, r.y, r.x + r.w, r.y]);
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(bin)}`;
}

function dataUrlToBytes(src: string): { bytes: Uint8Array; mime: string } {
  const [head, data] = src.split(',');
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, mime: head.slice(5).split(';')[0] };
}

// ---------------------------------------------------------------- writing

const SUBTYPE: Record<Annotation['type'], string> = {
  highlight: 'Highlight', underline: 'Underline', strikeout: 'StrikeOut', ink: 'Ink', rect: 'Square',
  ellipse: 'Circle', line: 'Line', arrow: 'Line', polygon: 'Polygon', polyline: 'PolyLine', cloud: 'Polygon',
  text: 'FreeText', note: 'Text', image: 'Stamp', stamp: 'Stamp', redact: 'Redact',
};

/**
 * The standard measurement entries (ISO 32000 12.9 and the PDF 1.7 dimension intents),
 * so Acrobat and PDF-XChange treat it as a measurement at the same scale.
 */
function writeMeasure(dict: PDFDict, m: Measure, pdf: PDFDocument['context']) {
  const it = m.kind === 'distance' ? 'LineDimension' : m.kind === 'perimeter' ? 'PolyLineDimension' : 'PolygonDimension';
  dict.set(PDFName.of('IT'), PDFName.of(it));
  const fmt = (unit: string, c: number) => pdf.obj({ Type: 'NumberFormat', U: textString(unit), C: c, D: 100, F: 'D' });
  const measure = pdf.obj({
    Type: 'Measure',
    Subtype: 'RL',
    R: textString(m.scale.label),
    X: [fmt(m.scale.unit, m.scale.perPoint)],
    D: [fmt(m.scale.unit, 1)],
    A: [fmt(`${m.scale.unit}²`, 1)],
  });
  dict.set(PDFName.of('Measure'), measure);
}

/** Read the scale of a measurement another viewer made (X: the first number format converts points to the unit). */
function readMeasure(dict: PDFDict): Measure | undefined {
  const it = (dict.lookup(PDFName.of('IT')) as PDFName | undefined)?.decodeText();
  const kind = it === 'LineDimension' ? 'distance' : it === 'PolyLineDimension' ? 'perimeter' : it === 'PolygonDimension' ? 'area' : undefined;
  const measure = dict.lookup(PDFName.of('Measure'));
  if (!kind || !(measure instanceof PDFDict)) return undefined;
  const x = measure.lookup(PDFName.of('X'));
  const first = x instanceof PDFArray ? x.lookup(0) : undefined;
  if (!(first instanceof PDFDict)) return undefined;
  const c = (first.lookup(PDFName.of('C')) as PDFNumber | undefined)?.asNumber();
  const u = text(first.lookup(PDFName.of('U')))?.trim();
  if (!c || !u || !(UNITS as string[]).includes(u)) return undefined;
  const r = text(measure.lookup(PDFName.of('R')));
  return { kind, scale: { perPoint: c, unit: u as MeasureUnit, label: r || '' } };
}

/** Add `a` to the page as a native annotation with an appearance stream. */
export async function writeNativeAnnotation(ctx: DrawContext, page: PDFPage, g: PageGeom, a: Annotation, opts: AppearanceOptions = {}) {
  const doc = ctx.doc;
  const pdf = doc.context;
  const { ref, rect } = await buildAppearance(ctx, a, g, opts);
  const color = hexToRgbTuple(a.color);
  const priv = opts.privateData !== false;
  const dict = pdf.obj({
    Type: 'Annot',
    Subtype: SUBTYPE[a.type],
    Rect: [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h],
    AP: { N: ref },
    NM: PDFHexString.fromText(a.id),
    T: PDFHexString.fromText(a.author),
    M: PDFString.fromDate(new Date()),
    CreationDate: PDFString.fromDate(new Date(a.createdAt)),
    F: 4, // Print
    C: color,
    CA: a.opacity,
  });
  const set = (k: string, v: unknown) => dict.set(PDFName.of(k), pdf.obj(v as never));
  // A measurement's value is its text in other viewers' comment lists.
  const label = measureLabel(a, g);
  const contents = a.type === 'text' || a.type === 'note' ? a.text : label ? [label.text, a.comment].filter(Boolean).join('\n') : a.comment;
  if (contents) dict.set(PDFName.of('Contents'), PDFHexString.fromText(contents));
  if (a.subject) dict.set(PDFName.of('Subj'), PDFHexString.fromText(a.subject));
  if ('measure' in a && a.measure) writeMeasure(dict, a.measure, pdf);

  switch (a.type) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
      set('QuadPoints', quadPoints(a.rects));
      break;
    case 'ink':
      set('InkList', a.paths.map((p) => p.flatMap((q) => [q.x, q.y])));
      set('BS', { W: a.width, S: 'S' });
      break;
    case 'rect':
    case 'ellipse':
      set('BS', { W: a.width, S: 'S' });
      if (a.fill) set('IC', hexToRgbTuple(a.fill));
      break;
    case 'line':
    case 'arrow':
      set('L', [a.p1.x, a.p1.y, a.p2.x, a.p2.y]);
      set('BS', { W: a.width, S: 'S' });
      if (a.type === 'arrow') set('LE', ['None', 'OpenArrow']);
      break;
    case 'polygon':
    case 'polyline':
      set('Vertices', a.vertices.flatMap((p) => [p.x, p.y]));
      set('BS', { W: a.width, S: 'S' });
      if (a.fill) set('IC', hexToRgbTuple(a.fill));
      break;
    case 'cloud':
      set('Vertices', a.vertices.flatMap((p) => [p.x, p.y]));
      set('BS', { W: a.width, S: 'S' });
      set('BE', { S: 'Cloudy', I: 1 });
      if (a.fill) set('IC', hexToRgbTuple(a.fill));
      break;
    case 'text':
      set('DA', PDFString.of(`/Helv ${a.fontSize} Tf ${color.map((v) => v.toFixed(3)).join(' ')} rg`));
      set('BS', { W: a.border ? 1 : 0 });
      set('Rotate', a.rot ?? 0);
      if (keepsAppearance(a) && priv) dict.set(PRIVATE_AP, pdf.register(pdf.stream(fromBase64(a.appearance))));
      if (a.callout) {
        // A callout, as Acrobat and PDF-XChange write it: the line's points, its arrow, and
        // where the box sits inside the larger /Rect.
        const line = calloutLine(a.rect, a.callout);
        if (line.length) {
          set('IT', 'FreeTextCallout');
          set('CL', line.flatMap((p) => [p.x, p.y]));
          set('LE', 'OpenArrow');
          // Left, top, right, bottom.
          set('RD', [a.rect.x - rect.x, rect.y + rect.h - a.rect.y - a.rect.h, rect.x + rect.w - a.rect.x - a.rect.w, a.rect.y - rect.y]);
        }
      }
      break;
    case 'note':
      set('Name', 'Comment');
      set('F', 4 | 8 | 16); // Print, NoZoom, NoRotate
      break;
    case 'stamp':
      set('Name', a.kind ? SIGN_MARK_NAMES[a.kind] : (a.name ?? (a.label.replace(/[^A-Za-z0-9]/g, '') || 'Stamp')));
      set('Rotate', a.rot ?? 0);
      if (a.appearance && priv) dict.set(PRIVATE_AP, pdf.register(pdf.stream(fromBase64(a.appearance))));
      break;
    case 'image': {
      set('Name', a.signature ? 'Signature' : 'Image');
      set('Rotate', a.rot ?? 0);
      if (priv) {
        // The appearance embedded the image (a JPEG as it is, a PNG as decoded samples):
        // the private source is that same stream, so the pixels are stored once.
        const { bytes } = dataUrlToBytes(a.src);
        const shown = ctx.images.get(a.src);
        dict.set(PRIVATE_SRC, shown ? shown.ref : pdf.register(pdf.stream(bytes)));
      }
      break;
    }
    case 'redact':
      set('QuadPoints', quadPoints([a.rect]));
      set('IC', [0, 0, 0]);
      break;
  }

  // Replies are separate annotations (below), read back from there; the status becomes
  // a standard review state annotation, so it is kept out of the private model too.
  // Keys another program wrote, kept while the annotation is unchanged (foreignKeys).
  restoreKeys(dict, a, pdf);
  const { replies, status, statusLog, foreign, ...rest } = a;
  void foreign;
  const model: Record<string, unknown> = { ...rest, rect0: rect, std0: standardPrint(dict) };
  // fromPrivate rebuilds these from the dictionary, so they are left out (the model goes
  // into the file as a hex string, about twice its length).
  delete model.color; // /C
  delete model.subject; // /Subj, re-read on import
  if (a.opacity === 1) delete model.opacity; // /CA, and 1 is what import assumes
  if (!label) delete model.comment; // /Contents carries it unless a measure label was added
  if (a.type === 'text' || a.type === 'note') delete model.text; // /Contents carries it
  if ('fill' in a && a.fill === null) delete model.fill; // no fill is the shape default
  if (a.type === 'image') model.src = dataUrlToBytes(a.src).mime;
  if (a.type === 'stamp' && a.appearance) model.appearance = 'pdf';
  if (a.type === 'stamp' && a.kind) {
    // The /Name names the mark in other viewers; keep it so the round trip keeps it too.
    model.name ??= SIGN_MARK_NAMES[a.kind];
  }
  if (a.type === 'text') {
    // Kept only while it still shows the box (otherwise it is just dead weight).
    if (keepsAppearance(a)) model.appearance = 'pdf';
    else delete model.appearance, delete model.appearanceOf;
  }
  if (priv) dict.set(PRIVATE, PDFHexString.fromText(JSON.stringify(model)));
  const annotRef = pdf.register(dict);
  page.node.addAnnot(annotRef);
  // Tagged documents: the annotation gets its structure element (described by its text).
  tagAnnotation(doc, page.ref, annotRef, contents || a.subject || SUBTYPE[a.type]);
  // A popup for the text (where it was placed here, open or closed as it is now): some
  // viewers (Preview, mobile apps) show comments only through it.
  if ((contents || a.popup) && a.type !== 'redact') {
    let r = a.popup?.rect;
    if (!r) {
      const [vx0, vy0, vx1, vy1] = g.view;
      const top = Math.min(rect.y + rect.h, vy1);
      const x = Math.max(vx0, Math.min(rect.x + rect.w + 4, vx1 - 200));
      r = { x, y: Math.max(vy0, top - 100), w: 200, h: 100 };
    }
    const popup = pdf.register(pdf.obj({ Type: 'Annot', Subtype: 'Popup', Parent: annotRef, Rect: [r.x, r.y, r.x + r.w, r.y + r.h], Open: !!a.popup?.open, F: 28 }));
    dict.set(PDFName.of('Popup'), popup);
    page.node.addAnnot(popup);
  }
  for (const r of replies ?? []) {
    // The reply's icon: a note at the comment's top-left corner (in the page's view), as PDF-XChange draws it.
    const at = noteCorner(g, rect);
    const icon = await buildAppearance(ctx, { id: r.id, type: 'note', at, text: r.text, color: '#ffee58', opacity: 1, author: r.author, createdAt: r.createdAt }, g, opts);
    const replyRef = pdf.register(replyDict(pdf, r, annotRef, icon));
    page.node.addAnnot(replyRef);
    tagAnnotation(doc, page.ref, replyRef, r.text);
  }
  // The review status, as Acrobat stores it: a /State reply annotation under StateModel
  // 'Review', so other editors keep it too. Read back from there on import.
  // Each change keeps who made it and when; only a change made in this session gets
  // the current author and time.
  if (!opts.flatten) {
    for (const e of statusHistory({ id: a.id, status, statusLog }, opts.author ?? a.author, Date.now())) {
      const at = noteCorner(g, rect);
      const icon = await buildAppearance(ctx, { id: e.id, type: 'note', at, text: '', color: '#ffee58', opacity: 1, author: e.author, createdAt: e.at }, g, opts);
      const stateRef = pdf.register(stateDict(pdf, e, annotRef, icon));
      page.node.addAnnot(stateRef);
      tagAnnotation(doc, page.ref, stateRef, `${e.state} (${e.author})`);
    }
  }
}

/** Where reply and status icons sit: at the comment's top-left corner (in the page's view). */
function noteCorner(g: PageGeom, rect: Rect): Pt {
  const corner = pdfToView(g, { x: rect.x, y: rect.y + rect.h });
  const far = pdfToView(g, { x: rect.x + rect.w, y: rect.y });
  return viewToPdf(g, { x: Math.min(corner.x, far.x), y: Math.min(corner.y, far.y) });
}

/** A reply as other editors write it: a note "in reply to" its comment, with a note icon. */
function replyDict(pdf: PDFDocument['context'], r: Reply, parent: PDFRef, icon: { ref: PDFRef; rect: Rect }): PDFDict {
  const { rect } = icon;
  return pdf.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h],
    AP: { N: icon.ref },
    IRT: parent,
    RT: 'R',
    NM: PDFHexString.fromText(r.id),
    T: PDFHexString.fromText(r.author),
    Contents: PDFHexString.fromText(r.text),
    CreationDate: PDFString.fromDate(new Date(r.createdAt)),
    M: PDFString.fromDate(new Date(r.createdAt)),
    Name: 'Comment',
    F: 4 | 8 | 16, // Print, NoZoom, NoRotate
    C: [1, 0.93, 0.35],
    Open: false,
  }) as PDFDict;
}

/**
 * The review status as other editors write it: a reply that carries /State and
 * /StateModel 'Review' instead of text. It says nothing by itself, so it has no Contents.
 */
function stateDict(pdf: PDFDocument['context'], e: StatusEntry, parent: PDFRef, icon: { ref: PDFRef; rect: Rect }): PDFDict {
  const { rect } = icon;
  return pdf.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h],
    AP: { N: icon.ref },
    IRT: parent,
    RT: 'R',
    State: e.state,
    StateModel: 'Review',
    NM: PDFHexString.fromText(e.id),
    T: PDFHexString.fromText(e.author),
    CreationDate: PDFString.fromDate(new Date(e.at)),
    M: PDFString.fromDate(new Date(e.at)),
    Name: 'Comment',
    // NoView, NoZoom, NoRotate: a status is bookkeeping, not a comment, so no viewer
    // draws or prints it (pdf.js leaves annotations with NoView out of page and print
    // rendering entirely). Not /Hidden (2): that would make our own import skip it.
    F: 8 | 16 | 32,
    C: [1, 0.93, 0.35],
    Open: false,
  }) as PDFDict;
}

// ---------------------------------------------------------------- reading

interface ParseEnv {
  doc: PDFDocument;
  g: PageGeom;
  newId: () => string;
}

function base(dict: PDFDict, env: ParseEnv) {
  const color = toHex(numbers(dict.lookup(PDFName.of('C')))) ?? '#e53935';
  return {
    id: text(dict.lookup(PDFName.of('NM'))) || env.newId(),
    color,
    opacity: n(dict.lookup(PDFName.of('CA'))) ?? 1,
    author: text(dict.lookup(PDFName.of('T'))) ?? '',
    createdAt: parsePdfDate(text(dict.lookup(PDFName.of('CreationDate'))) ?? text(dict.lookup(PDFName.of('M')))) ?? Date.now(),
    comment: text(dict.lookup(PDFName.of('Contents'))) || undefined,
    subject: text(dict.lookup(PDFName.of('Subj'))) || undefined,
  };
}

/** Our private model, adjusted for edits another program made to the standard keys. */
/**
 * The standard keys other editors change when they resize, restyle or reshape an
 * annotation. Saved with the private model: when they differ on import, those
 * properties come from the standard keys instead.
 */
function standardPrint(dict: PDFDict): string {
  const r = rectOf(dict);
  const k = (name: string) => dict.lookup(PDFName.of(name))?.toString() ?? '';
  const bs = dict.lookup(PDFName.of('BS'));
  const w = bs instanceof PDFDict ? (bs.lookup(PDFName.of('W'))?.toString() ?? '') : '';
  // A callout's line only where there is one, so files saved before callouts print the same.
  const cl = k('CL');
  return JSON.stringify([r ? [Math.round(r.w * 2), Math.round(r.h * 2)] : 0, k('CA'), w, k('Vertices'), k('InkList'), k('L'), k('QuadPoints'), k('IC'), ...(cl ? [cl] : [])]);
}

/** What another editor's reshaping changes in our model. */
const SHAPE_KEYS = ['rect', 'rects', 'paths', 'p1', 'p2', 'vertices', 'at', 'width', 'opacity', 'fill', 'callout'] as const;

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPt = (p: unknown): p is Pt => !!p && typeof p === 'object' && num((p as Pt).x) && num((p as Pt).y);
const isBox = (r: unknown): r is Rect => isPt(r) && num((r as Rect).w) && num((r as Rect).h);
const listOf = <T>(v: unknown, ok: (x: unknown) => x is T): v is T[] => Array.isArray(v) && v.length > 0 && v.every(ok);

/**
 * Whether a private model read from a file has what drawing and saving it need: a known type
 * and its geometry. A damaged file (one flipped bit in "type") must not bring in a comment
 * that fails at every save; such a comment is read from the standard keys instead.
 */
function wellFormed(a: unknown): a is Annotation {
  if (!a || typeof a !== 'object') return false;
  const m = a as Record<string, unknown>;
  const lined = ['ink', 'line', 'arrow', 'polygon', 'polyline', 'cloud', 'rect', 'ellipse'].includes(m.type as string);
  if ((lined || 'width' in m) && !num(m.width)) return false;
  if (m.type === 'text' && !num(m.fontSize)) return false;
  if (m.type === 'text' && m.callout !== undefined && !isPt(m.callout)) return false;
  switch (m.type) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
      return listOf(m.rects, isBox);
    case 'ink':
      return Array.isArray(m.paths) && m.paths.length > 0 && m.paths.every((p) => listOf(p, isPt));
    case 'line':
    case 'arrow':
      return isPt(m.p1) && isPt(m.p2);
    case 'polygon':
    case 'polyline':
    case 'cloud':
      return listOf(m.vertices, isPt);
    case 'note':
      return isPt(m.at);
    case 'rect':
    case 'ellipse':
    case 'text':
    case 'stamp':
    case 'image':
    case 'redact':
      return isBox(m.rect);
    default:
      return false;
  }
}

async function fromPrivate(dict: PDFDict, env: ParseEnv): Promise<Annotation | null> {
  const raw = text(dict.lookup(PRIVATE));
  if (!raw) return null;
  let a: Annotation & { rect0?: Rect };
  try {
    a = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!wellFormed(a)) return null;
  // Who and when, should the model have lost them: from the standard keys.
  if (typeof a.author !== 'string' || !num(a.createdAt) || typeof a.id !== 'string') {
    const b = base(dict, env);
    if (typeof a.author !== 'string') a.author = b.author;
    if (!num(a.createdAt)) a.createdAt = b.createdAt;
    if (typeof a.id !== 'string') a.id = b.id;
  }
  const now = rectOf(dict);
  const was = a.rect0;
  const std0 = (a as { std0?: string }).std0;
  delete a.rect0;
  delete (a as { std0?: string }).std0;
  // Defaults for keys the write path leaves out because the dictionary holds them —
  // before the merge below, which only touches keys the model has.
  a.opacity ??= 1;
  if (a.type === 'rect' || a.type === 'ellipse' || a.type === 'polygon' || a.type === 'polyline' || a.type === 'cloud') a.fill ??= null;
  const reshaped = std0 !== undefined && std0 !== standardPrint(dict);
  if (reshaped) {
    // Another editor resized it, changed its opacity, width or points: take those from
    // the standard keys (the rest, such as the author and our extras, stays ours).
    const s = fromStandard(dict, env) as Record<string, unknown> | null;
    if (s) for (const k of SHAPE_KEYS) if (k in s && k in a && s[k] !== undefined) (a as unknown as Record<string, unknown>)[k] = s[k];
  } else if (now && was && (Math.abs(now.x - was.x) > 0.5 || Math.abs(now.y - was.y) > 0.5) && Math.abs(now.w - was.w) < 0.5 && Math.abs(now.h - was.h) < 0.5) {
    a = { ...a, ...translate(a, now.x - was.x, now.y - was.y) } as Annotation;
  }
  const contents = text(dict.lookup(PDFName.of('Contents')));
  if (a.type === 'text' || a.type === 'note') a.text = contents ?? '';
  else {
    // Cleared in another editor: gone from the model too (older files kept it there).
    a.comment = contents || undefined;
    if (a.comment === undefined) delete a.comment;
  }
  const c = toHex(numbers(dict.lookup(PDFName.of('C'))));
  if (c) a.color = c;
  // The model no longer stores the colour: another editor that removed /C leaves the default.
  a.color ??= '#e53935';
  if (a.type === 'image') {
    const src = dict.lookup(PRIVATE_SRC);
    if (!(src instanceof PDFRawStream)) return null;
    // Another tool may have compressed the stream: decode its filters.
    let data = src.getContents();
    let samples: Uint8Array | undefined;
    try {
      if (src.dict.get(PDFName.of('Filter'))) samples = decodePDFRawStream(src).decode();
    } catch {
      /* keep the raw bytes */
    }
    const mime = (a.src as string) || 'image/png';
    // Only an image XObject holds samples; a stream of PNG file bytes (written when the
    // appearance kept another drawing) that another tool compressed decodes to the file.
    const isImage = src.dict.get(PDFName.of('Subtype'))?.toString() === '/Image';
    if (samples && isImage && !/jpe?g/.test(mime)) {
      // The appearance's decoded image (the write path stores no PNG bytes): rebuild it.
      // The rebuilder is loaded on demand (pngRebuild.ts) to keep it out of the start-up
      // bundle; failing that, the stamp falls back to the standard import.
      const url = await import('./pngRebuild').then((m) => m.pngFromSamples(src, samples)).catch(() => undefined);
      if (!url) return null;
      a.src = url;
    } else {
      a.src = bytesToDataUrl(samples ?? data, mime);
    }
  }
  if ((a.type === 'stamp' || a.type === 'text') && a.appearance) {
    const ap = dict.lookup(PRIVATE_AP);
    if (ap instanceof PDFRawStream) {
      let data = ap.getContents();
      try {
        if (ap.dict.get(PDFName.of('Filter'))) data = decodePDFRawStream(ap).decode();
      } catch {
        /* keep the raw bytes */
      }
      a.appearance = toBase64(data);
    } else if (a.type === 'stamp') {
      return null;
    } else {
      // A text box can always be drawn from its text.
      delete a.appearance;
      delete a.appearanceOf;
    }
  }
  const subject = text(dict.lookup(PDFName.of('Subj')));
  if (subject) a.subject = subject;
  delete a.replies;
  delete a.statusLog;
  return a;
}

function translate(a: Annotation, dx: number, dy: number): Partial<Annotation> {
  const mv = (p: Pt) => ({ x: p.x + dx, y: p.y + dy });
  const mr = (r: Rect) => ({ ...r, x: r.x + dx, y: r.y + dy });
  switch (a.type) {
    case 'highlight': case 'underline': case 'strikeout': return { rects: a.rects.map(mr) };
    case 'ink': return { paths: a.paths.map((p) => p.map(mv)) };
    case 'line': case 'arrow': return { p1: mv(a.p1), p2: mv(a.p2) };
    case 'polygon': case 'polyline': case 'cloud': return { vertices: a.vertices.map(mv) };
    case 'note': return { at: mv(a.at) };
    case 'text': return a.callout ? { rect: mr(a.rect), callout: mv(a.callout) } : { rect: mr(a.rect) };
    default: return { rect: mr(a.rect) };
  }
}

/**
 * A callout text box's arrow tip (the first point of /CL) and its box: the /Rect less the
 * /RD margins (left, top, right, bottom), which make room for the line. Null for a plain text box.
 */
function readCallout(dict: PDFDict, rect: Rect): { tip: Pt; box: Rect } | null {
  const it = dict.lookup(PDFName.of('IT'));
  const cl = numbers(dict.lookup(PDFName.of('CL')));
  if (!(it instanceof PDFName && it.decodeText() === 'FreeTextCallout') || (cl.length !== 4 && cl.length !== 6)) return null;
  const rd = numbers(dict.lookup(PDFName.of('RD')));
  const box = rd.length === 4 && rd.every((v) => v >= 0) && rd[0] + rd[2] < rect.w && rd[1] + rd[3] < rect.h
    ? { x: rect.x + rd[0], y: rect.y + rd[3], w: rect.w - rd[0] - rd[2], h: rect.h - rd[1] - rd[3] }
    : rect;
  return { tip: { x: cl[0], y: cl[1] }, box };
}

function parseDA(da: string | undefined): { size?: number; color?: string } {
  if (!da) return {};
  const size = da.match(/([\d.]+)\s+Tf/);
  const rgb = da.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/);
  const gray = da.match(/([\d.]+)\s+g(?:\s|$)/);
  const color = rgb ? toHex([+rgb[1], +rgb[2], +rgb[3]]) : gray ? toHex([+gray[1]]) : undefined;
  return { size: size ? Number(size[1]) || undefined : undefined, color };
}

/** Convert a standard annotation from any producer into our model, or null if unsupported. */
function fromStandard(dict: PDFDict, env: ParseEnv): Annotation | null {
  const subtype = (dict.lookup(PDFName.of('Subtype')) as PDFName | undefined)?.decodeText();
  const rect = rectOf(dict);
  if (!rect) return null;
  const b = base(dict, env);
  const pageRot = env.g.rotation;
  switch (subtype) {
    case 'Highlight':
    case 'Underline':
    case 'Squiggly':
    case 'StrikeOut': {
      const rects = quadRects(dict);
      const type = subtype === 'Highlight' ? 'highlight' : subtype === 'StrikeOut' ? 'strikeout' : 'underline';
      return { ...b, type, rects: rects.length ? rects : [rect], rot: pageRot, opacity: subtype === 'Highlight' ? Math.min(b.opacity, 0.5) : b.opacity };
    }
    case 'Ink': {
      const list = dict.lookup(PDFName.of('InkList'));
      if (!(list instanceof PDFArray)) return null;
      const paths = list.asArray().map((arr) => {
        const v = numbers(dict.context.lookup(arr));
        const pts: Pt[] = [];
        for (let i = 0; i + 1 < v.length; i += 2) pts.push({ x: v[i], y: v[i + 1] });
        return pts;
      }).filter((p) => p.length);
      return paths.length ? { ...b, type: 'ink', paths, width: borderWidth(dict) } : null;
    }
    case 'Square':
    case 'Circle': {
      const w = borderWidth(dict);
      const rd = numbers(dict.lookup(PDFName.of('RD')));
      const inner = rd.length === 4
        ? { x: rect.x + rd[0], y: rect.y + rd[3], w: rect.w - rd[0] - rd[2], h: rect.h - rd[1] - rd[3] }
        : rect;
      const shape = { x: inner.x + w / 2, y: inner.y + w / 2, w: Math.max(1, inner.w - w), h: Math.max(1, inner.h - w) };
      const fill = toHex(numbers(dict.lookup(PDFName.of('IC')))) ?? null;
      return { ...b, type: subtype === 'Square' ? 'rect' : 'ellipse', rect: shape, width: w, fill };
    }
    case 'Line': {
      const l = numbers(dict.lookup(PDFName.of('L')));
      if (l.length !== 4) return null;
      const le = dict.lookup(PDFName.of('LE'));
      const ends = le instanceof PDFArray ? le.asArray().map((x) => (x as PDFName).decodeText?.() ?? '') : [];
      const arrowAtStart = /Arrow/.test(ends[0] ?? '');
      const arrowAtEnd = /Arrow/.test(ends[1] ?? '');
      const [p1, p2] = arrowAtStart && !arrowAtEnd ? [{ x: l[2], y: l[3] }, { x: l[0], y: l[1] }] : [{ x: l[0], y: l[1] }, { x: l[2], y: l[3] }];
      const measure = readMeasure(dict);
      return { ...b, type: arrowAtStart || arrowAtEnd ? 'arrow' : 'line', p1, p2, width: borderWidth(dict), ...(measure?.kind === 'distance' ? { measure } : {}) };
    }
    case 'Polygon':
    case 'PolyLine': {
      const v = numbers(dict.lookup(PDFName.of('Vertices')));
      const vertices: Pt[] = [];
      for (let i = 0; i + 1 < v.length; i += 2) vertices.push({ x: v[i], y: v[i + 1] });
      if (vertices.length < 2) return null;
      // The standard border effect is /C; earlier versions of this app wrote /Cloudy.
      const effect = (dict.lookup(PDFName.of('BE')) as PDFDict | undefined)?.lookup(PDFName.of('S'))?.toString();
      const cloudy = effect === '/C' || effect === '/Cloudy';
      const type: 'cloud' | 'polygon' | 'polyline' = cloudy ? 'cloud' : subtype === 'Polygon' ? 'polygon' : 'polyline';
      const measure = readMeasure(dict);
      const fits = measure && ((measure.kind === 'area' && type === 'polygon') || (measure.kind === 'perimeter' && type === 'polyline'));
      return { ...b, type, vertices, width: borderWidth(dict), fill: toHex(numbers(dict.lookup(PDFName.of('IC')))) ?? null, ...(fits ? { measure } : {}) };
    }
    case 'FreeText': {
      const da = parseDA(text(dict.lookup(PDFName.of('DA'))));
      const rot = normRot(n(dict.lookup(PDFName.of('Rotate'))) ?? 0);
      const callout = readCallout(dict, rect);
      return {
        ...b, type: 'text', rect: callout?.box ?? rect, text: b.comment ?? '', comment: undefined,
        fontSize: da.size ?? 12, color: da.color ?? '#000000', border: borderWidth(dict, 0) > 0, rot,
        ...(callout ? { callout: callout.tip } : {}),
      };
    }
    case 'Text': {
      const v = pdfToView(env.g, { x: rect.x, y: rect.y + rect.h });
      const vb = pdfToView(env.g, { x: rect.x + rect.w, y: rect.y });
      const at = viewToPdf(env.g, { x: Math.min(v.x, vb.x), y: Math.min(v.y, vb.y) });
      return { ...b, type: 'note', at, text: b.comment ?? '', comment: undefined, color: toHex(numbers(dict.lookup(PDFName.of('C')))) ?? '#fbc02d' };
    }
    case 'Redact': {
      const rects = quadRects(dict);
      return { ...b, type: 'redact', rect: rects.length ? rects.reduce(unionRect) : rect };
    }
    case 'Stamp': {
      // Drawn in user space like page content: upright in the unrotated page (rot 0).
      const name = (dict.lookup(PDFName.of('Name')) as PDFName | undefined)?.decodeText();
      const label = b.subject || (name && /^[A-Za-z][A-Za-z0-9 ]*$/.test(name) ? name : '') || 'Stamp';
      const kind = name === 'Checkmark' ? 'check' : name === 'Cross' ? 'cross' : undefined;
      return { ...b, type: 'stamp', rect, rot: 0, label, name, ...(kind ? { kind } : {}) };
    }
    default:
      return null;
  }
}

function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/**
 * A measurement's /Contents starts with its value ("9.00 m"), written for other
 * viewers' comment lists; the value is drawn from the points, so it is not part of
 * the comment. Left in, every save would add the value again.
 */
function dropMeasureValue(a: Annotation) {
  const m = 'measure' in a ? a.measure : undefined;
  if (!m || !a.comment) return;
  const [first, ...rest] = a.comment.split('\n');
  const unit = `${m.scale.unit}${m.kind === 'area' ? '²' : ''}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`^\\s*-?[\\d.,\\s\u00a0\u202f']+\\s*${unit}\\s*$`).test(first)) return;
  const comment = rest.join('\n');
  if (comment) a.comment = comment;
  else delete a.comment;
}

export interface ImportResult {
  /** Annotations per page index. */
  annotations: Annotation[][];
  /** Number of annotations converted. */
  count: number;
}

/** A note that answers another annotation (not a /Group member, which is part of it). */
function isReply(dict: PDFDict): boolean {
  if (!dict.get(IRT)) return false;
  const rt = dict.lookup(PDFName.of('RT'));
  return !(rt instanceof PDFName && rt.decodeText() === 'Group');
}

/**
 * Move every supported annotation out of the document and into the model,
 * so it can be edited. Unsupported annotations (links, widgets, …) stay put.
 * Replies join the thread of the comment they answer. Mutates `doc`.
 */
export async function importAnnotations(doc: PDFDocument, geoms: PageGeom[], newId: () => string): Promise<ImportResult> {
  const annotations: Annotation[][] = [];
  let count = 0;
  for (const [i, page] of doc.getPages().entries()) {
    const out: Annotation[] = [];
    annotations.push(out);
    const annots = page.node.Annots();
    if (!annots) continue;
    const env: ParseEnv = { doc, g: geoms[i], newId };
    const remove = new Set<PDFRef | PDFDict>();
    /** Imported annotations by their reference, for replies to find their comment. */
    const byRef = new Map<string, Annotation>();
    const replies: { dict: PDFDict; entry: unknown }[] = [];
    for (let k = 0; k < annots.size(); k++) {
      const entry = annots.get(k);
      const dict = doc.context.lookup(entry);
      if (!(dict instanceof PDFDict)) continue;
      // Hidden annotations stay hidden.
      if ((n(dict.lookup(PDFName.of('F'))) ?? 0) & 2) continue;
      if (isReply(dict)) {
        replies.push({ dict, entry });
        continue;
      }
      const own = await fromPrivate(dict, env);
      const a = own ?? fromStandard(dict, env);
      if (!a) continue;
      dropMeasureValue(a);
      // Another program's stamp: keep its own drawing (and leave it in the file if that fails).
      if (!own && a.type === 'stamp' && dict.lookup(PDFName.of('AP'))) {
        const ap = normalAppearance(dict);
        const pdf = ap ? await appearanceToPdf(doc, ap).catch(() => undefined) : undefined;
        if (!pdf) continue;
        a.appearance = pdf;
      }
      // Another program's text box: keep its drawing (its font, line breaks) until it is edited.
      if (!own && a.type === 'text' && !a.callout) {
        const ap = normalAppearance(dict);
        const pdf = ap ? await appearanceToPdf(doc, ap).catch(() => undefined) : undefined;
        if (pdf) {
          a.appearance = pdf;
          a.appearanceOf = textBoxKey(a);
        }
      }
      // Everything else the file says about it, written back while it is unchanged; and,
      // where our drawing would differ, its own drawing too.
      a.foreign = { keys: readKeys(dict), of: '' };
      if (a.type !== 'stamp' && a.type !== 'text' && drawsDifferently(dict, a)) {
        const ap = normalAppearance(dict);
        const pdf = ap ? await appearanceToPdf(doc, ap).catch(() => undefined) : undefined;
        const r = rectOf(dict);
        if (pdf && r) Object.assign(a.foreign, { ap: pdf, rect: r });
      }
      a.foreign.of = foreignKey(a);
      // Its popup: where it is now (another editor may have moved it) and whether it is open.
      // A closed popup nobody placed (one written for other viewers) is left out.
      const pop = dict.lookup(PDFName.of('Popup'));
      const popRect = pop instanceof PDFDict ? rectOf(pop) : undefined;
      const popOpen = pop instanceof PDFDict && pop.lookup(PDFName.of('Open')) === PDFBool.True;
      if (popRect && (popOpen || a.popup) && a.type !== 'text' && a.type !== 'redact') a.popup = { open: popOpen, rect: popRect };
      out.push(a);
      count++;
      remove.add(entry as PDFRef);
      if (entry instanceof PDFRef) byRef.set(entry.toString(), a);
      const popup = dict.get(PDFName.of('Popup'));
      if (popup instanceof PDFRef) remove.add(popup);
    }
    // Replies, also replies to replies, go to the thread of the comment at the root.
    const replyDicts = new Map(replies.flatMap((r) => (r.entry instanceof PDFRef ? [[r.entry.toString(), r.dict] as const] : [])));
    const rootOf = (d: PDFDict): Annotation | undefined => {
      const seen = new Set<string>();
      let cur = d;
      for (;;) {
        const parent = cur.get(IRT);
        if (!(parent instanceof PDFRef) || seen.has(parent.toString())) return undefined;
        seen.add(parent.toString());
        const hit = byRef.get(parent.toString());
        if (hit) return hit;
        const next = replyDicts.get(parent.toString());
        if (!next) return undefined;
        cur = next;
      }
    };
    for (const { dict, entry } of replies) {
      const root = rootOf(dict);
      // A review status is not a reply: it says something about its comment and is read
      // into it (state dicts of other editors become the status the same way).
      const state = nameOrText(dict.lookup(PDFName.of('State')));
      const model = nameOrText(dict.lookup(PDFName.of('StateModel')));
      if (state && model === 'Review') {
        if (root && (state === 'None' || REVIEW_STATES.includes(state))) {
          const b = base(dict, env);
          const at = parsePdfDate(text(dict.lookup(PDFName.of('M'))) ?? text(dict.lookup(PDFName.of('CreationDate')))) ?? b.createdAt;
          (root.statusLog ??= []).push({ id: b.id, state: state as StatusEntry['state'], author: b.author, at });
        }
        // An orphaned state says nothing: it is consumed either way.
        remove.add(entry as PDFRef);
        const popup = dict.get(PDFName.of('Popup'));
        if (popup instanceof PDFRef) remove.add(popup);
        continue;
      }
      // Another program's "seen" marker (StateModel 'Marked'): not a reply, it stays in
      // the file instead of coming back as a ghost reply with empty text.
      if (state && model === 'Marked') continue;
      // A reply to something we do not import stays in the file with it.
      if (!root) continue;
      const b = base(dict, env);
      (root.replies ??= []).push({ id: b.id, author: b.author, text: b.comment ?? '', createdAt: b.createdAt });
      remove.add(entry as PDFRef);
      const popup = dict.get(PDFName.of('Popup'));
      if (popup instanceof PDFRef) remove.add(popup);
    }
    for (const a of out) {
      a.replies?.sort((x, y) => x.createdAt - y.createdAt);
      // The newest change is the current status (a stable sort keeps file order on ties).
      if (a.statusLog) {
        a.statusLog.sort((x, y) => x.at - y.at);
        const last = a.statusLog[a.statusLog.length - 1].state;
        if (last === 'None') delete a.status;
        else a.status = last;
      }
    }
    if (!remove.size) continue;
    untagAnnotations(doc, [...remove].filter((r): r is PDFRef => r instanceof PDFRef));
    const kept = annots.asArray().filter((e) => !remove.has(e as PDFRef));
    if (kept.length) page.node.set(PDFName.of('Annots'), doc.context.obj(kept));
    else page.node.delete(PDFName.of('Annots'));
  }
  return { annotations, count };
}
