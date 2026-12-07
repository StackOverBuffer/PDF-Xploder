/**
 * Convert a document to PDF/A-2b or PDF/A-3b, the ISO 19005 archive formats: everything
 * needed to show the pages is in the file, nothing runs or calls out, and the file says
 * what it is (XMP metadata, an sRGB output intent).
 *
 * The structural part (output intent, XMP with the pdfaid schema, /ID, header) is
 * pdf-lib's convertToPDFA. This module first changes the content PDF/A forbids or requires:
 * fonts are embedded, scripts and forbidden actions removed, comments made printable with
 * an appearance, XFA and LZW compression replaced, attachments removed (2b) or declared as
 * associated files (3b), device CMYK colours turned into RGB. What cannot be fixed is
 * reported, not hidden: the caller tells the user.
 *
 * Loaded on demand (Convert › PDF/A); keep it out of the start-up bundle.
 */
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  type PDFContext,
  type PDFDocument,
  type PDFObject,
} from '@cantoo/pdf-lib';
import { cutLostPageRefs, dropBrokenAppearances, fillFormResources, pruneUnreachable } from '../pdfSave';
import { streamBytes, type ImageCodec } from '../optimize';
import { sanitizeDocument } from '../sanitize';
import { embedMissingFonts, fontDicts, isUnembedded } from './embedFonts';
import { convertDeviceCmyk } from './cmyk';

export type PdfALevel = '2B' | '3B';

export interface PdfAReport {
  level: PdfALevel;
  fontsEmbedded: string[];
  /** Characters drawn empty because no bundled font has them. */
  missingGlyphs: number;
  scriptsRemoved: number;
  actionsRemoved: number;
  annotationsRemoved: number;
  attachmentsRemoved: number;
  attachmentsKept: number;
  cmykConverted: number;
  /** What could not be made conforming: the copy will fail validation on these. */
  problems: PdfAProblem[];
}

export type PdfAProblem =
  | { kind: 'font'; name: string }
  | { kind: 'cmykImage'; count: number }
  | { kind: 'cmykOther'; count: number };

const N = (k: string) => PDFName.of(k);
const nameOf = (o: PDFObject | undefined) => (o instanceof PDFName ? o.decodeText() : undefined);
const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : undefined);

/** Every dictionary of the document (indirect objects, stream dictionaries and dictionaries inside them). */
function allDicts(ctx: PDFContext): PDFDict[] {
  const out: PDFDict[] = [];
  const seen = new Set<PDFObject>();
  const stack: PDFObject[] = [];
  for (const [, obj] of ctx.enumerateIndirectObjects()) stack.push(obj);
  while (stack.length) {
    const o = stack.pop()!;
    if (seen.has(o)) continue;
    seen.add(o);
    if (o instanceof PDFStream) stack.push(o.dict);
    else if (o instanceof PDFDict) {
      out.push(o);
      for (const [, v] of o.entries()) if (!(v instanceof PDFRef)) stack.push(v);
    } else if (o instanceof PDFArray) for (const v of o.asArray()) if (!(v instanceof PDFRef)) stack.push(v);
  }
  return out;
}

// ---------------------------------------------------------------- actions

/** Actions PDF/A-2 and -3 allow (ISO 19005-2, 6.5.1); Named only for page navigation. */
const ALLOWED_ACTIONS = new Set(['GoTo', 'GoToR', 'GoToE', 'Thread', 'URI', 'Named', 'SubmitForm']);
const ALLOWED_NAMED = new Set(['NextPage', 'PrevPage', 'FirstPage', 'LastPage']);

function actionAllowed(ctx: PDFContext, a: PDFObject | undefined, depth = 0): boolean {
  const d = a instanceof PDFRef ? ctx.lookup(a) : a;
  if (!(d instanceof PDFDict)) return true; // a destination, not an action
  if (depth > 20) return false;
  const s = nameOf(d.lookup(N('S')));
  if (!s || !ALLOWED_ACTIONS.has(s)) return false;
  if (s === 'Named' && !ALLOWED_NAMED.has(nameOf(d.lookup(N('N'))) ?? '')) return false;
  const next = d.lookup(N('Next'));
  const list = next instanceof PDFArray ? next.asArray() : next ? [next] : [];
  return list.every((n) => actionAllowed(ctx, n, depth + 1));
}

