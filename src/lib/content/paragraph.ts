/**
 * Paragraphs of page text.
 *
 * A PDF page has no paragraphs, only lines of text placed one by one. This
 * module finds the lines that belong together, joins their text into one
 * string, and wraps edited text into lines of the paragraph's width again.
 * It is pure geometry with no PDF objects, so the viewer can use it to find
 * a paragraph and the content editor to lay one out.
 *
 * All layout happens in a paragraph frame: u runs along the text direction
 * from the paragraph's left edge, v runs up from the first baseline.
 */

export interface Pt {
  x: number;
  y: number;
}

/** A text object's baseline: where it starts and ends in user space, its direction and size. */
export interface LineGeom {
  id: number;
  text: string;
  /** Start of the baseline. */
  origin: Pt;
  /** End of the baseline, without trailing spaces. */
  end: Pt;
  /** Unit vector along the text. */
  dir: Pt;
  /** Font size in user space. */
  size: number;
}

export type Align = 'left' | 'center' | 'right' | 'justify';

/** Origin and direction of a paragraph frame, in user space. */
export interface Frame {
  origin: Pt;
  dir: Pt;
}

export const toFrame = (f: Frame, p: Pt) => {
  const dx = p.x - f.origin.x;
  const dy = p.y - f.origin.y;
  return { u: dx * f.dir.x + dy * f.dir.y, v: -dx * f.dir.y + dy * f.dir.x };
};

export const fromFrame = (f: Frame, u: number, v: number): Pt => ({
  x: f.origin.x + u * f.dir.x - v * f.dir.y,
  y: f.origin.y + u * f.dir.y + v * f.dir.x,
});

// ---------------------------------------------------------------- visual lines

interface Part {
  id: number;
  text: string;
  start: number;
  end: number;
  v: number;
  size: number;
}

/** Text objects on one baseline, left to right, with no column gap between them. */
interface VLine {
  parts: Part[];
  start: number;
  end: number;
  v: number;
  size: number;
}

const sameDir = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y > 0.999;

function visualLines(lines: LineGeom[], frame: Frame): VLine[] {
  const parts: Part[] = lines.map((l) => {
    const a = toFrame(frame, l.origin);
    const b = toFrame(frame, l.end);
    return { id: l.id, text: l.text, start: a.u, end: Math.max(a.u, b.u), v: a.v, size: l.size };
  });
  // Bands of the same baseline, top to bottom.
  parts.sort((a, b) => b.v - a.v);
  const bands: Part[][] = [];
  for (const p of parts) {
    const band = bands[bands.length - 1];
    if (band && Math.abs(band[0].v - p.v) < 0.3 * Math.max(band[0].size, p.size)) band.push(p);
    else bands.push([p]);
  }
  // Within a band, left to right; a wide gap is a column gap.
  const out: VLine[] = [];
  for (const band of bands) {
    band.sort((a, b) => a.start - b.start);
    let cur: VLine | null = null;
    for (const p of band) {
      if (cur && p.start - cur.end < 2.5 * Math.max(cur.size, p.size)) {
        cur.parts.push(p);
        cur.end = Math.max(cur.end, p.end);
        cur.size = Math.max(cur.size, p.size);
      } else {
        cur = { parts: [p], start: p.start, end: p.end, v: p.v, size: p.size };
        out.push(cur);
      }
    }
  }
  return out;
}

const isSpace = (ch: string) => ch === ' ' || ch === ' ' || ch === '\t';
const isLetter = (ch: string | undefined) => !!ch && /\p{L}/u.test(ch);

