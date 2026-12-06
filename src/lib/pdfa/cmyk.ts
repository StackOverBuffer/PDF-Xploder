/**
 * PDF/A with an sRGB output intent may not use device CMYK colours (ISO 19005-2, 6.2.4.3):
 * without a CMYK profile there is no telling what they look like. Turn them into RGB:
 * colour operators in page content, forms, patterns and appearances; spot colours whose
 * fallback is CMYK; gradients; unfiltered and Flate-compressed 8-bit images. JPEG images
 * in CMYK and other forms are counted, not changed.
 */
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  type PDFContext,
  type PDFDocument,
  type PDFObject,
} from '@cantoo/pdf-lib';
import { isName, name, parseContent, writeContent, type Op, type Operand } from '../content/syntax';
import { isolatedImagePdf, readImage, streamBytes, type ImageCodec, type ImageSource } from '../optimize';

const N = (k: string) => PDFName.of(k);
const nameOf = (o: PDFObject | undefined) => (o instanceof PDFName ? o.decodeText() : undefined);
const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : undefined);
const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** The naive conversion (what viewers do without a profile). */
export function cmykToRgb(c: number, m: number, y: number, k: number): [number, number, number] {
  const w = 1 - clamp(k);
  return [(1 - clamp(c)) * w, (1 - clamp(m)) * w, (1 - clamp(y)) * w];
}

const round = (v: number) => Math.round(v * 10000) / 10000;
const rgbArgs = (a: number[]) => cmykToRgb(a[0], a[1], a[2], a[3]).map(round);

const isCmykName = (n: string) => n === 'DeviceCMYK' || n === 'CMYK';

export interface CmykReport {
  /** Places changed (content streams, colour spaces, gradients, images). */
  converted: number;
  /** CMYK images left as they are (JPEG and other formats). */
  images: number;
  /** Other CMYK uses left as they are (sampled spot colour functions…). */
  other: number;
}

// ---------------------------------------------------------------- content streams

/** Rewrite the CMYK operators of a content stream; `cmykResource` tells whether a /cs operand is device CMYK. */
export function cmykOps(ops: Op[], cmykResource: (n: string) => boolean): Op[] | undefined {
  let fillCmyk = false;
  let strokeCmyk = false;
  const stack: [boolean, boolean][] = [];
  let changed = false;
  const nums = (a: Operand[]) => a.length === 4 && a.every((x) => typeof x === 'number');
  const out = ops.map((op): Op => {
    const a = op.args;
    switch (op.op) {
      case 'q':
        stack.push([fillCmyk, strokeCmyk]);
        return op;
      case 'Q':
        [fillCmyk, strokeCmyk] = stack.pop() ?? [fillCmyk, strokeCmyk];
        return op;
      case 'k':
      case 'K':
        if (op.op === 'k') fillCmyk = false;
        else strokeCmyk = false;
        if (!nums(a)) return op;
        changed = true;
        return { op: op.op === 'k' ? 'rg' : 'RG', args: rgbArgs(a as number[]) };
      case 'cs':
      case 'CS': {
        const n = a[0];
        const cmyk = !!n && isName(n) && (isCmykName(n.v) || cmykResource(n.v));
        if (op.op === 'cs') fillCmyk = cmyk;
        else strokeCmyk = cmyk;
        if (!cmyk) return op;
        changed = true;
        return { op: op.op, args: [name('DeviceRGB')] };
      }
      case 'g': case 'rg': case 'G': case 'RG':
        if (op.op === op.op.toLowerCase()) fillCmyk = false;
        else strokeCmyk = false;
        return op;
      case 'sc': case 'scn': case 'SC': case 'SCN': {
        const on = op.op === op.op.toLowerCase() ? fillCmyk : strokeCmyk;
        if (!on || !nums(a)) return op;
        return { op: op.op, args: rgbArgs(a as number[]) };
      }
      case 'BI': {
        const inl = op.inline;
        const cs = inl && (inl.dict.get('CS') ?? inl.dict.get('ColorSpace'));
        if (!inl || !cs || !isName(cs) || !isCmykName(cs.v)) return op;
        const bpc = inl.dict.get('BPC') ?? inl.dict.get('BitsPerComponent');
        const filtered = inl.dict.get('F') ?? inl.dict.get('Filter');
        if (bpc !== 8 || filtered !== undefined || (inl.dict.get('D') ?? inl.dict.get('Decode')) !== undefined) return op;
        const dict = new Map(inl.dict);
        dict.delete('ColorSpace');
        dict.set('CS', name('RGB'));
        changed = true;
        return { op: 'BI', args: [], inline: { dict, data: cmykPixelsToRgb(inl.data) } };
      }
      default:
        return op;
    }
  });
  return changed ? out : undefined;
}