/** Remove forbidden actions and every additional-actions (/AA) entry; returns how many went. */
function removeActions(doc: PDFDocument): number {
  const ctx = doc.context;
  let removed = 0;
  for (const d of allDicts(ctx)) {
    // PDF/A forbids /AA on the catalog, pages, fields and widgets; elsewhere it is unused.
    if (d.has(N('AA'))) {
      d.delete(N('AA'));
      removed++;
    }
    for (const key of ['A', 'OpenAction']) {
      const a = d.get(N(key));
      if (a && !actionAllowed(ctx, a)) {
        d.delete(N(key));
        removed++;
      }
    }
  }
  return removed;
}

// ---------------------------------------------------------------- annotations and forms

/** Annotation types PDF/A-2 forbids. FileAttachment is allowed in 3b only. */
const FORBIDDEN_ANNOTS = new Set(['Sound', 'Movie', 'Screen', '3D', 'RichMedia', 'TrapNet']);

const FLAG_INVISIBLE = 1;
const FLAG_HIDDEN = 2;
const FLAG_PRINT = 4;
const FLAG_NOVIEW = 32;
const FLAG_TOGGLENOVIEW = 256;

/** An empty appearance stream the size of the annotation. */
function emptyAppearance(ctx: PDFContext, annot: PDFDict): PDFRef {
  const r = annot.lookup(N('Rect'));
  const v = r instanceof PDFArray ? r.asArray().map((x) => num(ctx.lookup(x)) ?? 0) : [0, 0, 0, 0];
  const w = Math.abs(v[2] - v[0]);
  const h = Math.abs(v[3] - v[1]);
  return ctx.register(ctx.stream(new Uint8Array(0), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h] }));
}

/** Drop a widget from its field's /Kids (and the field from the form when nothing is left). */
function detachWidget(doc: PDFDocument, ref: PDFRef, widget: PDFDict) {
  const ctx = doc.context;
  const parentRef = widget.get(N('Parent'));
  const parent = parentRef ? ctx.lookup(parentRef) : undefined;
  const form = doc.catalog.lookup(N('AcroForm'));
  const fields = form instanceof PDFDict ? form.lookup(N('Fields')) : undefined;
  const dropFrom = (arr: PDFObject | undefined, item: PDFRef) => {
    if (!(arr instanceof PDFArray)) return;
    for (let i = arr.size() - 1; i >= 0; i--) if (arr.get(i) === item) arr.remove(i);
  };
  if (parent instanceof PDFDict && parentRef instanceof PDFRef) {
    const kids = parent.lookup(N('Kids'));
    dropFrom(kids, ref);
    if (kids instanceof PDFArray && kids.size() === 0) dropFrom(fields, parentRef);
  } else dropFrom(fields, ref);
}

function fixAnnotations(doc: PDFDocument, level: PdfALevel): number {
  const ctx = doc.context;
  let removed = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const keep: PDFObject[] = [];
    for (const item of annots.asArray()) {
      const a = ctx.lookup(item);
      if (!(a instanceof PDFDict)) continue;
      const sub = nameOf(a.lookup(N('Subtype'))) ?? '';
      const flags = num(a.lookup(N('F'))) ?? 0;
      const hidden = flags & (FLAG_INVISIBLE | FLAG_HIDDEN | FLAG_NOVIEW | FLAG_TOGGLENOVIEW);
      // Not shown on screen (or not meant to be) and forbidden as such: removed, rather than
      // made visible, so the pages look as before.
      if (FORBIDDEN_ANNOTS.has(sub) || (sub === 'FileAttachment' && level !== '3B') || (hidden && sub !== 'Popup')) {
        if (sub === 'Widget' && item instanceof PDFRef) detachWidget(doc, item, a);
        removed++;
        continue;
      }
      keep.push(item);
      if (sub === 'Popup') continue;
      a.set(N('F'), PDFNumber.of((flags | FLAG_PRINT) & ~(FLAG_INVISIBLE | FLAG_HIDDEN | FLAG_NOVIEW | FLAG_TOGGLENOVIEW)));
      // Only the normal appearance (/N); every annotation needs one.
      let ap = a.lookup(N('AP'));
      if (!(ap instanceof PDFDict) || !ap.lookup(N('N'))) {
        ap = ctx.obj({ N: emptyAppearance(ctx, a) });
        a.set(N('AP'), ap);
      }
      const apDict = ap as PDFDict;
      apDict.delete(N('D'));
      apDict.delete(N('R'));
      // A button's /N is a set of states; other widgets and annotations have one stream.
      const n = apDict.lookup(N('N'));
      const isButton = sub === 'Widget' && fieldType(a) === 'Btn';
      // A button's states are a subdictionary even when there is only one look (push buttons).
      if (isButton && n instanceof PDFStream) {
        const state = nameOf(a.lookup(N('AS'))) ?? 'On';
        apDict.set(N('N'), ctx.obj({ [state]: apDict.get(N('N'))! }));
        a.set(N('AS'), N(state));
      }
      if (!isButton && n instanceof PDFDict && !(n instanceof PDFStream)) {
        const as = nameOf(a.lookup(N('AS')));
        const pick = (as && n.get(N(as))) ?? n.values()[0];
        apDict.set(N('N'), pick instanceof PDFRef || pick instanceof PDFStream ? pick : emptyAppearance(ctx, a));
      }
    }
    if (keep.length !== annots.size()) page.node.set(N('Annots'), ctx.obj(keep));
  }
  return removed;
}

