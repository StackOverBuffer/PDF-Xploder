/**
 * Build the font program that replaces a font a PDF names but does not embed (PDF/A
 * requires every font to be embedded). The result is a symbolic TrueType font that maps
 * each of the 256 single-byte codes straight to a glyph of its own, through a (3,0) cmap:
 *
 * - the text keeps its exact layout, because each glyph's advance width is set to the
 *   width the PDF's /Widths gives that code (validators also compare the two);
 * - no code ever shows .notdef (forbidden in PDF/A-2 and -3): a code without a character,
 *   or whose character the donor font lacks, gets an empty glyph of the right width;
 * - the code → glyph mapping no longer depends on the font's /Encoding, so encodings with
 *   arbitrary /Differences need no glyph-name lookups.
 *
 * The glyph shapes come from a donor font (Noto Sans), subset to the characters needed.
 */
import { readSfnt, writeSfnt, type Table } from '../sfnt';
import { subsetFont } from '../subset';

export interface CodeGlyph {
  code: number;
  /** The character the code shows ('' when unknown). */
  unicode: string;
  /** Advance width in 1/1000 em, as the PDF gives it. */
  width: number;
}

export interface BuiltFont {
  bytes: Uint8Array;
  /** Font metrics in 1/1000 em, for the font descriptor. */
  bbox: [number, number, number, number];
  ascent: number;
  descent: number;
  capHeight: number;
  italicAngle: number;
  /** Codes whose character the donor font has no glyph for (drawn empty). */
  missing: number[];
}

const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const s16 = (b: Uint8Array, o: number) => {
  const v = be16(b, o);
  return v & 0x8000 ? v - 0x10000 : v;
};
const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** Unicode → glyph id from a cmap table (Windows Unicode subtables, format 4 or 12). */
export function readCmap(cmap: Uint8Array): (cp: number) => number {
  const n = be16(cmap, 2);
  let best: { format: number; at: number } | undefined;
  for (let i = 0; i < n; i++) {
    const r = 4 + i * 8;
    const platform = be16(cmap, r);
    const enc = be16(cmap, r + 2);
    const at = be32(cmap, r + 4);
    const format = be16(cmap, at);
    const unicode = (platform === 3 && (enc === 1 || enc === 10)) || platform === 0;
    if (!unicode || (format !== 4 && format !== 12)) continue;
    if (!best || (format === 12 && best.format === 4)) best = { format, at };
  }
  if (!best) return () => 0;
  const { format, at } = best;
  if (format === 12) {
    const groups = be32(cmap, at + 12);
    return (cp) => {
      for (let g = 0; g < groups; g++) {
        const r = at + 16 + g * 12;
        const start = be32(cmap, r);
        const end = be32(cmap, r + 4);
        if (cp >= start && cp <= end) return be32(cmap, r + 8) + (cp - start);
      }
      return 0;
    };
  }
  const segX2 = be16(cmap, at + 6);
  const ends = at + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const offsets = deltas + segX2;
  return (cp) => {
    if (cp > 0xffff) return 0;
    for (let s = 0; s < segX2; s += 2) {
      if (cp > be16(cmap, ends + s)) continue;
      const start = be16(cmap, starts + s);
      if (cp < start) return 0;
      const ro = be16(cmap, offsets + s);
      const delta = be16(cmap, deltas + s);
      if (!ro) return (cp + delta) & 0xffff;
      const g = be16(cmap, offsets + s + ro + (cp - start) * 2);
      return g ? (g + delta) & 0xffff : 0;
    }
    return 0;
  };
}

