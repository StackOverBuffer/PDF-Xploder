/**
 * Hidden content: what a reader of the pages cannot see but anyone can copy out of the
 * file. Text under a box drawn over it (a "redaction" that only paints black), white text
 * on a white page, text too small to read or placed outside the page, invisible text that
 * is no OCR layer, text on layers that are switched off, and the older versions of the
 * document an incremental save leaves in the file.
 *
 * Text is examined glyph by glyph, so a box over half a line flags only the covered words,
 * and removing them keeps the rest of the line exactly where it was (each removed glyph
 * becomes a gap of its own width).
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFStream, type PDFPage } from '@cantoo/pdf-lib';
import { readPage, writePage, type PageContent } from './content/page';
import { boxOf } from './content/glyphs';
import { maxScale, mul } from './content/matrix';
import { isName, isStr, str, type Op, type Operand } from './content/syntax';
import type { ContentObject, TextRun } from './content/objects';
import type { FontInfo } from './content/fonts';
import type { Rect } from './types';

export type HiddenKind =
  /** Under a filled box or picture drawn over it in the page content. */
  | 'covered'
  /** Under a filled rectangle or picture comment. */
  | 'coveredByComment'
  /** Under a redaction mark that has not been applied yet. */
  | 'marked'
  /** White text with nothing but the white page behind it. */
  | 'white'
  /** Smaller than one point. */
  | 'tiny'
  /** Outside the visible page area. */
  | 'offPage'
  /** Drawn invisibly, but not over a scan (where it would be an OCR text layer). */
  | 'invisible'
  /** On a layer that is switched off when the document opens. */
  | 'hiddenLayer';

export const HIDDEN_KINDS: HiddenKind[] = ['covered', 'coveredByComment', 'marked', 'white', 'tiny', 'offPage', 'invisible', 'hiddenLayer'];

export interface HiddenText {
  kind: HiddenKind;
  /** Page index, from 0. */
  page: number;
  text: string;
  /** Where the text is, in user space (one box per run of hidden glyphs). */
  rects: Rect[];
}

/** Something drawn over the page by a comment: a filled box or picture, or a redaction mark. */
export interface Cover {
  rect: Rect;
  mark?: boolean;
}

const N = PDFName.of;
const WHITE = 0.95;
const TINY_PT = 1;
const OPAQUE = 0.95;

// ---------------------------------------------------------------- geometry

const contains = (r: Rect, p: { x: number; y: number }) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const centre = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** The rectangles a filled path paints, when it is made of rectangles only (curves and diagonal shapes are not taken as covers). */
function pathRects(o: ContentObject): Rect[] {
  const m = o.state.ctm;
  const rects: Rect[] = [];
  let poly: { x: number; y: number }[] = [];
  const flushPoly = (): boolean => {
    if (!poly.length) return true;
    const pts = poly.length > 1 && poly[0].x === poly[poly.length - 1].x && poly[0].y === poly[poly.length - 1].y ? poly.slice(0, -1) : poly;
    poly = [];
    if (pts.length !== 4) return false;
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      if (Math.abs(a.x - b.x) > 0.01 && Math.abs(a.y - b.y) > 0.01) return false;
    }
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    rects.push(boxOf(m, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)));
    return true;
  };
  for (const op of o.ops) {
    const a = op.args.map((v) => (typeof v === 'number' ? v : 0));
    if (op.op === 're') {
      if (!flushPoly()) return [];
      rects.push(boxOf(m, Math.min(a[0], a[0] + a[2]), Math.min(a[1], a[1] + a[3]), Math.max(a[0], a[0] + a[2]), Math.max(a[1], a[1] + a[3])));
    } else if (op.op === 'm') {
      if (!flushPoly()) return [];
      poly = [{ x: a[0], y: a[1] }];
    } else if (op.op === 'l') poly.push({ x: a[0], y: a[1] });
    else if (op.op === 'h') {
      if (!flushPoly()) return [];
    } else if (['c', 'v', 'y'].includes(op.op)) return [];
  }
  return flushPoly() ? rects : [];
}

const FILLS = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const isFilled = (o: ContentObject) => o.kind === 'path' && FILLS.has(o.ops[o.ops.length - 1]?.op ?? '');