function fieldType(d: PDFDict): string | undefined {
  let cur: PDFDict | undefined = d;
  for (let i = 0; cur && i < 32; i++) {
    const ft = nameOf(cur.lookup(N('FT')));
    if (ft) return ft;
    const p: PDFObject | undefined = cur.lookup(N('Parent'));
    cur = p instanceof PDFDict ? p : undefined;
  }
  return undefined;
}

function fixForm(doc: PDFDocument) {
  const form = doc.catalog.lookup(N('AcroForm'));
  if (!(form instanceof PDFDict)) return;
  form.delete(N('XFA'));
  form.delete(N('NeedsRendering'));
  // Appearances must be complete: viewers may not regenerate them.
  if (form.has(N('NeedAppearances'))) form.set(N('NeedAppearances'), PDFBool.False);
}

// ---------------------------------------------------------------- graphics, streams, catalog

const RENDERING_INTENTS = new Set(['RelativeColorimetric', 'AbsoluteColorimetric', 'Perceptual', 'Saturation']);

function fixGraphics(ctx: PDFContext) {
  for (const d of allDicts(ctx)) {
    const type = nameOf(d.get(N('Type')));
    const sub = nameOf(d.get(N('Subtype')));
    // Graphics states: transfer functions and halftone origins are device-specific.
    if (type === 'ExtGState' || d.has(N('TR')) || d.has(N('TR2')) || d.has(N('HTP'))) {
      d.delete(N('TR'));
      d.delete(N('HTP'));
      const tr2 = d.get(N('TR2'));
      if (tr2 && nameOf(tr2) !== 'Default') d.delete(N('TR2'));
      const ri = d.get(N('RI'));
      if (ri && !RENDERING_INTENTS.has(nameOf(ri) ?? '')) d.set(N('RI'), N('RelativeColorimetric'));
    }
    if (sub === 'Image') {
      if (d.get(N('Interpolate')) === PDFBool.True) d.set(N('Interpolate'), PDFBool.False);
      d.delete(N('Alternates'));
      d.delete(N('OPI'));
      const intent = d.get(N('Intent'));
      if (intent && !RENDERING_INTENTS.has(nameOf(intent) ?? '')) d.delete(N('Intent'));
    }
    if (sub === 'Form') {
      d.delete(N('OPI'));
      d.delete(N('PS'));
      if (nameOf(d.get(N('Subtype2'))) === 'PS') d.delete(N('Subtype2'));
      // Reference XObjects point into other files.
      d.delete(N('Ref'));
    }
    // Font sets that must be complete when present; leaving them out is always allowed.
    if (type === 'FontDescriptor') {
      d.delete(N('CIDSet'));
      d.delete(N('CharSet'));
    }
    // PDF/A wants the mapping a TrueType CIDFont defaults to written out.
    if (type === 'Font' && sub === 'CIDFontType2' && !d.has(N('CIDToGIDMap'))) d.set(N('CIDToGIDMap'), N('Identity'));
  }
}

/** Re-encode LZW streams (forbidden) with Flate, and drop external stream data (/F). */
function fixStreams(ctx: PDFContext) {
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFStream)) continue;
    const d = obj.dict;
    for (const k of ['F', 'FFilter', 'FDecodeParms']) d.delete(N(k));
    const filter = d.lookup(N('Filter'));
    const filters = filter instanceof PDFArray ? filter.asArray().map((f) => nameOf(ctx.lookup(f))) : [nameOf(filter)];
    if (!filters.includes('LZWDecode') || !(obj instanceof PDFRawStream)) continue;
    // Images whose last filter is an image codec cannot be fully decoded here; decode up to it.
    if (filters.some((f) => f && /DCT|JPX|JBIG2|CCITT/.test(f))) continue;
    const data = streamBytes(obj);
    if (!data) continue;
    const out = ctx.flateStream(data, {});
    for (const [k, v] of d.entries()) {
      const key = k.decodeText();
      if (key !== 'Length' && key !== 'Filter' && key !== 'DecodeParms') out.dict.set(k, v);
    }
    out.dict.set(N('Filter'), N('FlateDecode'));
    ctx.assign(ref, out);
  }
}