/** The text of a visual line, with the source of each character (null: a space between objects). */
function lineChars(l: VLine): { chars: string[]; src: (Src | null)[] } {
  const chars: string[] = [];
  const src: (Src | null)[] = [];
  let prevEnd = -Infinity;
  for (const p of l.parts) {
    const cps = [...p.text];
    const gap = p.start - prevEnd;
    if (chars.length && gap > 0.15 * p.size && !isSpace(chars[chars.length - 1]) && !isSpace(cps[0] ?? ' ')) {
      chars.push(' ');
      src.push(null);
    }
    cps.forEach((ch, i) => {
      chars.push(ch);
      src.push({ id: p.id, i });
    });
    prevEnd = p.end;
  }
  // Leading and trailing white space is not part of the paragraph's text.
  while (chars.length && isSpace(chars[0])) chars.shift(), src.shift();
  while (chars.length && isSpace(chars[chars.length - 1])) chars.pop(), src.pop();
  return { chars, src };
}

// ---------------------------------------------------------------- a paragraph's text and shape

/** Where a character of the paragraph text comes from: code point `i` of text object `id`. */
export interface Src {
  id: number;
  i: number;
}

export interface ParagraphShape {
  /** Origin at the left edge of the first baseline. */
  frame: Frame;
  /** From the left edge to the right edge. */
  width: number;
  /** Start of each paragraph's first line, from the left edge. */
  firstIndent: number;
  /** Baseline to baseline. */
  leading: number;
  /** Extra space between paragraphs (blank lines in the text). */
  paraGap: number;
  align: Align;
  /** Largest font size in user space. */
  size: number;
}

export interface ParagraphSource extends ParagraphShape {
  /** Text objects in reading order. */
  ids: number[];
  /** The text; a line feed separates paragraphs. */
  text: string;
  /** The source of each code point of `text` (null for spaces and line feeds added between lines). */
  src: (Src | null)[];
  /** Number of lines. */
  lines: number;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};

/**
 * The text and shape of a paragraph made of these text objects. Null when they
 * do not run in one direction (or there are none).
 */
export function buildParagraph(lines: LineGeom[]): ParagraphSource | null {
  const usable = lines.filter((l) => l.size > 0);
  if (!usable.length) return null;
  const dir = usable[0].dir;
  if (!usable.every((l) => sameDir(l.dir, dir))) return null;
  const tmp: Frame = { origin: usable[0].origin, dir };
  const vl = visualLines(usable, tmp).filter((l) => l.parts.some((p) => p.text.trim()));
  if (!vl.length) return null;
  const size = Math.max(...vl.map((l) => l.size));

  // Leading: the usual distance between baselines. Much larger gaps separate paragraphs.
  const gaps = vl.slice(1).map((l, i) => vl[i].v - l.v);
  const leading = median(gaps.filter((g) => g > 0.5 * size)) || 1.2 * size;
  const first = vl.map((_, i) => i === 0 || gaps[i - 1] > 1.5 * leading);
  const bigGaps = gaps.filter((g) => g > 1.5 * leading);
  const paraGap = bigGaps.length ? median(bigGaps) - leading : 0;

  // The left edge: where lines start other than a paragraph's first line.
  const inner = vl.filter((_, i) => !first[i]);
  const left = Math.min(...(inner.length ? inner : vl).map((l) => l.start));
  const right = Math.max(...vl.map((l) => l.end));
  const width = right - left;
  const tol = Math.max(0.5, 0.25 * size);
  const leftAligned = inner.every((l) => Math.abs(l.start - left) < tol);
  const starts = vl.filter((_, i) => first[i]).map((l) => l.start - left);
  const firstIndent = leftAligned ? median(starts) : 0;

  let align: Align = 'left';
  const lastOfPara = vl.map((_, i) => i === vl.length - 1 || first[i + 1]);
  const full = vl.filter((_, i) => !lastOfPara[i]);
  if (leftAligned) {
    // Justified: the lines that wrap all end at the right edge (closely: ragged lines can end near it by chance).
    if (full.length >= 2 && full.every((l) => right - l.end < Math.max(0.25, 0.04 * size))) align = 'justify';
  } else if (vl.length >= 2) {
    const centres = vl.map((l) => (l.start + l.end) / 2);
    if (vl.every((l) => right - l.end < tol)) align = 'right';
    else if (centres.every((c) => Math.abs(c - centres[0]) < tol)) align = 'center';
  }

  // A line whose next line's first word would have fitted on it ends a paragraph.
  const text: string[] = [];
  const src: (Src | null)[] = [];
  let prev: { chars: string[]; line: VLine } | null = null;
  vl.forEach((l, i) => {
    const { chars, src: s } = lineChars(l);
    if (prev) {
      let hard = first[i];
      if (!hard) {
        const word = chars.findIndex(isSpace);
        const wordChars = word < 0 ? chars.length : word;
        const wordWidth = ((l.end - l.start) * wordChars) / Math.max(1, chars.length);
        const avail = align === 'left' || align === 'justify' ? width - (prev.line.start - left) : width;
        if (prev.line.end - prev.line.start + 0.3 * l.size + wordWidth < avail - 0.5 * l.size) hard = true;
      }
      const last = text[text.length - 1];
      if (hard) {
        text.push('\n');
        src.push(null);
      } else if (last === '­') {
        // A soft hyphen only shows at a line break.
        text.pop();
        src.pop();
      } else if (!(last === '-' && isLetter(text[text.length - 2]) && isLetter(chars[0]))) {
        text.push(' ');
        src.push(null);
      }
    }
    text.push(...chars);
    src.push(...s);
    prev = { chars, line: l };
  });

  const frame: Frame = { origin: fromFrame(tmp, left, vl[0].v), dir };
  const ids = vl.flatMap((l) => l.parts.map((p) => p.id));
  return { frame, width, firstIndent, leading, paraGap, align, size, ids, text: text.join(''), src, lines: vl.length };
}

