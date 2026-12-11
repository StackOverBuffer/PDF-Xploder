/**
 * File › Repair: rebuild a damaged file from the objects it still holds.
 *
 * A PDF ends with an index (the cross-reference table or stream) that says where each
 * object starts. When a file is cut off, edited by a tool that miscounted, or sent through
 * a text-mode transfer, that index points to the wrong places, or the trailer that names
 * the document catalog is gone. Viewers then guess, and editors give up.
 *
 * Repair does not trust the index. It reads the file front to back, collecting every
 * object it can parse (the last copy of an object wins, as with incremental updates),
 * unpacks compressed object streams, fixes stream lengths, finds the catalog and pages
 * (rebuilding them if they are missing), and writes everything into a new file with a
 * fresh index. The report says what was wrong and what was recovered.
 *
 * Objects are copied as parsed, not decoded: strings and streams of an encrypted file stay
 * encrypted with their original object numbers, so the repaired file opens with the same
 * passwords.
 */
import {
  decodePDFRawStream,
  PDFArray,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHeader,
  PDFName,
  PDFNumber,
  PDFObjectParser,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFWriter,
  type PDFObject,
} from '@cantoo/pdf-lib';
import { repairPageTree } from './pageTree';
import { tf, tr } from './i18n';

export interface RepairReport {
  /** Something in the file's structure was wrong (otherwise the file needs no repair). */
  damaged: boolean;
  /** Bytes of junk before the %PDF header (mail and web servers sometimes add some). */
  junkBeforeHeader: number;
  /** No %PDF header at all. */
  headerMissing: boolean;
  /** The index is missing, unreadable or points to the wrong places. */
  xrefBroken: boolean;
  /** Index entries that pointed to the wrong place (0 when the index could not be read at all). */
  xrefEntriesWrong: number;
  /** No trailer (and no cross-reference stream) names the document catalog. */
  trailerMissing: boolean;
  /** The file ends early: no %%EOF marker at its end. */
  truncated: boolean;
  /** Objects in the repaired file. */
  objects: number;
  /** Of those, objects unpacked from compressed object streams. */
  fromObjectStreams: number;
  /** Streams whose /Length was wrong. */
  streamLengthsFixed: number;
  /** Streams cut off by the end of the file (kept with the data that is there). */
  truncatedStreams: number;
  /** Objects that could not be read at all and were left out. */
  objectsLost: number;
  /** References to objects that are not in the file (viewers read them as empty). */
  missingObjects: number;
  /** The document catalog was missing and has been rebuilt. */
  catalogRebuilt: boolean;
  /** The page tree was broken and has been rebuilt from the pages found. */
  pageTreeRebuilt: boolean;
  /** Pages in the repaired file (0 when an encrypted file needed no repair and was not counted). */
  pages: number;
}

const N = (s: string) => PDFName.of(s);
const MAX_OBJECT_NUMBER = 8_388_607; // Acrobat's limit; larger numbers are junk.

/** One-byte-per-char view of the file, for searching keywords by index. */
function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

/** A parser over `bytes`, with access to its position and its dict parser. */
type Parser = PDFObjectParser & { bytes: { offset(): number }; parseDict(): PDFDict; skipWhitespaceAndComments(): void };
const parserFor = (bytes: Uint8Array, ctx: PDFContext) => PDFObjectParser.forBytes(bytes, ctx) as unknown as Parser;

const isWhite = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;

interface Found {
  obj: PDFObject;
  gen: number;
  /** Where it was found: its file offset, a fraction more for objects inside an object stream. */
  pos: number;
  compressed?: boolean;
  /** A stream cut off by the end of the file. */
  truncated?: boolean;
}

/** The object header pattern: "12 0 obj", not preceded by a digit or letter. */
const HEADER = /(?<![\w.+-])(\d{1,10})[\0\t\n\f\r ]+(\d{1,5})[\0\t\n\f\r ]+obj(?![\w])/g;

/**
 * Parse the object at `start` (just after its "n g obj"). Returns the object and where it
 * ends, or a stream rescued from a cut-off file, or null for an unreadable object.
 */