/** Optional content configurations need a /Name and no /AS (automatic state changes). */
function fixOptionalContent(doc: PDFDocument) {
  const oc = doc.catalog.lookup(N('OCProperties'));
  if (!(oc instanceof PDFDict)) return;
  const configs: PDFDict[] = [];
  const d = oc.lookup(N('D'));
  if (d instanceof PDFDict) configs.push(d);
  const more = oc.lookup(N('Configs'));
  if (more instanceof PDFArray) for (const c of more.asArray()) {
    const v = doc.context.lookup(c);
    if (v instanceof PDFDict) configs.push(v);
  }
  const names = new Set<string>();
  configs.forEach((c, i) => {
    c.delete(N('AS'));
    const n = c.lookup(N('Name'));
    let text = n instanceof PDFString || n instanceof PDFHexString ? n.decodeText() : '';
    if (!text || names.has(text)) text = i === 0 ? 'Default' : `Configuration ${i + 1}`;
    names.add(text);
    c.set(N('Name'), PDFHexString.fromText(text));
  });
}

/**
 * XMP elsewhere than the catalog (pages, images, fonts) and catalog XMP with properties of
 * schemas it does not declare fail validation, and nothing needs them to show the pages:
 * they are dropped, and pdf-lib writes the catalog's packet afresh from the document
 * information. A packet that declares its own extension schemas (e-invoices: Factur-X,
 * ZUGFeRD) is kept and brought up to date instead.
 */
function fixMetadata(doc: PDFDocument) {
  for (const d of allDicts(doc.context)) if (d !== doc.catalog && d.has(N('Metadata')) && nameOf(d.get(N('Type'))) !== 'Catalog') d.delete(N('Metadata'));
  const xmp = doc.catalog.lookup(N('Metadata'));
  const text = xmp instanceof PDFStream ? new TextDecoder().decode(streamBytes(xmp) ?? new Uint8Array()) : '';
  if (!/pdfaExtension:schemas/.test(text)) doc.catalog.delete(N('Metadata'));
}

function fixCatalog(doc: PDFDocument) {
  const cat = doc.catalog;
  cat.delete(N('AA'));
  // Entries for features PDF/A leaves out or that refer outside the file.
  for (const k of ['Requirements', 'Collection', 'NeedsRendering', 'Threads', 'SpiderInfo']) cat.delete(N(k));
  for (const page of doc.getPages()) {
    page.node.delete(N('PresSteps'));
    page.node.delete(N('Trans'));
  }
}

// ---------------------------------------------------------------- attachments (PDF/A-3)

