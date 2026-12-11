/**
 * Web and e-mail addresses in a page's text, for Bookmarks › Links from web addresses:
 * where on the page each one is written, so a link annotation can be put over it.
 * Plain functions on pdf.js text items, so they can be tested without a document.
 */
import { safeLinkUrl } from './ask';
import type { Rect } from './types';

/** A text item as pdf.js's getTextContent gives it (only what is used here). */
export interface LinkTextItem {
  str: string;
  /** [a, b, c, d, e, f]: the text's matrix in user space; (e, f) is where its baseline starts. */
  transform: number[];
  /** Advance width of the whole string in user space units. */
  width: number;
  /** Font height in user space units. */
  height: number;
  hasEOL?: boolean;
}

export interface TextLinkOptions {
  /** https://…, http://…, ftp://… and www.… */
  web: boolean;
  /** name@example.com (becomes mailto:) */
  email: boolean;
}

export interface FoundLink {
  /** The address as written on the page. */
  text: string;
  /** The address the link opens (normalised, ASCII). */
  url: string;
  /** Where it is written, one rectangle per line it runs over (user space). */
  rects: Rect[];
}

/** One character of the page text and the item it came from (none for inserted spaces and line breaks). */
interface CharRef {
  item: number;
  index: number;
}

// Helvetica's widths (1/1000 em) for the printable ASCII characters, to place a
// character within an item better than by its position in the string alone.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const charWidth = (c: string) => {
  const code = c.charCodeAt(0);
  return code >= 32 && code < 127 ? HELVETICA[code - 32] : 556;
};

/** Where character `from` up to (not including) `to` of an item start and end, as fractions of its width. */
function span(str: string, from: number, to: number): [number, number] {
  let total = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < str.length; i++) {
    if (i === from) a = total;
    if (i === to) b = total;
    total += charWidth(str[i]);
  }
  if (to >= str.length) b = total;
  return total ? [a / total, b / total] : [0, 1];
}