// ---------------------------------------------------------------- colour and resources

/** The fill colour as RGB from 0 to 1, when it is a plain grey, RGB or CMYK colour. */
function rgbOf(ops: Op[]): number[] | undefined {
  const last = ops[ops.length - 1];
  if (!last) return [0, 0, 0];
  const v = last.args.filter((a): a is number => typeof a === 'number');
  if (!['g', 'rg', 'k', 'G', 'RG', 'K', 'sc', 'scn', 'SC', 'SCN'].includes(last.op) || v.length !== last.args.length) return undefined;
  if (['sc', 'scn', 'SC', 'SCN'].includes(last.op)) {
    const space = ops[0]?.args[0];
    if (!space || !isName(space as Operand) || !/Gray|RGB|CMYK/.test((space as { v: string }).v)) return undefined;
  }
  if (v.length === 1) return [v[0], v[0], v[0]];
  if (v.length === 3) return v;
  if (v.length === 4) return [0, 1, 2].map((i) => (1 - v[i]) * (1 - v[3]));
  return undefined;
}

const isWhite = (rgb: number[] | undefined) => !!rgb && rgb.every((c) => c >= WHITE);

function resourcesOf(page: PDFPage): PDFDict | undefined {
  return page.node.Resources() ?? (page.node.getInheritableAttribute(N('Resources')) as PDFDict | undefined);
}

/** Page-level lookups the content model does not keep: opacity of ExtGStates, masks of images, layers that start hidden. */
function pageFacts(page: PDFPage, doc: PDFDocument) {
  const res = resourcesOf(page);
  const sub = (k: string) => {
    const d = res?.lookup(N(k));
    return d instanceof PDFDict ? d : undefined;
  };
  const gsDict = sub('ExtGState');
  const xDict = sub('XObject');
  const fillAlpha = (o: ContentObject): number => {
    const src = o.state.params['gs:ca'];
    if (!src || !('gs' in src)) return 1;
    const g = gsDict?.lookup(N(src.gs));
    const v = g instanceof PDFDict ? g.lookup(N('ca')) : undefined;
    return v instanceof PDFNumber ? v.asNumber() : 1;
  };
  const softMask = (o: ContentObject): boolean => {
    const src = o.state.params['gs:SMask'];
    if (src && 'gs' in src) {
      const g = gsDict?.lookup(N(src.gs));
      const v = g instanceof PDFDict ? g.lookup(N('SMask')) : undefined;
      if (v && !(v instanceof PDFName && v.asString() === '/None')) return true;
    }
    return false;
  };
  /** An image that may be see-through (soft mask, colour key or stencil mask). */
  const imageSeeThrough = (o: ContentObject): boolean => {
    const op = o.ops[0];
    if (op?.op === 'BI') return true;
    const key = op?.op === 'Do' && isName(op.args[0] as Operand) ? (op.args[0] as { v: string }).v : undefined;
    const x = key ? xDict?.lookup(N(key)) : undefined;
    if (!(x instanceof PDFStream)) return true;
    const d = x.dict;
    const mask = d.lookup(N('ImageMask'));
    return d.has(N('SMask')) || d.has(N('Mask')) || (mask !== undefined && mask.toString() === 'true');
  };
  // Layers switched off in the default view.
  const off = new Set<string>();
  const oc = doc.catalog.lookup(N('OCProperties'));
  const d = oc instanceof PDFDict ? oc.lookup(N('D')) : undefined;
  const offArr = d instanceof PDFDict ? d.lookup(N('OFF')) : undefined;
  if (offArr instanceof PDFArray) for (const r of offArr.asArray()) if (r instanceof PDFRef) off.add(r.toString());
  return { fillAlpha, softMask, imageSeeThrough, off };
}

// ---------------------------------------------------------------- glyphs

interface Glyph {
  /** Index of the run in its text object, and of the item and code bytes in the show operator. */
  run: number;
  item: number;
  from: number;
  to: number;
  unicode: string;
  box: Rect;
  /** Advance of the glyph in text space, before horizontal scaling (to replace it by a gap). */
  adv: number;
}

function showItems(r: TextRun): Operand[] {
  return r.show.op === 'TJ' ? ((r.show.args[0] as Operand[]) ?? []) : [r.show.args[0]];
}