/** PDF/A-3: each embedded file is an associated file of the document, with a MIME type and dates. */
function declareAssociatedFiles(doc: PDFDocument): number {
  const ctx = doc.context;
  const specs: PDFObject[] = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || nameOf(obj.get(N('Type'))) !== 'Filespec') continue;
    const ef = obj.lookup(N('EF'));
    if (!(ef instanceof PDFDict)) continue;
    if (!obj.has(N('AFRelationship'))) obj.set(N('AFRelationship'), N('Unspecified'));
    const f = obj.lookup(N('F'));
    const uf = obj.lookup(N('UF'));
    const fileName = (uf instanceof PDFString || uf instanceof PDFHexString ? uf : f instanceof PDFString || f instanceof PDFHexString ? f : undefined)?.decodeText() ?? 'attachment';
    if (!uf) obj.set(N('UF'), PDFHexString.fromText(fileName));
    if (!f) obj.set(N('F'), PDFString.of(fileName.replace(/[^\x20-\x7e]/g, '_')));
    for (const [, s] of ef.entries()) {
      const stream = s instanceof PDFRef ? ctx.lookup(s) : s;
      if (!(stream instanceof PDFStream)) continue;
      if (!stream.dict.has(N('Subtype'))) stream.dict.set(N('Subtype'), N(mimeOf(fileName).replace('/', '#2F')));
      let params = stream.dict.lookup(N('Params'));
      if (!(params instanceof PDFDict)) {
        params = ctx.obj({});
        stream.dict.set(N('Params'), params);
      }
      if (!(params as PDFDict).has(N('ModDate'))) (params as PDFDict).set(N('ModDate'), PDFString.fromDate(new Date()));
    }
    specs.push(ref);
  }
  if (specs.length) {
    const af = doc.catalog.lookup(N('AF'));
    const list = af instanceof PDFArray ? af.asArray() : [];
    for (const s of specs) if (!list.includes(s)) list.push(s);
    doc.catalog.set(N('AF'), ctx.obj(list));
  }
  return specs.length;
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf', xml: 'text/xml', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
function mimeOf(fileName: string): string {
  return MIME[/\.([^.]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

// ---------------------------------------------------------------- document information

/**
 * The document information dictionary as text strings and valid dates only: pdf-lib mirrors
 * it into the XMP and fails on values of other types or dates it cannot read; PDF/A wants
 * the two to agree. An unreadable creation date is dropped, the modification date is now.
 */
function normalizeInfo(doc: PDFDocument) {
  const ref = doc.context.trailerInfo.Info;
  const info = ref ? doc.context.lookup(ref) : undefined;
  if (!(info instanceof PDFDict)) return;
  for (const [k, v] of info.entries()) {
    const key = k.decodeText();
    const val = v instanceof PDFRef ? doc.context.lookup(v) : v;
    if (key === 'Trapped') {
      if (!(val instanceof PDFName)) info.delete(k);
      continue;
    }
    if (!(val instanceof PDFString || val instanceof PDFHexString)) info.delete(k);
    else if (v !== val) info.set(k, val);
  }
  try {
    doc.getCreationDate();
  } catch {
    info.delete(N('CreationDate'));
  }
  doc.setModificationDate(new Date());
}

// ---------------------------------------------------------------- the whole document

/**
 * Convert a loaded (decrypted) document in place. Save it with savePdfA. `codec` decodes
 * CMYK images in formats read only by the browser (JPEG); without it they are reported.
 */
export async function convertToPdfA(doc: PDFDocument, level: PdfALevel = '2B', codec?: ImageCodec): Promise<PdfAReport> {
  await doc.flush();
  const ctx = doc.context;
  const report: PdfAReport = {
    level, fontsEmbedded: [], missingGlyphs: 0, scriptsRemoved: 0, actionsRemoved: 0, annotationsRemoved: 0,
    attachmentsRemoved: 0, attachmentsKept: 0, cmykConverted: 0, problems: [],
  };
  const s = sanitizeDocument(doc, { scripts: true, attachments: level !== '3B' });
  report.scriptsRemoved = s.scripts;
  report.attachmentsRemoved = s.attachments;
  report.actionsRemoved = removeActions(doc);
  fixForm(doc);
  dropBrokenAppearances(doc);
  report.annotationsRemoved = fixAnnotations(doc, level);
  // What saveDoc adds to forms (fonts in /DR) has to be in place before fonts are embedded.
  fillFormResources(doc);
  fixCatalog(doc);
  fixMetadata(doc);
  fixOptionalContent(doc);
  fixGraphics(ctx);
  fixStreams(ctx);
  const cmyk = await convertDeviceCmyk(doc, codec);
  report.cmykConverted = cmyk.converted;
  if (cmyk.images) report.problems.push({ kind: 'cmykImage', count: cmyk.images });
  if (cmyk.other) report.problems.push({ kind: 'cmykOther', count: cmyk.other });
  cutLostPageRefs(doc);
  pruneUnreachable(doc);
  const fonts = await embedMissingFonts(doc);
  report.fontsEmbedded = fonts.embedded;
  report.missingGlyphs = fonts.missingGlyphs;
  for (const f of fonts.failed) report.problems.push({ kind: 'font', name: f.name });
  if (level === '3B') report.attachmentsKept = declareAssociatedFiles(doc);
  normalizeInfo(doc);
  doc.convertToPDFA({ conformance: level });
  return report;
}

/** Save a converted document: no encryption, a fresh modification date, unreachable objects left out. */
export async function savePdfA(doc: PDFDocument): Promise<Uint8Array> {
  await doc.flush();
  doc.setModificationDate(new Date());
  doc.setProducer('PDF-Xploder');
  delete (doc.context.trailerInfo as { Encrypt?: unknown }).Encrypt;
  pruneUnreachable(doc);
  return doc.save({ useObjectStreams: true });
}

/** Fonts still not embedded after conversion (for tests and the report). */
export function unembeddedFonts(doc: PDFDocument): string[] {
  return fontDicts(doc).filter(([, f]) => isUnembedded(f)).map(([, f]) => f.lookup(N('BaseFont'))?.toString().slice(1) ?? '?');
}