function cmykPixelsToRgb(data: Uint8Array): Uint8Array {
  const n = Math.floor(data.length / 4);
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const w = 255 - data[i * 4 + 3];
    out[i * 3] = Math.round(((255 - data[i * 4]) * w) / 255);
    out[i * 3 + 1] = Math.round(((255 - data[i * 4 + 1]) * w) / 255);
    out[i * 3 + 2] = Math.round(((255 - data[i * 4 + 2]) * w) / 255);
  }
  return out;
}

// ---------------------------------------------------------------- colour spaces and functions

/** The CMYK → RGB step for a PostScript calculator function: c m y k → r g b. */
const PS_CMYK_TO_RGB = ' 1 exch sub 4 1 roll 1 exch sub 3 index mul 3 1 roll 1 exch sub 3 index mul 3 1 roll 1 exch sub 3 index mul 4 1 roll 3 -1 roll pop';

/** A function that gives RGB where `fn` gives CMYK, or undefined (sampled functions). */
function rgbFunction(fn: PDFObject | undefined, ctx: PDFContext, depth = 0): PDFObject | undefined {
  const f = fn instanceof PDFRef ? ctx.lookup(fn) : fn;
  if (depth > 8) return undefined;
  if (f instanceof PDFStream) {
    if (num(f.dict.lookup(N('FunctionType'))) !== 4) return undefined;
    const code = streamBytes(f);
    if (!code) return undefined;
    const text = new TextDecoder('latin1').decode(code);
    const end = text.lastIndexOf('}');
    if (end < 0) return undefined;
    const program = `${text.slice(0, end)}${PS_CMYK_TO_RGB} }`;
    const out = ctx.stream(new TextEncoder().encode(program), {});
    for (const [k, v] of f.dict.entries()) {
      const key = k.decodeText();
      if (key !== 'Length' && key !== 'Filter' && key !== 'DecodeParms' && key !== 'Range') out.dict.set(k, v);
    }
    out.dict.set(N('Range'), ctx.obj([0, 1, 0, 1, 0, 1]));
    return ctx.register(out);
  }
  if (!(f instanceof PDFDict)) return undefined;
  const type = num(f.lookup(N('FunctionType')));
  const arr = (o: PDFObject | undefined) => (o instanceof PDFArray ? o.asArray().map((x) => num(ctx.lookup(x)) ?? 0) : undefined);
  if (type === 2) {
    const c0 = arr(f.lookup(N('C0'))) ?? [0, 0, 0, 0];
    const c1 = arr(f.lookup(N('C1'))) ?? [1, 1, 1, 1];
    if (c0.length !== 4 || c1.length !== 4) return undefined;
    // Exact for linear ramps where at most one of C, M, Y, K changes with K fixed; close otherwise.
    const out = f.clone(ctx);
    out.set(N('C0'), ctx.obj(rgbArgs(c0)));
    out.set(N('C1'), ctx.obj(rgbArgs(c1)));
    out.delete(N('Range'));
    return out;
  }
  if (type === 3) {
    const parts = f.lookup(N('Functions'));
    if (!(parts instanceof PDFArray)) return undefined;
    const converted = parts.asArray().map((p) => rgbFunction(p, ctx, depth + 1));
    if (converted.some((c) => !c)) return undefined;
    const out = f.clone(ctx);
    out.set(N('Functions'), ctx.obj(converted as PDFObject[]));
    out.delete(N('Range'));
    return out;
  }
  return undefined;
}

/**
 * A Separation or DeviceN colour space with a CMYK fallback: the fallback becomes RGB.
 * Returns true when changed, false when it has a CMYK fallback that could not be changed.
 */
function fixSpotSpace(arr: PDFArray, ctx: PDFContext): boolean | undefined {
  const kind = nameOf(ctx.lookup(arr.get(0)));
  if (kind !== 'Separation' && kind !== 'DeviceN') return undefined;
  const alt = ctx.lookup(arr.get(2));
  if (!(alt instanceof PDFName) || !isCmykName(alt.decodeText())) return undefined;
  const fn = rgbFunction(arr.get(3), ctx);
  if (!fn) return false;
  arr.set(2, N('DeviceRGB'));
  arr.set(3, fn);
  return true;
}