/** Every glyph of a text object, with its box in user space. */
function glyphsOf(o: ContentObject, fonts: Map<string, FontInfo>): Glyph[] {
  const out: Glyph[] = [];
  o.runs.forEach((r, ri) => {
    const font = fonts.get(r.font);
    const th = r.Tz / 100;
    const m = mul(r.tm, o.state.ctm);
    const y0 = r.Ts + (font?.descent ?? -0.25) * r.size;
    const y1 = r.Ts + (font?.ascent ?? 0.75) * r.size;
    let x = 0;
    showItems(r).forEach((item, ii) => {
      if (typeof item === 'number') {
        x -= (item / 1000) * r.size * th;
        return;
      }
      if (!isStr(item)) return;
      const codes = font ? font.codes(item.bytes) : Array.from(item.bytes, (code) => ({ code, len: 1 }));
      let at = 0;
      for (const { code, len } of codes) {
        const w0 = font ? font.width(code) : 0.5;
        const adv = w0 * r.size + r.Tc + (len === 1 && code === 32 ? r.Tw : 0);
        const x1 = x + adv * th;
        out.push({ run: ri, item: ii, from: at, to: at + len, unicode: font ? font.unicode(code) : String.fromCharCode(code), box: boxOf(m, x, y0, Math.max(x1, x + 0.01), y1), adv });
        x = x1;
        at += len;
      }
    });
  });
  return out;
}

// ---------------------------------------------------------------- finding

interface Classified {
  object: number;
  glyphs: Glyph[];
  kinds: (HiddenKind | null)[];
}

function classifyPage(page: PDFPage, doc: PDFDocument, pc: PageContent, covers: Cover[]): Classified[] {
  const facts = pageFacts(page, doc);
  const cb = page.getCropBox();
  const crop: Rect = { x: cb.x, y: cb.y, w: cb.width, h: cb.height };
  const objs = pc.objects;
  // Shapes that hide what is under them, and what may sit behind white text.
  const coverRects: { at: number; rects: Rect[] }[] = [];
  const backgrounds: { at: number; rect: Rect }[] = [];
  const images: Rect[] = [];
  objs.forEach((o, i) => {
    if (o.kind === 'image') images.push(o.bbox);
    if (o.kind === 'image' || o.kind === 'form' || o.kind === 'shading') backgrounds.push({ at: i, rect: o.bbox });
    if (isFilled(o) && !isWhite(rgbOf(o.state.fill))) backgrounds.push({ at: i, rect: o.bbox });
    const opaque = facts.fillAlpha(o) >= OPAQUE && !facts.softMask(o);
    if (!opaque) return;
    if (isFilled(o)) {
      const rects = pathRects(o);
      if (rects.length) coverRects.push({ at: i, rects });
    } else if (o.kind === 'image' && !facts.imageSeeThrough(o)) coverRects.push({ at: i, rects: [o.bbox] });
  });

  const out: Classified[] = [];
  objs.forEach((o, i) => {
    if (o.kind !== 'text' || !o.runs.length) return;
    const glyphs = glyphsOf(o, pc.fonts);
    const layerKey = [...o.mc].reverse().map((m) => (m.op === 'BDC' && isName(m.args[0] as Operand) && (m.args[0] as { v: string }).v === 'OC' && isName(m.args[1] as Operand) ? (m.args[1] as { v: string }).v : undefined)).find(Boolean);
    const onHiddenLayer = !!layerKey && facts.off.has(pc.layers.get(layerKey) ?? '');
    const fillRgb = rgbOf(o.state.fill);
    const strokeRgb = rgbOf(o.state.stroke);
    const laterCovers = coverRects.filter((c) => c.at > i).flatMap((c) => c.rects);
    const earlier = backgrounds.filter((b) => b.at < i).map((b) => b.rect);
    const kinds = glyphs.map((g): HiddenKind | null => {
      const r = o.runs[g.run];
      const c = centre(g.box);
      if (!overlaps(g.box, crop) && !(g.box.w === 0 && contains(crop, c))) return 'offPage';
      if (onHiddenLayer) return 'hiddenLayer';
      const sizePt = Math.abs(r.size) * maxScale(mul(r.tm, o.state.ctm));
      if (sizePt < TINY_PT) return 'tiny';
      const mode = r.Tr;
      if (mode === 3 || mode === 7) return images.some((b) => contains(b, c)) ? null : 'invisible';
      if (laterCovers.some((b) => contains(b, c))) return 'covered';
      const mark = covers.find((cv) => contains(cv.rect, c));
      if (mark) return mark.mark ? 'marked' : 'coveredByComment';
      const filled = mode === 0 || mode === 2 || mode === 4 || mode === 6;
      const stroked = mode === 1 || mode === 2 || mode === 5 || mode === 6;
      const white = (!filled || isWhite(fillRgb)) && (!stroked || isWhite(strokeRgb));
      if (white && !earlier.some((b) => contains(b, c))) return 'white';
      return null;
    });
    if (kinds.some((k, gi) => k && glyphs[gi].unicode.trim())) out.push({ object: i, glyphs, kinds });
  });
  return out;
}

