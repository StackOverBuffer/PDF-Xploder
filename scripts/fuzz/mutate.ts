/**
 * Ways to damage a PDF on purpose, for the fuzz test (run.ts): each takes the file's bytes and a
 * random source and returns a damaged copy. Every damage is reproducible from its seed (rng).
 *
 * They imitate what happens to real files (cut-off downloads, flipped bits, edits by tools that
 * did not update the cross-reference table) and what hostile files do (absurd numbers, nesting
 * deep enough to overflow a recursive parser, objects that refer to themselves, streams that
 * expand to hundreds of megabytes).
 */
import { deflateSync } from 'node:zlib';

/** A small, fast, seedable generator (mulberry32): the same seed gives the same damage. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    /** An integer in [0, n). */
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)],
  };
}
export type Rng = ReturnType<typeof rng>;

const enc = new TextEncoder();
const latin1 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
const bytesOf = (s: string) => Uint8Array.from(Buffer.from(s, 'latin1'));

function splice(b: Uint8Array, at: number, remove: number, insert: Uint8Array = new Uint8Array()): Uint8Array {
  remove = Math.max(0, Math.min(remove, b.length - at));
  const out = new Uint8Array(b.length - remove + insert.length);
  out.set(b.subarray(0, at));
  out.set(insert, at);
  out.set(b.subarray(at + remove), at + insert.length);
  return out;
}

/** Positions where `re` matches in the file (as text). */
function matches(b: Uint8Array, re: RegExp): RegExpExecArray[] {
  const text = latin1(b);
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return [...text.matchAll(g)];
}

/** Replace one random match of `re` (its first group if it has one) with `by(match)`. */
function replaceOne(b: Uint8Array, r: Rng, re: RegExp, by: (m: RegExpExecArray) => string): Uint8Array | null {
  const all = matches(b, re);
  if (!all.length) return null;
  const m = r.pick(all);
  const target = m[1] ?? m[0];
  const at = m.index! + m[0].indexOf(target);
  return splice(b, at, target.length, bytesOf(by(m)));
}

/** `size` bytes of `fill`, deflated (about 1,000 times smaller). Made once per size. */
const bombs = new Map<string, Uint8Array>();
function flateBomb(size: number, fill: number): Uint8Array {
  const key = `${size}-${fill}`;
  if (!bombs.has(key)) bombs.set(key, deflateSync(Buffer.alloc(size, fill), { level: 9 }));
  return bombs.get(key)!;
}

const absurd = ['0', '-1', '-2147483649', '2147483647', '4294967296', '99999999999999999999', '1e308', '3.4e38', 'NaN', '-0', '.', '1.2.3'];

export interface Mutation {
  name: string;
  apply(b: Uint8Array, r: Rng): Uint8Array | null;
}