function parseAt(
  bytes: Uint8Array,
  text: string,
  start: number,
  ctx: PDFContext,
): { obj: PDFObject; end: number; truncated?: boolean } | null {
  try {
    const p = parserFor(bytes.subarray(start), ctx);
    const obj = p.parseObject();
    return { obj, end: start + p.bytes.offset() };
  } catch {
    /* fall through to the rescue below */
  }
  // A stream whose end is missing (the file is cut off, or "endstream" was damaged):
  // keep its dictionary and the data up to the next object, or the end of the file.
  try {
    const p = parserFor(bytes.subarray(start), ctx);
    p.skipWhitespaceAndComments();
    const dict = p.parseDict();
    const at = start + p.bytes.offset();
    const m = /^[\0\t\n\f\r ]*stream(\r\n|\r|\n)?/.exec(text.slice(at, at + 64));
    if (!m) return { obj: dict, end: at };
    const dataStart = at + m[0].length;
    HEADER.lastIndex = dataStart;
    const next = HEADER.exec(text);
    let dataEnd = next ? next.index : bytes.length;
    const endobj = text.lastIndexOf('endobj', dataEnd);
    if (endobj > dataStart) dataEnd = endobj;
    const endstream = text.lastIndexOf('endstream', dataEnd);
    if (endstream > dataStart) dataEnd = endstream;
    while (dataEnd > dataStart && isWhite(bytes[dataEnd - 1])) dataEnd--;
    return { obj: PDFRawStream.of(dict, bytes.slice(dataStart, dataEnd)), end: dataEnd, truncated: true };
  } catch {
    return null;
  }
}

interface XrefCheck {
  broken: boolean;
  wrong: number;
}

/**
 * Does the file's own index hold up? Follows startxref and every /Prev, checking that each
 * in-use entry points to the object it names. Offsets count from the %PDF header.
 */
function checkXref(bytes: Uint8Array, text: string, base: number, ctx: PDFContext): XrefCheck {
  const sx = text.lastIndexOf('startxref');
  if (sx < 0) return { broken: true, wrong: 0 };
  let offset = Number(/^startxref[\0\t\n\f\r ]+(\d+)/.exec(text.slice(sx, sx + 40))?.[1] ?? NaN);
  let wrong = 0;
  let broken = false;
  const seen = new Set<number>();
  const objectAt = (num: number, off: number) => {
    const at = base + off;
    HEADER.lastIndex = at;
    const m = HEADER.exec(text);
    // Allow leading whitespace before the header, as many writers do.
    return !!m && Number(m[1]) === num && /^[\0\t\n\f\r ]*$/.test(text.slice(at, m.index));
  };
  for (let section = 0; Number.isFinite(offset) && section < 64; section++) {
    if (seen.has(offset) || offset < 0 || base + offset >= bytes.length) return { broken: true, wrong };
    seen.add(offset);
    const at = base + offset;
    let trailer: PDFDict | undefined;
    if (text.startsWith('xref', at)) {
      // A classic table: subsections of "first count", then 20-byte entries.
      const tIdx = text.indexOf('trailer', at);
      const table = text.slice(at + 4, tIdx < 0 ? undefined : tIdx);
      const tokens = table.trim().split(/[\0\t\n\f\r ]+/);
      for (let i = 0; i + 1 < tokens.length; ) {
        const first = Number(tokens[i]);
        const count = Number(tokens[i + 1]);
        i += 2;
        if (!Number.isInteger(first) || !Number.isInteger(count)) return { broken: true, wrong };
        for (let k = 0; k < count; k++, i += 3) {
          if (i + 2 >= tokens.length) return { broken: true, wrong };
          if (tokens[i + 2] === 'n' && !objectAt(first + k, Number(tokens[i]))) {
            wrong++;
            broken = true;
          }
        }
      }
      if (tIdx < 0) return { broken: true, wrong };
      try {
        const p = parserFor(bytes.subarray(tIdx + 7), ctx);
        p.skipWhitespaceAndComments();
        trailer = p.parseDict();
      } catch {
        return { broken: true, wrong };
      }
    } else {
      // A cross-reference stream.
      HEADER.lastIndex = at;
      const m = HEADER.exec(text);
      if (!m || !/^[\0\t\n\f\r ]*$/.test(text.slice(at, m.index))) return { broken: true, wrong };
      const parsed = parseAt(bytes, text, m.index + m[0].length, ctx);
      const stream = parsed?.obj;
      if (!(stream instanceof PDFRawStream) || stream.dict.get(N('Type')) !== N('XRef') || parsed?.truncated) return { broken: true, wrong };
      const entries = xrefStreamEntries(stream);
      if (!entries) return { broken: true, wrong };
      for (const [num, type, field] of entries) {
        if (type === 1 && !objectAt(num, field)) {
          wrong++;
          broken = true;
        }
      }
      trailer = stream.dict;
    }
    const prev = trailer.get(N('Prev'));
    const hybrid = trailer.get(N('XRefStm'));
    if (hybrid instanceof PDFNumber && !seen.has(hybrid.asNumber())) {
      const sub = checkXrefStreamAt(bytes, text, base, hybrid.asNumber(), ctx, objectAt);
      if (sub < 0) return { broken: true, wrong };
      wrong += sub;
      if (sub) broken = true;
    }
    offset = prev instanceof PDFNumber ? prev.asNumber() : NaN;
  }
  return { broken, wrong };
}