function fixShading(d: PDFDict, ctx: PDFContext): boolean | undefined {
  const cs = d.lookup(N('ColorSpace'));
  if (!(cs instanceof PDFName) || !isCmykName(cs.decodeText())) return undefined;
  const type = num(d.lookup(N('ShadingType')));
  if (type === undefined || type > 3) return false;
  const fn = d.get(N('Function'));
  const fns = fn instanceof PDFArray ? fn.asArray() : undefined;
  if (fns) return false; // one function per component
  const converted = rgbFunction(fn, ctx);
  if (!converted) return false;
  d.set(N('Function'), converted);
  d.set(N('ColorSpace'), N('DeviceRGB'));
  const bg = d.lookup(N('Background'));
  if (bg instanceof PDFArray && bg.size() === 4) d.set(N('Background'), ctx.obj(rgbArgs(bg.asArray().map((x) => num(ctx.lookup(x)) ?? 0))));
  return true;
}

// ---------------------------------------------------------------- the whole document

function* dictsOf(ctx: PDFContext): Generator<PDFDict> {
  const seen = new Set<PDFObject>();
  const stack: PDFObject[] = [];
  for (const [, obj] of ctx.enumerateIndirectObjects()) stack.push(obj);
  while (stack.length) {
    const o = stack.pop()!;
    if (seen.has(o)) continue;
    seen.add(o);
    if (o instanceof PDFStream) stack.push(o.dict);
    else if (o instanceof PDFDict) {
      yield o;
      for (const [, v] of o.entries()) if (!(v instanceof PDFRef)) stack.push(v);
    } else if (o instanceof PDFArray) for (const v of o.asArray()) if (!(v instanceof PDFRef)) stack.push(v);
  }
}

function* arraysOf(ctx: PDFContext): Generator<PDFArray> {
  const seen = new Set<PDFObject>();
  const stack: PDFObject[] = [];
  for (const [, obj] of ctx.enumerateIndirectObjects()) stack.push(obj);
  while (stack.length) {
    const o = stack.pop()!;
    if (seen.has(o)) continue;
    seen.add(o);
    if (o instanceof PDFStream) stack.push(o.dict);
    else if (o instanceof PDFDict) for (const [, v] of o.entries()) stack.push(v instanceof PDFRef ? ctx.lookup(v) ?? v : v);
    else if (o instanceof PDFArray) {
      yield o;
      for (const v of o.asArray()) if (!(v instanceof PDFRef)) stack.push(v);
    }
  }
}

function resourceIsCmyk(resources: PDFObject | undefined, ctx: PDFContext): (n: string) => boolean {
  const r = resources instanceof PDFRef ? ctx.lookup(resources) : resources;
  const spaces = r instanceof PDFDict ? r.lookup(N('ColorSpace')) : undefined;
  return (n) => {
    if (!(spaces instanceof PDFDict)) return false;
    const v = spaces.lookup(N(n));
    return v instanceof PDFName && isCmykName(v.decodeText());
  };
}

function rewriteContent(bytes: Uint8Array, resources: PDFObject | undefined, ctx: PDFContext): Uint8Array | undefined {
  let ops: Op[];
  try {
    ops = parseContent(bytes);
  } catch {
    return undefined;
  }
  const out = cmykOps(ops, resourceIsCmyk(resources, ctx));
  return out ? writeContent(out) : undefined;
}

function replaceStreamData(ctx: PDFContext, ref: PDFRef, old: PDFStream, data: Uint8Array, extra: Record<string, PDFObject> = {}) {
  const out = ctx.flateStream(data, {});
  for (const [k, v] of old.dict.entries()) {
    const key = k.decodeText();
    if (key !== 'Length' && key !== 'Filter' && key !== 'DecodeParms') out.dict.set(k, v);
  }
  for (const [k, v] of Object.entries(extra)) out.dict.set(N(k), v);
  out.dict.set(N('Filter'), N('FlateDecode'));
  ctx.assign(ref, out);
}

/** An 8-bit device CMYK image stored without an image codec: as RGB, or false. */
function fixImage(ctx: PDFContext, ref: PDFRef, s: PDFRawStream): boolean {
  const filter = s.dict.lookup(N('Filter'));
  const filters = filter instanceof PDFArray ? filter.asArray().map((f) => nameOf(ctx.lookup(f))) : filter ? [nameOf(filter)] : [];
  if (filters.some((f) => !f || !/^(FlateDecode|Fl|LZWDecode|LZW|ASCII85Decode|A85|ASCIIHexDecode|AHx|RunLengthDecode|RL)$/.test(f))) return false;
  if (num(s.dict.lookup(N('BitsPerComponent'))) !== 8 || s.dict.has(N('Decode'))) return false;
  const data = streamBytes(s);
  const w = num(s.dict.lookup(N('Width'))) ?? 0;
  const h = num(s.dict.lookup(N('Height'))) ?? 0;
  if (!data || data.length < w * h * 4) return false;
  replaceStreamData(ctx, ref, s, cmykPixelsToRgb(data.subarray(0, w * h * 4)), { ColorSpace: N('DeviceRGB') });
  return true;
}

