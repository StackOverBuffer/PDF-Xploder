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
 */
import { PDFParser, PDFXRefStreamParser } from '@cantoo/pdf-lib';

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