/** The wrong entries of a hybrid file's cross-reference stream, or -1 if it is unreadable. */
function checkXrefStreamAt(
  bytes: Uint8Array,
  text: string,
  base: number,
  offset: number,
  ctx: PDFContext,
  objectAt: (num: number, off: number) => boolean,
): number {
  HEADER.lastIndex = base + offset;
  const m = HEADER.exec(text);
  if (!m || m.index - base - offset > 16) return -1;
  const stream = parseAt(bytes, text, m.index + m[0].length, ctx)?.obj;
  if (!(stream instanceof PDFRawStream)) return -1;
  const entries = xrefStreamEntries(stream);
  if (!entries) return -1;
  return entries.filter(([num, type, field]) => type === 1 && !objectAt(num, field)).length;
}

/** The entries of a cross-reference stream: [object number, type, field 2], or null if unreadable. */
function xrefStreamEntries(stream: PDFRawStream): [number, number, number][] | null {
  try {
    const w = stream.dict.lookup(N('W'));
    if (!(w instanceof PDFArray) || w.size() !== 3) return null;
    const widths = w.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : -1));
    if (widths.some((n) => n < 0 || n > 8)) return null;
    const size = stream.dict.lookup(N('Size'));
    const index = stream.dict.lookup(N('Index'));
    const ranges = index instanceof PDFArray ? index.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN)) : [0, size instanceof PDFNumber ? size.asNumber() : 0];
    const data = decodePDFRawStream(stream).decode();
    const rowLen = widths[0] + widths[1] + widths[2];
    if (!rowLen) return null;
    const out: [number, number, number][] = [];
    let p = 0;
    const field = (width: number, dflt: number) => {
      if (!width) return dflt;
      let v = 0;
      for (let k = 0; k < width; k++) v = v * 256 + data[p++];
      return v;
    };
    for (let r = 0; r + 1 < ranges.length; r += 2) {
      const [first, count] = [ranges[r], ranges[r + 1]];
      if (!Number.isInteger(first) || !Number.isInteger(count)) return null;
      for (let k = 0; k < count; k++) {
        if (p + rowLen > data.length) return null;
        const type = field(widths[0], 1);
        const f2 = field(widths[1], 0);
        field(widths[2], 0);
        out.push([first + k, type, f2]);
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** The objects packed into an object stream, or null if it cannot be unpacked. */
function unpackObjectStream(stream: PDFRawStream, ctx: PDFContext): { num: number; obj: PDFObject | null }[] | null {
  let data: Uint8Array;
  try {
    data = decodePDFRawStream(stream).decode();
  } catch {
    return null;
  }
  const n = stream.dict.lookup(N('N'));
  const first = stream.dict.lookup(N('First'));
  if (!(n instanceof PDFNumber) || !(first instanceof PDFNumber)) return null;
  const head = latin1(data.subarray(0, first.asNumber())).trim().split(/[\0\t\n\f\r ]+/).map(Number);
  const out: { num: number; obj: PDFObject | null }[] = [];
  for (let i = 0; i < n.asNumber() && 2 * i + 1 < head.length; i++) {
    const [num, off] = [head[2 * i], head[2 * i + 1]];
    if (!Number.isInteger(num) || !Number.isInteger(off) || num <= 0) continue;
    let obj: PDFObject | null = null;
    try {
      obj = parserFor(data.subarray(first.asNumber() + off), ctx).parseObject();
    } catch {
      /* unreadable: reported as lost */
    }
    out.push({ num, obj });
  }
  return out;
}

const typeOf = (o: PDFObject | undefined) => (o instanceof PDFDict ? o.get(N('Type')) : o instanceof PDFStream ? o.dict.get(N('Type')) : undefined);

/** Every reference inside `obj` (dictionary values, array items, stream dictionaries). */
function refsIn(obj: PDFObject, out: PDFRef[], depth = 0) {
  if (depth > 64) return;
  if (obj instanceof PDFRef) out.push(obj);
  else if (obj instanceof PDFArray) for (const v of obj.asArray()) refsIn(v, out, depth + 1);
  else if (obj instanceof PDFDict) for (const [, v] of obj.entries()) refsIn(v, out, depth + 1);
  else if (obj instanceof PDFStream) refsIn(obj.dict, out, depth + 1);
}

/**
 * Rebuild `bytes` from the objects it holds. Throws if no page can be recovered.
 * The repaired file is returned even when the report finds no damage.
 */
export async function repairPdf(bytes: Uint8Array): Promise<{ bytes: Uint8Array; report: RepairReport }> {
  const text = latin1(bytes);
  const ctx = PDFContext.create();
  const report: RepairReport = {
    damaged: false,
    junkBeforeHeader: 0,
    headerMissing: false,
    xrefBroken: false,
    xrefEntriesWrong: 0,
    trailerMissing: false,
    truncated: false,
    objects: 0,
    fromObjectStreams: 0,
    streamLengthsFixed: 0,
    truncatedStreams: 0,
    objectsLost: 0,
    missingObjects: 0,
    catalogRebuilt: false,
    pageTreeRebuilt: false,
    pages: 0,
  };

  // Header.
  const head = text.indexOf('%PDF-');
  let version: [number, number] = [1, 7];
  if (head < 0) report.headerMissing = true;
  else {
    report.junkBeforeHeader = head;
    const v = /^%PDF-(\d)\.(\d)/.exec(text.slice(head, head + 12));
    if (v) version = [Number(v[1]), Number(v[2])];
  }
  const base = Math.max(0, head);
  report.truncated = !/%%EOF[\0\t\n\f\r ]*$/.test(text.slice(-1024));

  // Every object in the file, the last copy of each winning.
  const found = new Map<number, Found>();
  const objectStreams: { stream: PDFRawStream; pos: number }[] = [];
  const trailers: { dict: PDFDict; pos: number }[] = [];
  const lengthChecks: { stream: PDFRawStream; num: number }[] = [];
  HEADER.lastIndex = 0;
  for (let m = HEADER.exec(text); m; m = HEADER.exec(text)) {
    const num = Number(m[1]);
    const gen = Number(m[2]);
    const start = m.index + m[0].length;
    const parsed = num > 0 && num <= MAX_OBJECT_NUMBER && gen <= 0xffff ? parseAt(bytes, text, start, ctx) : null;
    if (!parsed) {
      report.objectsLost++;
      HEADER.lastIndex = start;
      continue;
    }
    const { obj, end } = parsed;
    const type = typeOf(obj);
    if (obj instanceof PDFRawStream) {
      if (type === N('ObjStm')) objectStreams.push({ stream: obj, pos: m.index });
      else if (type === N('XRef')) trailers.push({ dict: obj.dict, pos: m.index });
      lengthChecks.push({ stream: obj, num });
    }
    found.set(num, { obj, gen, pos: m.index, truncated: parsed.truncated });
    // Go on after this object, so "n g obj" inside its stream data is not taken for an object.
    HEADER.lastIndex = Math.max(end, start);
  }
  // Classic trailers.
  for (let at = text.indexOf('trailer'); at >= 0; at = text.indexOf('trailer', at + 7)) {
    try {
      const p = parserFor(bytes.subarray(at + 7), ctx);
      p.skipWhitespaceAndComments();
      trailers.push({ dict: p.parseDict(), pos: at });
    } catch {
      /* a damaged trailer: the catalog is found by its /Type below */
    }
  }
  trailers.sort((a, b) => a.pos - b.pos);
  const encrypt = [...trailers].reverse().map((t) => t.dict.get(N('Encrypt'))).find((e) => e !== undefined);

  // Objects packed into object streams (only readable when the file is not encrypted).
  // An encrypted file's object streams are encrypted as a whole: their objects could only be
  // written out one by one after decrypting and re-encrypting each, which needs the password.
  const sealed = !!encrypt && objectStreams.length > 0;
  for (const { stream, pos } of sealed ? [] : objectStreams) {
    const packed = unpackObjectStream(stream, ctx);
    if (!packed) {
      const n = stream.dict.lookup(N('N'));
      report.objectsLost += n instanceof PDFNumber ? n.asNumber() : 1;
      continue;
    }
    packed.forEach(({ num, obj }, i) => {
      if (!obj) {
        report.objectsLost++;
        return;
      }
      const at = pos + (i + 1) / (packed.length + 1);
      const had = found.get(num);
      if (!had || had.pos < at) found.set(num, { obj, gen: 0, pos: at, compressed: true });
    });
  }

  // Index structures are rebuilt, not copied.
  for (const [num, f] of found) {
    const t = typeOf(f.obj);
    if (t === N('XRef') || t === N('ObjStm')) found.delete(num);
  }
  for (const f of found.values()) {
    if (f.compressed) report.fromObjectStreams++;
    if (f.truncated) report.truncatedStreams++;
  }

  // Stream lengths: the parser found each stream's real end; count those whose /Length disagreed.
  const resolveNumber = (o: PDFObject | undefined): number | undefined => {
    if (o instanceof PDFNumber) return o.asNumber();
    if (o instanceof PDFRef) {
      const t = found.get(o.objectNumber)?.obj;
      return t instanceof PDFNumber ? t.asNumber() : undefined;
    }
    return undefined;
  };
  for (const { stream, num } of lengthChecks) {
    // Only the copies that go into the repaired file count.
    if (found.get(num)?.obj !== stream) continue;
    const declared = resolveNumber(stream.dict.get(N('Length')));
    if (declared !== stream.contents.length) report.streamLengthsFixed++;
  }
  report.streamLengthsFixed = Math.max(0, report.streamLengthsFixed - report.truncatedStreams);

  // The index the file came with.
  const xref = checkXref(bytes, text, base, ctx);
  report.xrefBroken = xref.broken;
  report.xrefEntriesWrong = xref.wrong;

  if (sealed) {
    if (!xref.broken && !report.truncated && !report.junkBeforeHeader && !report.headerMissing) {
      // Nothing to repair: the file stays as it is.
      return { bytes, report: { ...report, streamLengthsFixed: 0, objects: found.size } };
    }
    throw new Error(tr('This file is encrypted and keeps its objects in compressed streams: PDF-Xploder cannot repair it. Open it with its password first.'));
  }

  for (const [num, f] of found) ctx.assign(PDFRef.of(num, f.gen), f.obj);
  const lookup = (o: PDFObject | undefined) => (o instanceof PDFRef ? found.get(o.objectNumber)?.obj : o);

  // The catalog: the latest trailer's /Root, else the last object that says it is one.
  const isCatalog = (o: PDFObject | undefined) => o instanceof PDFDict && (o.get(N('Type')) === N('Catalog') || lookup(o.get(N('Pages'))) instanceof PDFDict);
  let root = [...trailers].reverse().map((t) => t.dict.get(N('Root'))).find((r) => r instanceof PDFRef && isCatalog(lookup(r))) as PDFRef | undefined;
  report.trailerMissing = !trailers.some((t) => t.dict.get(N('Root')) instanceof PDFRef);
  if (!root) {
    const catalogs = [...found].filter(([, f]) => f.obj instanceof PDFDict && f.obj.get(N('Type')) === N('Catalog')).sort((a, b) => a[1].pos - b[1].pos);
    const best = catalogs.reverse().find(([, f]) => lookup((f.obj as PDFDict).get(N('Pages'))) instanceof PDFDict) ?? catalogs[0];
    if (best) root = PDFRef.of(best[0], best[1].gen);
  }
  // No catalog: make one over the page tree (or the pages) found in the file.
  const pageRefs = [...found]
    .filter(([, f]) => f.obj instanceof PDFDict && f.obj.get(N('Type')) === N('Page'))
    .sort((a, b) => a[0] - b[0])
    .map(([num, f]) => PDFRef.of(num, f.gen));
  const flatTree = () => {
    const kids = ctx.obj(pageRefs);
    return ctx.register(ctx.obj({ Type: 'Pages', Kids: kids, Count: pageRefs.length }));
  };
  if (!root) {
    if (!pageRefs.length) throw new Error(tr('No pages could be recovered from this file.'));
    const topTrees = [...found].filter(([, f]) => f.obj instanceof PDFDict && f.obj.get(N('Type')) === N('Pages') && !f.obj.has(N('Parent')));
    const tree = topTrees.length === 1 ? PDFRef.of(topTrees[0][0], topTrees[0][1].gen) : flatTree();
    root = ctx.register(ctx.obj({ Type: 'Catalog', Pages: tree }));
    report.catalogRebuilt = true;
  }
  const latest = (key: string) => [...trailers].reverse().map((t) => t.dict.get(N(key))).find((v) => v !== undefined && (!(v instanceof PDFRef) || found.has(v.objectNumber)));
  ctx.trailerInfo = { Root: root, Info: latest('Info'), Encrypt: encrypt, ID: latest('ID') };
  ctx.header = PDFHeader.forVersion(...version);

  // References to objects that are not there.
  const missing = new Set<number>();
  for (const f of found.values()) {
    const refs: PDFRef[] = [];
    refsIn(f.obj, refs);
    for (const r of refs) if (!found.has(r.objectNumber) && !ctx.lookup(r)) missing.add(r.objectNumber);
  }
  report.missingObjects = missing.size;

  let out = await PDFWriter.forContext(ctx, Infinity).serializeToBuffer();

  // The page tree: pdf-lib checks and, where needed, rebuilds it (not for encrypted files,
  // which pdf-lib would have to decrypt to write).
  if (!encrypt) {
    const doc = await PDFDocument.load(out, { updateMetadata: false, preserveXFA: true, throwOnInvalidObject: false });
    let fixed = repairPageTree(doc);
    if (!countPages(doc) && pageRefs.length) {
      // The catalog's /Pages leads nowhere: hang every page found under a new tree.
      doc.catalog.set(N('Pages'), flatTreeIn(doc, pageRefs));
      (doc as unknown as { pageCache: { invalidate(): void } }).pageCache.invalidate();
      repairPageTree(doc);
      fixed = true;
    }
    report.pages = countPages(doc);
    if (!report.pages) throw new Error(tr('No pages could be recovered from this file.'));
    if (fixed) {
      report.pageTreeRebuilt = !report.catalogRebuilt;
      out = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
    }
  } else {
    report.pages = pageRefs.length;
  }
  report.objects = found.size;
  report.damaged =
    report.headerMissing ||
    report.junkBeforeHeader > 0 ||
    report.xrefBroken ||
    report.trailerMissing ||
    report.truncated ||
    report.streamLengthsFixed > 0 ||
    report.truncatedStreams > 0 ||
    report.objectsLost > 0 ||
    report.catalogRebuilt ||
    report.pageTreeRebuilt;
  return { bytes: out, report };
}

function countPages(doc: PDFDocument): number {
  try {
    return doc.getPageCount();
  } catch {
    return 0;
  }
}

function flatTreeIn(doc: PDFDocument, pages: PDFRef[]): PDFRef {
  const ctx = doc.context;
  const tree = ctx.register(ctx.obj({ Type: 'Pages', Kids: pages, Count: pages.length }));
  for (const p of pages) {
    const d = ctx.lookup(p);
    if (d instanceof PDFDict) d.set(N('Parent'), tree);
  }
  return tree;
}

/** The findings of a report as short, translated sentences. */
export function describeRepair(r: RepairReport): string[] {
  const lines: string[] = [];
  if (r.headerMissing) lines.push(tr('The file had no PDF header.'));
  else if (r.junkBeforeHeader) lines.push(tf('{n} bytes of junk before the PDF header were removed.', { n: r.junkBeforeHeader }));
  if (r.truncated) lines.push(tr('The file was cut off before its end.'));
  if (r.xrefBroken) {
    lines.push(
      r.xrefEntriesWrong
        ? tf('The index pointed to the wrong place for {n} object(s): it has been rebuilt.', { n: r.xrefEntriesWrong })
        : tr('The index (cross-reference table) was missing or unreadable: it has been rebuilt.'),
    );
  }
  if (r.trailerMissing) lines.push(tr('The trailer that names the document catalog was missing.'));
  if (r.catalogRebuilt) lines.push(tf('The document catalog was missing and has been rebuilt from {n} page(s) found.', { n: r.pages }));
  if (r.pageTreeRebuilt) lines.push(tr('The page tree was broken and has been rebuilt.'));
  if (r.streamLengthsFixed) lines.push(tf('{n} stream length(s) corrected.', { n: r.streamLengthsFixed }));
  if (r.truncatedStreams) lines.push(tf('{n} stream(s) cut off: the data that was there is kept.', { n: r.truncatedStreams }));
  if (r.objectsLost) lines.push(tf('{n} object(s) could not be read and [was|were] left out.', { n: r.objectsLost }));
  if (r.missingObjects) lines.push(tf('{n} referenced object(s) [is|are] not in the file; viewers show [it|them] as empty.', { n: r.missingObjects }));
  return lines;
}