const IMAGE_KEYS_TO_DROP = ['Filter', 'DecodeParms', 'Length', 'Decode', 'BitsPerComponent', 'ColorSpace', 'Width', 'Height'];

/** Any other CMYK image (JPEG…), decoded by the codec (pdf.js in the browser) and stored as an RGB JPEG. */
async function fixImageWithCodec(ctx: PDFContext, ref: PDFRef, s: PDFRawStream, codec: ImageCodec): Promise<boolean> {
  if (!codec.decodeRgb) return false;
  const read = readImage(s);
  const src: ImageSource | undefined = read ? read.src : await isolatedImagePdf(s).catch(() => undefined);
  if (!src) return false;
  const { width, height } = src;
  const rgb = 'rgb' in src ? src.rgb : await codec.decodeRgb(src, width, height).catch(() => null);
  if (!rgb || rgb.length < width * height * 3) return false;
  const jpeg = await codec.encodeJpeg({ rgb, width, height }, width, height, 0.92).catch(() => null);
  if (!jpeg) return false;
  const out = s.dict.clone(ctx);
  for (const k of IMAGE_KEYS_TO_DROP) out.delete(N(k));
  out.set(N('Width'), PDFNumber.of(width));
  out.set(N('Height'), PDFNumber.of(height));
  out.set(N('BitsPerComponent'), PDFNumber.of(8));
  out.set(N('ColorSpace'), N('DeviceRGB'));
  out.set(N('Filter'), N('DCTDecode'));
  ctx.assign(ref, PDFRawStream.of(out, jpeg));
  return true;
}

/**
 * Turn the document's device CMYK colours into RGB, in place. Images in formats read
 * here (8-bit, no image codec) are converted directly, others only with a `codec`.
 */
export async function convertDeviceCmyk(doc: PDFDocument, codec?: ImageCodec): Promise<CmykReport> {
  const ctx = doc.context;
  const report: CmykReport = { converted: 0, images: 0, other: 0 };

  for (const page of doc.getPages()) {
    const c = page.node.Contents();
    const list = c instanceof PDFArray ? c.asArray().map((r) => ctx.lookup(r)) : [c];
    const parts: Uint8Array[] = [];
    let ok = true;
    for (const s of list) {
      if (!(s instanceof PDFStream)) continue;
      const b = streamBytes(s);
      if (!b) ok = false;
      else parts.push(b, new Uint8Array([10]));
    }
    if (!ok || !parts.length) continue;
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length;
    }
    const res = page.node.getInheritableAttribute(N('Resources'));
    const out = rewriteContent(all, res, ctx);
    if (!out) continue;
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(out)));
    report.converted++;
  }

  for (const [ref, obj] of [...ctx.enumerateIndirectObjects()]) {
    if (!(obj instanceof PDFStream)) continue;
    const sub = obj.dict.lookup(N('Subtype'));
    if (sub === N('Image')) {
      const cs = obj.dict.lookup(N('ColorSpace'));
      if (!(cs instanceof PDFName) || !isCmykName(cs.decodeText())) continue;
      if (obj instanceof PDFRawStream && (fixImage(ctx, ref, obj) || (codec && (await fixImageWithCodec(ctx, ref, obj, codec).catch(() => false))))) report.converted++;
      else report.images++;
      continue;
    }
    if (sub !== N('Form') && num(obj.dict.lookup(N('PatternType'))) !== 1) continue;
    const bytes = streamBytes(obj);
    if (!bytes) continue;
    const out = rewriteContent(bytes, obj.dict.get(N('Resources')), ctx);
    if (!out) continue;
    replaceStreamData(ctx, ref, obj, out);
    report.converted++;
  }

  // Colour space resources that are device CMYK by another name, spot colours, gradients.
  for (const d of dictsOf(ctx)) {
    if (d.has(N('ShadingType'))) {
      const r = fixShading(d, ctx);
      if (r === true) report.converted++;
      else if (r === false) report.other++;
    }
  }
  for (const d of dictsOf(ctx)) {
    const spaces = d.lookup(N('ColorSpace'));
    if (!(spaces instanceof PDFDict) || d.has(N('ShadingType')) || d.has(N('Subtype'))) continue;
    for (const [k, v] of spaces.entries()) {
      const val = v instanceof PDFRef ? ctx.lookup(v) : v;
      if (val instanceof PDFName && isCmykName(val.decodeText())) {
        spaces.set(k, N('DeviceRGB'));
        report.converted++;
      }
    }
  }
  for (const arr of arraysOf(ctx)) {
    const r = arr.size() >= 4 ? fixSpotSpace(arr, ctx) : undefined;
    if (r === true) report.converted++;
    else if (r === false) report.other++;
  }
  return report;
}