/** Group the flagged glyphs of each text line into findings (one per kind and line). */
function findingsOf(page: number, list: Classified[]): HiddenText[] {
  const out: HiddenText[] = [];
  for (const c of list) {
    const byKind = new Map<HiddenKind, { text: string; rects: Rect[]; last: number }>();
    c.glyphs.forEach((g, gi) => {
      const k = c.kinds[gi];
      if (!k) return;
      let f = byKind.get(k);
      if (!f) byKind.set(k, (f = { text: '', rects: [], last: -2 }));
      // A gap of visible glyphs between two hidden ones becomes a space.
      if (f.last >= 0 && f.last !== gi - 1 && !f.text.endsWith(' ')) f.text += ' ';
      f.text += g.unicode;
      const prev = f.rects[f.rects.length - 1];
      if (prev && f.last === gi - 1) f.rects[f.rects.length - 1] = unionRect(prev, g.box);
      else f.rects.push(g.box);
      f.last = gi;
    });
    for (const [kind, f] of byKind) {
      const text = f.text.replace(/\s+/g, ' ').trim();
      if (text) out.push({ kind, page, text, rects: f.rects });
    }
  }
  return out;
}

/**
 * Find hidden text on every page. `covers` gives, per page, the comments drawn over it
 * (filled boxes, pictures and redaction marks), which live outside the page content.
 */
export function findHiddenText(doc: PDFDocument, covers: Cover[][] = []): HiddenText[] {
  const out: HiddenText[] = [];
  doc.getPages().forEach((page, i) => {
    let pc: PageContent;
    try {
      pc = readPage(page);
    } catch {
      return;
    }
    out.push(...findingsOf(i, classifyPage(page, doc, pc, covers[i] ?? [])));
  });
  return out;
}

// ---------------------------------------------------------------- removing

/** The run with the given glyphs replaced by gaps of their own width, or null when nothing of it is left. */
function blankRun(r: TextRun, glyphs: Glyph[], drop: Set<Glyph>): TextRun | null {
  const items = showItems(r);
  const mine = glyphs.filter((g) => drop.has(g));
  if (!mine.length) return r;
  const next: Operand[] = [];
  const pushNum = (n: number) => {
    if (typeof next[next.length - 1] === 'number') next[next.length - 1] = (next[next.length - 1] as number) + n;
    else next.push(n);
  };
  let text = '';
  let anyKept = false;
  items.forEach((item, ii) => {
    if (typeof item === 'number') return pushNum(item);
    if (!isStr(item)) return;
    const gs = glyphs.filter((g) => g.item === ii);
    let keep: number[] = [];
    const flush = () => {
      if (keep.length) next.push(str(Uint8Array.from(keep), item.hex));
      keep = [];
    };
    for (const g of gs) {
      if (drop.has(g)) {
        flush();
        // TJ numbers move by -n/1000 of the font size; Tc and Tw only apply to shown glyphs.
        if (r.size) pushNum((-g.adv * 1000) / r.size);
      } else {
        keep.push(...item.bytes.slice(g.from, g.to));
        text += g.unicode;
        anyKept = true;
      }
    }
    flush();
  });
  if (!anyKept) return null;
  return { ...r, show: { op: 'TJ', args: [next] }, text };
}