// ---------------------------------------------------------------- finding a paragraph

/**
 * The text objects of the paragraph around text object `id`: lines above and
 * below at the usual line spacing, of a similar size, overlapping it
 * sideways, up to a short line or a gap.
 */
export function findParagraph(lines: LineGeom[], id: number): number[] {
  const hit = lines.find((l) => l.id === id);
  if (!hit || !(hit.size > 0)) return hit ? [hit.id] : [];
  const frame: Frame = { origin: hit.origin, dir: hit.dir };
  const near = lines.filter((l) => l.size > 0 && sameDir(l.dir, hit.dir) && l.size < hit.size * 1.25 && l.size > hit.size / 1.25 && l.text.trim());
  const vl = visualLines(near, frame);
  const at = vl.findIndex((l) => l.parts.some((p) => p.id === id));
  if (at < 0) return [id];
  const overlaps = (a: VLine, b: VLine) => Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0;

  // The block: neighbouring lines at a steady spacing.
  const block: VLine[] = [vl[at]];
  let leading = 0;
  const steady = (gap: number, size: number) => gap > 0.8 * size && gap < 2.2 * size && (!leading || Math.abs(gap - leading) < 0.2 * leading);
  // Below.
  for (let cur = vl[at]; ; ) {
    const next = vl.filter((l) => l.v < cur.v - 0.3 * cur.size && overlaps(l, cur)).sort((a, b) => b.v - a.v)[0];
    if (!next || !steady(cur.v - next.v, cur.size) || bullet(next)) break;
    leading ||= cur.v - next.v;
    block.push(next);
    cur = next;
  }
  // Above.
  if (!bullet(vl[at])) {
    for (let cur = vl[at]; ; ) {
      const prev = vl.filter((l) => l.v > cur.v + 0.3 * cur.size && overlaps(l, cur)).sort((a, b) => a.v - b.v)[0];
      if (!prev || !steady(prev.v - cur.v, cur.size)) break;
      leading ||= prev.v - cur.v;
      block.unshift(prev);
      cur = prev;
      if (bullet(prev)) break;
    }
  }
  block.sort((a, b) => b.v - a.v);

  // Split the block where a paragraph ends: a short line, or a first-line indent.
  const left = Math.min(...block.map((l) => l.start));
  const right = Math.max(...block.map((l) => l.end));
  const size = hit.size;
  const centred = block.length >= 2 && block.some((l) => l.start - left > size) && block.every((l) => Math.abs(l.start + l.end - (block[0].start + block[0].end)) < size);
  let from = 0;
  let to = block.length - 1;
  const here = block.indexOf(vl[at]);
  if (!centred) {
    for (let i = 0; i < block.length - 1; i++) {
      const ends = right - block[i].end > 3 * size || block[i + 1].start - left > 0.8 * size;
      if (!ends) continue;
      if (i < here) from = Math.max(from, i + 1);
      else {
        to = i;
        break;
      }
    }
  }
  return block.slice(from, to + 1).flatMap((l) => l.parts.map((p) => p.id));
}

