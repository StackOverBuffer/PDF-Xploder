/**
 * Fixes to pdf-lib's file parser for damaged files, found by the fuzz test (scripts/fuzz/).
 * Imported for its effect by every module that loads files with pdf-lib.
 *
 * Long runs of digits: when an object is cut off or unreadable, pdf-lib looks for the next
 * object ("12 0 obj") one byte at a time, and at each byte reads the whole run of digits that
 * starts there. A file cut off in a signature's hex string or in stream data (thousands of
 * digits) took seconds to minutes to open. An object number has at most 10 digits: a longer
 * run cannot start an object header, so the check gives up after reading 11.
 *
 * Absurd counts in a cross-reference stream: pdf-lib makes one entry for every object its
 * /Index (or /Size) promises, reading past the end of the stream's data. A count of
 * 99999999999999999999 filled the heap until the process died (in the browser: the tab).
 * Each part of /Index now gets at most the rows the stream still holds, as pdf.js reads it.
 *
 * Saving a file with many objects: pdf-lib's cross-reference stream finds the place of each
 * new entry by searching all entries made so far, and Save adds them in order, so it searched
 * to the end every time. A file of 100,000 objects (a long bookmark list, a large map or
 * manual) took 26 seconds to save, and 50,000 objects 7 seconds; twice the objects took four
 * times as long. An entry that comes after the last one is now added at the end at once.
 *
 * Long text strings: pdf-lib decodes a string by passing every character to one
 * String.fromCodePoint call, which overflows the stack from about 100,000 characters. The app
 * keeps each comment's own data in such a string, so a pen drawing of many points, saved
 * once, made every comment of the file impossible to edit when it was opened again; a long
 * comment text or form value did the same. Long strings are now decoded in pieces.
 */
import { hasUtf16BOM, pdfDocEncodingDecode, PDFCrossRefStream, PDFHexString, PDFParser, PDFString, PDFXRefStreamParser, utf16Decode } from '@cantoo/pdf-lib';

interface ParserInternals {
  bytes: { offset(): number; peekAt(offset: number): number | undefined };
  matchIndirectObjectHeader(): boolean;
}

const MAX_DIGITS = 10;
const isDigit = (b: number | undefined) => b !== undefined && b >= 0x30 && b <= 0x39;

const proto = PDFParser.prototype as unknown as ParserInternals;
const matchHeader = proto.matchIndirectObjectHeader;
if (!(matchHeader as { guarded?: boolean }).guarded) {
  const guarded = function (this: ParserInternals): boolean {
    const at = this.bytes.offset();
    let n = 0;
    while (n <= MAX_DIGITS && isDigit(this.bytes.peekAt(at + n))) n++;
    if (n > MAX_DIGITS) return false;
    return matchHeader.call(this);
  };
  proto.matchIndirectObjectHeader = Object.assign(guarded, { guarded: true });
}

interface XRefStreamInternals {
  bytes: { length: number };
  byteWidths: number[];
  subsections: { firstObjectNumber: number; length: number }[];
  parseEntries(): unknown[];
}

const xref = PDFXRefStreamParser.prototype as unknown as XRefStreamInternals;
const parseEntries = xref.parseEntries;
if (!(parseEntries as { guarded?: boolean }).guarded) {
  const guarded = function (this: XRefStreamInternals): unknown[] {
    // pdf-lib reads ceil(width) bytes per field (none for a missing or negative width).
    const rowLen = this.byteWidths.reduce((sum, w) => sum + (w > 0 ? Math.ceil(w) : 0), 0);
    let rows = rowLen > 0 ? Math.floor(this.bytes.length / rowLen) : 0;
    this.subsections = this.subsections.map(({ firstObjectNumber, length }) => {
      const n = Math.min(length > 0 ? Math.ceil(length) : 0, rows);
      rows -= n;
      return { firstObjectNumber, length: n };
    });
    return parseEntries.call(this);
  };
  xref.parseEntries = Object.assign(guarded, { guarded: true });
}

interface XRefEntry {
  ref: { objectNumber: number };
}
interface CrossRefStreamInternals {
  entries: XRefEntry[];
  appendEntry(entry: XRefEntry): void;
}

const xrefStream = PDFCrossRefStream.prototype as unknown as CrossRefStreamInternals;
const appendEntry = xrefStream.appendEntry;
if (!(appendEntry as { guarded?: boolean }).guarded) {
  const inOrder = function (this: CrossRefStreamInternals, entry: XRefEntry): void {
    const last = this.entries[this.entries.length - 1];
    if (!last || last.ref.objectNumber <= entry.ref.objectNumber) this.entries.push(entry);
    else appendEntry.call(this, entry);
  };
  xrefStream.appendEntry = Object.assign(inOrder, { guarded: true });
}

/** Code units (UTF-16) or bytes decoded per call: far below what overflows the stack. */
const PIECE = 8192;

/** pdf-lib's decoding of a text string, in pieces. The same text for every string. */
export function decodePdfText(bytes: Uint8Array): string {
  if (!hasUtf16BOM(bytes)) {
    let out = '';
    for (let i = 0; i < bytes.length; i += PIECE) out += pdfDocEncodingDecode(bytes.subarray(i, i + PIECE));
    return out;
  }
  if (bytes.length <= 2 * PIECE) return utf16Decode(bytes);
  // Big-endian without its byte order mark, as utf16Decode reads it without one.
  const be = bytes.slice(2);
  if (bytes[0] === 0xff) for (let i = 0; i + 1 < be.length; i += 2) [be[i], be[i + 1]] = [be[i + 1], be[i]];
  let out = '';
  for (let i = 0; i < be.length; ) {
    let end = Math.min(be.length, i + 2 * PIECE);
    // Keep a surrogate pair together: never end a piece after a high surrogate.
    if (end < be.length && be[end - 2] >= 0xd8 && be[end - 2] <= 0xdb) end += 2;
    out += utf16Decode(be.subarray(i, end), false);
    i = end;
  }
  return out;
}

for (const cls of [PDFString, PDFHexString]) {
  const p = cls.prototype as unknown as { decodeText: (() => string) & { guarded?: boolean }; asBytes(): Uint8Array };
  const decodeText = p.decodeText;
  if (decodeText.guarded) continue;
  const inPieces = function (this: typeof p): string {
    const bytes = this.asBytes();
    return bytes.length <= PIECE ? decodeText.call(this) : decodePdfText(bytes);
  };
  p.decodeText = Object.assign(inPieces, { guarded: true });
}