/** A format 4 cmap subtable (3,0) mapping 0xF000 + code and code itself to `gidOf(code)`. */
function symbolCmap(gidOf: (code: number) => number): Uint8Array {
  // Two segments of 256 codes (0x0000–0x00FF and 0xF000–0xF0FF) through glyph arrays, plus
  // the closing 0xFFFF segment.
  const segs = [0x0000, 0xf000];
  const segCount = segs.length + 1;
  const glyphArrays = segs.length * 256;
  const sub = new Uint8Array(16 + segCount * 8 + glyphArrays * 2);
  const dv = new DataView(sub.buffer);
  dv.setUint16(0, 4);
  dv.setUint16(2, sub.length);
  dv.setUint16(4, 0);
  dv.setUint16(6, segCount * 2);
  const entrySelector = Math.floor(Math.log2(segCount));
  const searchRange = 2 * 2 ** entrySelector;
  dv.setUint16(8, searchRange);
  dv.setUint16(10, entrySelector);
  dv.setUint16(12, segCount * 2 - searchRange);
  const ends = 14;
  const starts = ends + segCount * 2 + 2;
  const deltas = starts + segCount * 2;
  const offsets = deltas + segCount * 2;
  const glyphs = offsets + segCount * 2;
  segs.forEach((start, s) => {
    dv.setUint16(ends + s * 2, start + 255);
    dv.setUint16(starts + s * 2, start);
    dv.setUint16(deltas + s * 2, 0);
    // idRangeOffset: distance from this offset entry to the segment's first glyph entry.
    dv.setUint16(offsets + s * 2, glyphs + s * 512 - (offsets + s * 2));
    for (let c = 0; c < 256; c++) dv.setUint16(glyphs + s * 512 + c * 2, gidOf(c));
  });
  const last = segs.length;
  dv.setUint16(ends + last * 2, 0xffff);
  dv.setUint16(starts + last * 2, 0xffff);
  dv.setUint16(deltas + last * 2, 1);
  dv.setUint16(offsets + last * 2, 0);
  const table = new Uint8Array(12 + sub.length);
  const tv = new DataView(table.buffer);
  tv.setUint16(0, 0);
  tv.setUint16(2, 1);
  tv.setUint16(4, 3);
  tv.setUint16(6, 0);
  tv.setUint32(8, 12);
  table.set(sub, 12);
  return table;
}

/** Tables that describe glyphs by id or by layout, which the rebuilt font no longer matches. */
const DROP = new Set(['GSUB', 'GPOS', 'GDEF', 'BASE', 'JSTF', 'MATH', 'kern', 'hdmx', 'LTSH', 'VDMX', 'vhea', 'vmtx', 'DSIG', 'STAT', 'fvar', 'gvar', 'avar', 'HVAR', 'MVAR', 'VVAR', 'cvar', 'morx', 'mort', 'feat', 'COLR', 'CPAL', 'SVG ', 'CBDT', 'CBLC', 'sbix', 'EBDT', 'EBLC', 'EBSC']);

/**
 * Build a symbolic TrueType font for the given codes (0–255). `donor` is a TrueType
 * (glyf-based) font; its glyphs for the codes' characters are copied, one glyph per code.
 */