/** Does the line start with a list bullet or number? */
function bullet(l: VLine): boolean {
  const t = l.parts[0]?.text.trimStart() ?? '';
  return /^([•◦▪▫‣⁃–—·*-]\s|\(?\d{1,3}[.)]\s|\(?[a-z][.)]\s)/u.test(t);
}

// ---------------------------------------------------------------- wrapping

/** One character to lay out: its style (an index chosen by the caller) and advance in frame units. */
export interface StyledChar {
  ch: string;
  style: number;
  width: number;
}

/** Text of one style placed on a line, at `u` from the left edge. */
export interface Chunk {
  text: string;
  style: number;
  u: number;
  width: number;
}

export interface LaidLine {
  /** Baseline offset from the first line (zero or negative: lines go down). */
  v: number;
  chunks: Chunk[];
}

export interface WrapOptions {
  width: number;
  firstIndent: number;
  leading: number;
  paraGap: number;
  align: Align;
}

type Atom = { kind: 'word' | 'space'; chars: StyledChar[]; width: number } | { kind: 'break' };

/** Split text into words, spaces and paragraph breaks. A word can also break after a hyphen. */
function atoms(chars: StyledChar[]): Atom[] {
  const out: Atom[] = [];
  let cur: { kind: 'word' | 'space'; chars: StyledChar[]; width: number } | null = null;
  for (const c of chars) {
    if (c.ch === '\n') {
      out.push({ kind: 'break' });
      cur = null;
      continue;
    }
    const kind = isSpace(c.ch) ? 'space' : 'word';
    if (!cur || cur.kind !== kind) out.push((cur = { kind, chars: [], width: 0 }));
    cur.chars.push(c);
    cur.width += c.width;
    // "well-known" may break after the hyphen (not "-5" or "--").
    if ((c.ch === '-' || c.ch === '‐') && cur.chars.length > 1 && isLetter(cur.chars[cur.chars.length - 2].ch)) cur = null;
  }
  return out;
}

/**
 * Wrap styled text into lines (greedy, like a word processor) and place each
 * piece. Lines keep the leading; a paragraph's first line is indented. Words
 * wider than a line are broken between characters.
 */