/** The box around characters `from`..`to` of a text item, in user space (turned text gets its bounding box). */
function charsRect(it: LinkTextItem, from: number, to: number): Rect {
  const [a, b, c, d, e, f] = it.transform;
  const len = Math.hypot(a, b) || 1;
  // Along the baseline (unit vector) and up from it.
  const ux = a / len;
  const uy = b / len;
  const size = it.height || Math.hypot(c, d) || len;
  const vx = -uy;
  const vy = ux;
  const [s0, s1] = span(it.str, from, to);
  const x0 = s0 * it.width;
  const x1 = s1 * it.width;
  // From a little below the baseline (descenders) to the top of capitals and ascenders.
  const below = -0.22 * size;
  const above = 0.9 * size;
  const pts = [
    [x0, below], [x1, below], [x0, above], [x1, above],
  ].map(([s, t]) => [e + s * ux + t * vx, f + s * uy + t * vy]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** The page text with a reference from each character back to its item; items on a new line start a new line. */
function pageChars(items: readonly LinkTextItem[]): { text: string; refs: (CharRef | null)[] } {
  let text = '';
  const refs: (CharRef | null)[] = [];
  let prev: LinkTextItem | null = null;
  items.forEach((it, n) => {
    if (typeof it.str !== 'string') return;
    if (prev && !text.endsWith('\n') && it.str) {
      // pdf.js marks most line ends; a baseline that jumps by more than half a line is one too.
      const [, , , , pe, pf] = prev.transform;
      const [, , , , e, f] = it.transform;
      const size = Math.max(it.height, prev.height, 1);
      if (Math.abs(f - pf) > size * 0.5) {
        text += '\n';
        refs.push(null);
      } else if (e - (pe + prev.width) > size * 0.25 && !/\s$/.test(text) && !/^\s/.test(it.str)) {
        // A gap with no space in the text (letters placed one by one): a word break.
        text += ' ';
        refs.push(null);
      }
    }
    for (let i = 0; i < it.str.length; i++) {
      text += it.str[i];
      refs.push({ item: n, index: i });
    }
    if (it.hasEOL) {
      text += '\n';
      refs.push(null);
    }
    if (it.str) prev = it;
  });
  return { text, refs };
}

// Characters a web address may be written with (RFC 3986 plus letters of other scripts).
const URL_CHAR = "[\\p{L}\\p{N}\\-._~:/?#\\[\\]@!$&'()*+,;=%]";
const WEB = new RegExp(`(?<![\\p{L}\\p{N}@.\\-])(?:(?:https?|ftp)://|www\\.)${URL_CHAR}+`, 'giu');
const EMAIL = /(?<![\p{L}\p{N}._%+-])(?:mailto:)?[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}])/giu;
/** A line ending like this continues the address on the next line. */
const CONTINUES = /[/?&=#_-]$/;
const NEXT_LINE_START = new RegExp(`^${URL_CHAR}+`, 'u');

/** Drop sentence punctuation and unmatched closing brackets or quotes from the end of an address. */
export function trimAddress(s: string): string {
  let out = s;
  for (;;) {
    const last = out.slice(-1);
    if (/[.,;:!?'"*]/.test(last)) out = out.slice(0, -1);
    else if (last === ')' && count(out, '(') < count(out, ')')) out = out.slice(0, -1);
    else if (last === ']' && count(out, '[') < count(out, ']')) out = out.slice(0, -1);
    else return out;
  }
}
const count = (s: string, c: string) => s.split(c).length - 1;

interface Match {
  start: number;
  end: number;
  kind: 'web' | 'email';
}

/** Where the addresses are in `text` (character offsets), web addresses first claiming their characters. */
function matches(text: string, o: TextLinkOptions): Match[] {
  const found: Match[] = [];
  if (o.web) {
    for (const m of text.matchAll(WEB)) {
      let end = m.index! + trimAddress(m[0]).length;
      // Carried over to the next line after a slash, hyphen and the like.
      while (CONTINUES.test(text.slice(m.index!, end)) && text[end] === '\n') {
        const rest = NEXT_LINE_START.exec(text.slice(end + 1));
        if (!rest) break;
        const part = trimAddress(rest[0]);
        if (!part) break;
        end = end + 1 + part.length;
      }
      if (end - m.index! > 4) found.push({ start: m.index!, end, kind: 'web' });
    }
  }
  if (o.email) {
    for (const m of text.matchAll(EMAIL)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (!found.some((f) => f.start < end && start < f.end)) found.push({ start, end, kind: 'email' });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** One rectangle per item run of the characters `start`..`end` (each line and each item). */
function rectsFor(items: readonly LinkTextItem[], refs: readonly (CharRef | null)[], start: number, end: number): Rect[] {
  const rects: Rect[] = [];
  let run: { item: number; from: number; to: number } | null = null;
  const flush = () => {
    if (run) rects.push(charsRect(items[run.item], run.from, run.to));
    run = null;
  };
  for (let i = start; i < end; i++) {
    const r = refs[i];
    if (!r) continue;
    if (run && run.item === r.item && run.to === r.index) run.to++;
    else {
      flush();
      run = { item: r.item, from: r.index, to: r.index + 1 };
    }
  }
  flush();
  return joinLines(rects);
}

/** Rectangles side by side on one line (separate items of one address) become one. */
function joinLines(rects: Rect[]): Rect[] {
  const out: Rect[] = [];
  for (const r of rects) {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs(last.y - r.y) < Math.max(last.h, r.h) * 0.5 && Math.abs(last.h - r.h) < Math.max(last.h, r.h) * 0.5;
    if (sameLine) {
      const x = Math.min(last.x, r.x);
      const y = Math.min(last.y, r.y);
      out[out.length - 1] = { x, y, w: Math.max(last.x + last.w, r.x + r.w) - x, h: Math.max(last.y + last.h, r.y + r.h) - y };
    } else out.push(r);
  }
  return out;
}

/** The web and e-mail addresses written in a page's text items, with where they are. */
export function findTextLinks(items: readonly LinkTextItem[], o: TextLinkOptions): FoundLink[] {
  const { text, refs } = pageChars(items);
  const out: FoundLink[] = [];
  for (const m of matches(text, o)) {
    const written = text.slice(m.start, m.end);
    // A line break inside the address (carried over) is not part of it.
    const plain = written.replace(/\n/g, '');
    const url = m.kind === 'email' ? safeLinkUrl(/^mailto:/i.test(plain) ? plain : `mailto:${plain}`) : safeLinkUrl(plain);
    if (!url) continue;
    const rects = rectsFor(items, refs, m.start, m.end).filter((r) => r.w > 0 && r.h > 0);
    if (rects.length) out.push({ text: plain, url, rects });
  }
  return out;
}

/** How much of `r` lies under `other`, from 0 to 1. */
export function coveredShare(r: Rect, other: Rect): number {
  const w = Math.min(r.x + r.w, other.x + other.w) - Math.max(r.x, other.x);
  const h = Math.min(r.y + r.h, other.y + other.h) - Math.max(r.y, other.y);
  return w > 0 && h > 0 && r.w > 0 && r.h > 0 ? (w * h) / (r.w * r.h) : 0;
}

/** Whether an address already has a link over (most of) it. */
export function alreadyLinked(found: FoundLink, links: readonly Rect[]): boolean {
  return found.rects.some((r) => links.some((l) => coveredShare(r, l) > 0.5));
}