/**
 * Remove hidden text of the given kinds from every page. A line whose every glyph goes is
 * deleted; otherwise only the hidden glyphs go and the rest keeps its place. Returns the
 * number of findings removed.
 */
export function removeHiddenText(doc: PDFDocument, kinds: Set<HiddenKind>, covers: Cover[][] = []): number {
  let removed = 0;
  doc.getPages().forEach((page, i) => {
    let pc: PageContent;
    try {
      pc = readPage(page);
    } catch {
      return;
    }
    const list = classifyPage(page, doc, pc, covers[i] ?? []);
    const chosen = list.filter((c) => c.kinds.some((k) => k && kinds.has(k)));
    if (!chosen.length) return;
    removed += findingsOf(i, chosen).filter((f) => kinds.has(f.kind)).length;
    const objects: (ContentObject | null)[] = [...pc.objects];
    for (const c of chosen) {
      const o = objects[c.object]!;
      const drop = new Set(c.glyphs.filter((_g, gi) => c.kinds[gi] && kinds.has(c.kinds[gi]!)));
      const runs = o.runs.map((r, ri) => blankRun(r, c.glyphs.filter((g) => g.run === ri), drop)).filter((r): r is TextRun => !!r);
      // Nothing visible left (spaces only): the line goes.
      const visible = c.glyphs.some((g, gi) => !drop.has(g) && g.unicode.trim() && !c.kinds[gi]);
      objects[c.object] = runs.length && visible ? { ...o, runs } : null;
    }
    writePage(page, objects.filter((o): o is ContentObject => !!o));
  });
  return removed;
}

// ---------------------------------------------------------------- older versions

const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

/**
 * Where each version of the file ends: one offset per %%EOF that closes a trailer.
 * The last one is the current version; the ones before it are older versions that an
 * incremental save (appending changes) left in the file. The first-page section of a
 * linearized file is not a version of its own.
 */
export function revisionEnds(bytes: Uint8Array): number[] {
  const s = latin1(bytes);
  const ends: number[] = [];
  const re = /%%EOF/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    // Only an %%EOF right after a startxref closes a version (not one inside a stream).
    if (!/startxref\s+\d+\s*$/.test(s.slice(Math.max(0, m.index - 64), m.index))) continue;
    let end = m.index + 5;
    while (end < s.length && (s[end] === '\r' || s[end] === '\n')) end++;
    ends.push(end);
  }
  if (ends.length > 1 && /\/Linearized\b/.test(s.slice(0, 1024))) ends.shift();
  return ends;
}

export interface OlderText {
  /** Version number, from 1 (the first one saved). */
  version: number;
  page: number;
  text: string;
}

function lines(doc: PDFDocument): { page: number; text: string }[] {
  const out: { page: number; text: string }[] = [];
  doc.getPages().forEach((page, i) => {
    try {
      for (const o of readPage(page).objects) {
        if (o.kind !== 'text') continue;
        const text = o.runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
        if (text) out.push({ page: i, text });
      }
    } catch {
      /* a page that cannot be read adds nothing */
    }
  });
  return out;
}

/**
 * Text lines of the older versions that the current version no longer has (a sentence
 * deleted or rewritten, a page removed). At most `limit` lines; the newest versions first.
 * Encrypted files and versions that cannot be read are skipped.
 */
export async function olderVersionText(bytes: Uint8Array, current: PDFDocument, limit = 50): Promise<OlderText[]> {
  const ends = revisionEnds(bytes);
  if (ends.length < 2) return [];
  const now = new Set(lines(current).map((l) => l.text));
  const seen = new Set<string>();
  const out: OlderText[] = [];
  // The ten newest older versions are enough to show what is there; reading each costs a full parse.
  for (let v = ends.length - 2; v >= Math.max(0, ends.length - 11) && out.length < limit; v--) {
    let old: PDFDocument;
    try {
      old = await PDFDocument.load(bytes.slice(0, ends[v]), { updateMetadata: false });
    } catch {
      continue;
    }
    for (const l of lines(old)) {
      if (now.has(l.text) || seen.has(l.text)) continue;
      seen.add(l.text);
      out.push({ version: v + 1, page: l.page, text: l.text });
      if (out.length >= limit) break;
    }
  }
  return out;
}