export async function buildCodeFont(donor: Uint8Array, codes: CodeGlyph[]): Promise<BuiltFont> {
  const cps = new Set<number>();
  const cpOf = (u: string) => (u ? u.codePointAt(0) : undefined);
  for (const c of codes) {
    const cp = cpOf(c.unicode);
    if (cp !== undefined && cp > 32) cps.add(cp);
  }
  // A subset keeps the font small; composite glyphs keep pointing at their components.
  const sub = cps.size ? await subsetFont(donor, cps) : donor;
  const { flavor, tables } = readSfnt(sub);
  const get = (tag: string) => tables.find((t) => t.tag === tag)?.data;
  const head = get('head');
  const hhea = get('hhea');
  const maxp = get('maxp');
  const hmtx = get('hmtx');
  const loca = get('loca');
  const glyf = get('glyf');
  const cmap = get('cmap');
  const post = get('post');
  if (!head || !hhea || !maxp || !hmtx || !loca || !glyf || !cmap) throw new Error('The donor font is not a TrueType font');
  const upem = be16(head, 18);
  const longLoca = s16(head, 50) === 1;
  const numGlyphs = be16(maxp, 4);
  const numHMetrics = be16(hhea, 34);
  const glyphAt = (g: number): [number, number] => (longLoca ? [be32(loca, g * 4), be32(loca, g * 4 + 4)] : [be16(loca, g * 2) * 2, be16(loca, g * 2 + 2) * 2]);
  const metric = (g: number): [number, number] => {
    const i = Math.min(g, numHMetrics - 1);
    const adv = be16(hmtx, i * 4);
    const lsb = g < numHMetrics ? s16(hmtx, g * 4 + 2) : s16(hmtx, numHMetrics * 4 + (g - numHMetrics) * 2);
    return [adv, lsb];
  };
  const lookup = readCmap(cmap);
  const scale = upem / 1000;

  // Old glyphs stay (composites refer to them); one new glyph per code follows.
  const pieces: Uint8Array[] = [];
  const advances: number[] = [];
  const lsbs: number[] = [];
  for (let g = 0; g < numGlyphs; g++) {
    const [a, b] = glyphAt(g);
    pieces.push(glyf.subarray(a, b));
    const [adv, lsb] = metric(g);
    advances.push(adv);
    lsbs.push(lsb);
  }
  const byCode = new Map<number, CodeGlyph>(codes.map((c) => [c.code, c]));
  const gidOfCode: number[] = [];
  const missing: number[] = [];
  for (let code = 0; code < 256; code++) {
    const c = byCode.get(code);
    if (!c) {
      gidOfCode[code] = 0;
      continue;
    }
    const cp = cpOf(c.unicode);
    const src = cp !== undefined ? lookup(cp) : 0;
    if (cp !== undefined && cp > 32 && !src) missing.push(code);
    gidOfCode[code] = pieces.length;
    if (src) {
      const [a, b] = glyphAt(src);
      pieces.push(glyf.subarray(a, b));
      lsbs.push(metric(src)[1]);
    } else {
      pieces.push(new Uint8Array(0));
      lsbs.push(0);
    }
    advances.push(Math.max(0, Math.round(c.width * scale)));
  }
  const total = pieces.length;
  if (total > 0xffff) throw new Error('Too many glyphs');

  // glyf and a long loca (each glyph 4-byte aligned).
  let size = 0;
  for (const p of pieces) size += (p.length + 3) & ~3;
  const newGlyf = new Uint8Array(size);
  const newLoca = new Uint8Array((total + 1) * 4);
  const lv = new DataView(newLoca.buffer);
  let at = 0;
  pieces.forEach((p, g) => {
    lv.setUint32(g * 4, at);
    newGlyf.set(p, at);
    at += (p.length + 3) & ~3;
  });
  lv.setUint32(total * 4, at);

  const newHmtx = new Uint8Array(total * 4);
  const hv = new DataView(newHmtx.buffer);
  for (let g = 0; g < total; g++) {
    hv.setUint16(g * 4, advances[g]);
    hv.setInt16(g * 4 + 2, lsbs[g]);
  }
  const newHead = head.slice();
  new DataView(newHead.buffer).setInt16(50, 1);
  const newHhea = hhea.slice();
  const hh = new DataView(newHhea.buffer);
  hh.setUint16(34, total);
  hh.setUint16(10, Math.max(...advances));
  const newMaxp = maxp.slice();
  new DataView(newMaxp.buffer).setUint16(4, total);
  // post format 3: no glyph names (the header with italic angle and underline stays).
  const newPost = new Uint8Array(32);
  if (post) newPost.set(post.subarray(0, 32));
  new DataView(newPost.buffer).setUint32(0, 0x00030000);

  const replaced: Record<string, Uint8Array> = { head: newHead, hhea: newHhea, maxp: newMaxp, hmtx: newHmtx, loca: newLoca, glyf: newGlyf, post: newPost, cmap: symbolCmap((c) => gidOfCode[c]) };
  const out: Table[] = tables.filter((t) => !DROP.has(t.tag)).map((t) => ({ tag: t.tag, data: replaced[t.tag] ?? t.data }));
  const bytes = writeSfnt(flavor, out);

  const em = (v: number) => Math.round(v / scale);
  const os2 = get('OS/2');
  const capHeight = os2 && be16(os2, 0) >= 2 && os2.length >= 90 ? em(s16(os2, 88)) : em(s16(hhea, 4) * 0.7);
  const italicAngle = post ? s16(post, 4) + be16(post, 6) / 65536 : 0;
  return {
    bytes,
    bbox: [em(s16(head, 36)), em(s16(head, 38)), em(s16(head, 40)), em(s16(head, 42))],
    ascent: em(s16(hhea, 4)),
    descent: em(s16(hhea, 6)),
    capHeight,
    italicAngle,
    missing,
  };
}