export const mutations: Mutation[] = [
  // Cut-off download: anywhere, or just before the end where the cross-reference data is.
  { name: 'truncate', apply: (b, r) => b.slice(0, r.int(b.length)) },
  { name: 'truncate-tail', apply: (b, r) => b.slice(0, Math.max(0, b.length - 1 - r.int(Math.min(b.length, 2048)))) },
  {
    name: 'bit-flips',
    apply: (b, r) => {
      const out = b.slice();
      for (let n = 1 + r.int(16); n > 0; n--) out[r.int(out.length)] ^= 1 << r.int(8);
      return out;
    },
  },
  {
    name: 'garbage-run',
    apply: (b, r) => {
      const out = b.slice();
      const at = r.int(out.length);
      for (let i = at; i < Math.min(out.length, at + 1 + r.int(512)); i++) out[i] = r.int(256);
      return out;
    },
  },
  // Bytes added or removed in the middle: every offset after it is wrong.
  { name: 'insert-bytes', apply: (b, r) => splice(b, r.int(b.length), 0, Uint8Array.from({ length: 1 + r.int(300) }, () => r.int(256))) },
  { name: 'delete-bytes', apply: (b, r) => splice(b, r.int(b.length), 1 + r.int(2000)) },
  {
    name: 'duplicate-chunk',
    apply: (b, r) => {
      const from = r.int(b.length);
      return splice(b, r.int(b.length), 0, b.slice(from, from + 1 + r.int(4000)));
    },
  },
  // Cross-reference table and trailer.
  { name: 'startxref', apply: (b, r) => replaceOne(b, r, /startxref\s+(\d+)/, () => r.pick([...absurd, String(r.int(b.length))])) },
  { name: 'xref-keyword', apply: (b, r) => replaceOne(b, r, /\b(xref|trailer|startxref|%%EOF)\b/, () => r.pick(['', 'xrex', 'XREF', '%%EOF', 'trailer'])) },
  { name: 'xref-entry', apply: (b, r) => replaceOne(b, r, /(\d{10} \d{5} [nf])/, () => r.pick(['0000000000 65535 f', '9999999999 00000 n', `${String(r.int(b.length)).padStart(10, '0')} 00000 n`, 'xxxxxxxxxx 00000 n', '0000000017 00000 q'])) },
  { name: 'xref-subsection', apply: (b, r) => replaceOne(b, r, /xref\s+(\d+ \d+)/, () => r.pick(['0 999999999', '5 2', '-1 3', '0 0', '4294967295 1'])) },
  { name: 'trailer-key', apply: (b, r) => replaceOne(b, r, /\/(Size|Root|Prev|XRefStm|Info|ID|Encrypt|W|Index)\b\s*(\S+)/, (m) => `/${m[1]} ${r.pick([...absurd, '1 0 R', '999999 0 R', 'null', '[ ]', '<< >>'])}`) },
  { name: 'drop-xref', apply: (b, r) => replaceOne(b, r, /(xref[\s\S]*?)trailer/, () => r.pick(['', 'xref\n'])) },
  // Objects: numbers, keywords, references.
  { name: 'number', apply: (b, r) => replaceOne(b, r, /[\s[(<](-?\d+(?:\.\d+)?)(?=[\s\]>/])/, () => r.pick(absurd)) },
  {
    name: 'key-value',
    apply: (b, r) =>
      replaceOne(b, r, /\/(Length|Count|Kids|Parent|First|Last|Next|Prev|N|Filter|DecodeParms|Columns|Predictor|BitsPerComponent|Width|Height|Size|MediaBox|Rotate|Contents|Resources|Annots|Fields|AcroForm|Outlines|Pages|ByteRange|Names|Dests|Type|Subtype)\b\s*([^/>\n]*)/, (m) => `/${m[1]} ${r.pick([...absurd, '1 0 R', '2 0 R', 'null', '[ ]', '[ 1 0 R 1 0 R ]', '<< >>', '/Foo', '()', 'true'])} `),
  },
  { name: 'keyword', apply: (b, r) => replaceOne(b, r, /\b(obj|endobj|stream|endstream|R)\b/, () => r.pick(['', 'obj', 'endobj', 'stream', 'endstream', 'R', 'X'])) },
  {
    // A reference pointed at another object: self references, loops in the page tree and
    // outlines, an object of the wrong type where a page or a font was expected.
    name: 'reference',
    apply: (b, r) => {
      const ids = matches(b, /(\d+) (\d+) obj\b/).map((m) => `${m[1]} ${m[2]}`);
      return replaceOne(b, r, /[\s[](\d+ \d+) R\b/, () => r.pick([...(ids.length ? ids : ['1 0']), '0 0', '999999 0', '1 65535']));
    },
  },
  {
    name: 'delete-object',
    apply: (b, r) => {
      const all = matches(b, /\d+ \d+ obj\b[\s\S]*?endobj/);
      if (!all.length) return null;
      const m = r.pick(all);
      return splice(b, m.index!, m[0].length, r.next() < 0.5 ? new Uint8Array() : enc.encode(' '.repeat(m[0].length)));
    },
  },
  // Nesting deep enough to overflow a recursive parser, inserted where a value goes.
  {
    name: 'deep-nesting',
    apply: (b, r) => {
      const depth = r.pick([1000, 10_000, 100_000]);
      const [open, close] = r.pick([['[', ']'], ['<</A ', '>>'], ['(', ')']] as const);
      const deep = r.next() < 0.5 ? open.repeat(depth) + close.repeat(depth) : open.repeat(depth);
      return replaceOne(b, r, /\/(?:Kids|Annots|MediaBox|Contents|Resources|Font|Fields|Names|Outlines|Info|Root)\b\s*([^/>\n]*)/, () => deep);
    },
  },
  {
    name: 'deep-dict',
    apply: (b, r) => {
      const depth = r.pick([2000, 20_000]);
      return replaceOne(b, r, /\d+ \d+ obj\s*(<<)/, () => `<< /Deep ${'<< /A '.repeat(depth)}1${' >>'.repeat(depth)} `);
    },
  },
  {
    // A form XObject that draws itself: endless recursion while drawing, unless caught.
    name: 'recursive-xobject',
    apply: (b, r) => {
      const all = matches(b, /(\d+) (\d+) obj\s*<<([^]*?)>>\s*stream\r?\n/);
      if (!all.length) return null;
      const m = r.pick(all);
      const id = `${m[1]} ${m[2]}`;
      const head = `${m[1]} ${m[2]} obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /XObject << /X ${id} R >> >> /Length 8 >>\nstream\n/X Do\nendstream\nendobj\n`;
      const pages = matches(b, /\/Type\s*\/Page\b(?!s)/);
      if (!pages.length) return null;
      // Put the self-drawing object after the file's end (a later object with the same number wins in a
      // repaired file) and draw it from a page's resources.
      const withObj = new Uint8Array([...b, ...enc.encode(`\n${head}`)]);
      return replaceOne(withObj, r, /\/Type\s*\/Page\b(?!s)()/, () => ` /Resources << /XObject << /X ${id} R >> >> /Contents ${id} R`);
    },
  },
  // Absurd sizes: a stream that claims to be huge, or expands to hundreds of megabytes.
  { name: 'stream-length', apply: (b, r) => replaceOne(b, r, /\/Length\s+(\d+(?: \d+ R)?)/, () => r.pick(['0', '-5', '2147483647', '99999999999', '1', String(b.length * 4)])) },
  {
    name: 'flate-bomb',
    apply: (b, r) => {
      const size = r.pick([64, 256, 512]) * 1024 * 1024;
      const bomb = flateBomb(size, r.pick([0, 0x20, 0x41]));
      const all = matches(b, /<<([^]*?)>>\s*stream\r?\n/);
      if (!all.length) return null;
      const m = r.pick(all);
      const end = latin1(b).indexOf('endstream', m.index! + m[0].length);
      if (end < 0) return null;
      const head = bytesOf(`<< /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n`);
      return splice(b, m.index!, end - m.index!, new Uint8Array([...head, ...bomb, 0x0a]));
    },
  },
  {
    name: 'image-size',
    apply: (b, r) => replaceOne(b, r, /\/(?:Width|Height)\s+(\d+)/, () => r.pick(['0', '-1', '65535', '1000000', '2147483647'])),
  },
  {
    name: 'filter',
    apply: (b, r) =>
      replaceOne(b, r, /\/Filter\s*(\/\w+|\[[^\]]*\])/, () => r.pick(['/FlateDecode', '/LZWDecode', '/ASCIIHexDecode', '/ASCII85Decode', '/RunLengthDecode', '/DCTDecode', '/JBIG2Decode', '/JPXDecode', '/CCITTFaxDecode', '/Crypt', '/Bogus', '[/FlateDecode /FlateDecode /FlateDecode]', '[]'])),
  },
  { name: 'string', apply: (b, r) => replaceOne(b, r, /(\((?:[^()\\]|\\.){0,200}\))/, () => r.pick(['(', '(\\', '<', '<zz>', '(\\777\\0)', `(${'\\('.repeat(5000)})`, `<${'f'.repeat(100_001)}>`])) },
  { name: 'header', apply: (b, r) => replaceOne(b, r, /(%PDF-\d\.\d)/, () => r.pick(['', '%PDF-9.9', '%PDF-', '%PDF-1.7\x00', 'garbage'])) },
];

/** Damage `bytes` with 1 to 3 random mutations (or the one named), reproducibly from `seed`. */
export function damage(bytes: Uint8Array, seed: number, only?: string): { bytes: Uint8Array; applied: string[] } {
  const r = rng(seed);
  const pool = only ? mutations.filter((m) => m.name === only) : mutations;
  if (!pool.length) throw new Error(`No mutation named ${only}`);
  const applied: string[] = [];
  let out = bytes;
  for (let n = only ? 1 : 1 + r.int(3), tries = 0; n > 0 && tries < 20; tries++) {
    const m = r.pick(pool);
    const next = m.apply(out, r);
    if (!next) continue;
    out = next;
    applied.push(m.name);
    n--;
  }
  return { bytes: out, applied };
}