export function wrapParagraph(chars: StyledChar[], o: WrapOptions): LaidLine[] {
  type Line = { items: { kind: 'word' | 'space'; chars: StyledChar[]; width: number }[]; first: boolean; last: boolean };
  const lines: Line[] = [];
  let cur: Line = { items: [], first: true, last: false };
  const avail = (l: Line) => Math.max(1, o.width - (l.first ? o.firstIndent : 0));
  const natural = (l: Line) => l.items.reduce((w, a) => w + a.width, 0);
  const trim = (l: Line) => {
    while (l.items.length && l.items[l.items.length - 1].kind === 'space') l.items.pop();
  };
  const push = (last: boolean) => {
    trim(cur);
    cur.last = last;
    lines.push(cur);
    cur = { items: [], first: last, last: false };
  };
  const paraBreaks: number[] = [];
  for (const a of atoms(chars)) {
    if (a.kind === 'break') {
      push(true);
      paraBreaks.push(lines.length);
      continue;
    }
    if (a.kind === 'space') {
      // Spaces at the start of a wrapped line are dropped; at a paragraph's start they stay.
      if (cur.items.length || cur.first) cur.items.push(a);
      continue;
    }
    const hasWord = cur.items.some((x) => x.kind === 'word');
    if (hasWord && natural(cur) + a.width > avail(cur) + 1e-6) {
      push(false);
    }
    if (a.width > avail(cur) + 1e-6 && !cur.items.some((x) => x.kind === 'word')) {
      // Too long for any line: break between characters.
      let piece: StyledChar[] = [];
      let w = natural(cur);
      for (const c of a.chars) {
        if (piece.length && w + c.width > avail(cur) + 1e-6) {
          cur.items.push({ kind: 'word', chars: piece, width: piece.reduce((s, x) => s + x.width, 0) });
          push(false);
          piece = [];
          w = 0;
        }
        piece.push(c);
        w += c.width;
      }
      if (piece.length) cur.items.push({ kind: 'word', chars: piece, width: piece.reduce((s, x) => s + x.width, 0) });
      continue;
    }
    cur.items.push(a);
  }
  push(true);

  // Place the pieces.
  const out: LaidLine[] = [];
  let v = 0;
  lines.forEach((l, i) => {
    if (i > 0) v -= o.leading;
    if (i > 0 && paraBreaks.includes(i)) v -= o.paraGap;
    const room = avail(l);
    const nat = natural(l);
    const indent = l.first ? o.firstIndent : 0;
    const spaces = l.items.filter((x, k) => x.kind === 'space' && k > 0 && l.items.slice(0, k).some((y) => y.kind === 'word')).length;
    const justify = o.align === 'justify' && !l.last && spaces > 0 && nat < room;
    const extra = justify ? (room - nat) / spaces : 0;
    let u = indent + (o.align === 'center' ? (room - nat) / 2 : o.align === 'right' ? room - nat : 0);
    const chunks: Chunk[] = [];
    let open: Chunk | null = null;
    let seenWord = false;
    for (const item of l.items) {
      for (const c of item.chars) {
        if (open && open.style === c.style) {
          open.text += c.ch;
          open.width += c.width;
        } else {
          open = { text: c.ch, style: c.style, u, width: c.width };
          chunks.push(open);
        }
        u += c.width;
      }
      if (item.kind === 'word') seenWord = true;
      else if (justify && seenWord) {
        // The next word starts further along: a new chunk.
        u += extra;
        open = null;
      }
    }
    out.push({ v, chunks });
  });
  return out;
}

// ---------------------------------------------------------------- keeping styles

/**
 * For each code point of `next`, the index of the code point of `prev` it
 * stays from (-1 for new text). Common start and end are matched directly,
 * the middle by a longest common subsequence when it is small enough.
 */
export function alignText(prev: string[], next: string[]): number[] {
  const map = new Array<number>(next.length).fill(-1);
  let s = 0;
  while (s < prev.length && s < next.length && prev[s] === next[s]) map[s] = s++;
  let e = 0;
  while (e < prev.length - s && e < next.length - s && prev[prev.length - 1 - e] === next[next.length - 1 - e]) {
    map[next.length - 1 - e] = prev.length - 1 - e;
    e++;
  }
  const a = prev.slice(s, prev.length - e);
  const b = next.slice(s, next.length - e);
  if (a.length && b.length && a.length * b.length <= 4e6) {
    const n = a.length;
    const m = b.length;
    const dp = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * (m + 1) + j] = a[i] === b[j] ? dp[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        map[s + j] = s + i;
        i++;
        j++;
      } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) i++;
      else j++;
    }
  }
  return map;
}
