/**
 * Reading a page's content as objects, editing them and writing the page back.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFFont,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRawStream,
  PDFRef,
  PDFString,
  PDFHexString,
  PDFStream,
  StandardFonts,
  decodePDFRawStream,
} from '@cantoo/pdf-lib';
import { readFont, type FontInfo } from './fonts';
import { emitObject, emitObjects, initialState, interpret, measureShow, objectBounds, tj, type ContentObject, type GState, type Resources, type TextRun } from './objects';
import { IDENTITY, isIdentity, maxScale, mul, translate, type M } from './matrix';
import { alignText, type Align, type LineGeom } from './paragraph';
import { charBoxes } from './glyphs';
import { lineGeom } from './lineGeom';
import type { TextEngine } from '../appearance';
import { isName, name as nm, parseContent, writeContent, type Op } from './syntax';
import { hexToRgbTuple } from '../color';
import type { Rect } from '../types';
import { loadForEdit } from '../pageTree';
import { textString } from '../pdfStrings';

// ---------------------------------------------------------------- reading

export function bytesOf(s: unknown): Uint8Array {
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  // Streams created in memory (e.g. by drawText) hold their unencoded operators.
  const unencoded = (s as { getUnencodedContents?: () => Uint8Array }).getUnencodedContents;
  if (s instanceof PDFStream && unencoded) return unencoded.call(s);
  if (s instanceof PDFStream) return s.getContents();
  return new Uint8Array(0);
}

export function contentBytes(page: PDFPage): Uint8Array {
  const c = page.node.Contents();
  const parts: Uint8Array[] = [];
  if (c instanceof PDFArray) for (const r of c.asArray()) parts.push(bytesOf(page.doc.context.lookup(r)), new Uint8Array([10]));
  else if (c) parts.push(bytesOf(c));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function resourcesOf(page: PDFPage): PDFDict | undefined {
  return page.node.Resources() ?? (page.node.getInheritableAttribute(PDFName.of('Resources')) as PDFDict | undefined);
}

const n = (o: unknown): number | undefined => (o instanceof PDFNumber ? o.asNumber() : undefined);

export interface PageContent {
  objects: ContentObject[];
  fonts: Map<string, FontInfo>;
  /** /Properties resource names that refer to optional content groups, with the group's reference. */
  layers: Map<string, string>;
  /** Operators that were not understood. */
  unknown: string[];
  /** Indices of form objects whose content shows text. */
  textForms: Set<number>;
}

/** Lookups into the page's resources for the content interpreter; fonts are read into `fonts` as they are used. */
function pageResources(page: PDFPage, fonts: Map<string, FontInfo>): Resources {
  const res = resourcesOf(page);
  const sub = (k: string) => res?.lookup(PDFName.of(k));
  const fontDict = sub('Font');
  const xobjDict = sub('XObject');
  const gsDict = sub('ExtGState');
  return {
    font(key) {
      if (!fonts.has(key)) {
        const d = fontDict instanceof PDFDict ? fontDict.lookup(PDFName.of(key)) : undefined;
        if (d instanceof PDFDict) fonts.set(key, readFont(key, d));
      }
      return fonts.get(key);
    },
    xobject(key) {
      const x = xobjDict instanceof PDFDict ? xobjDict.lookup(PDFName.of(key)) : undefined;
      const dict = x instanceof PDFStream ? x.dict : undefined;
      if (!dict) return undefined;
      const st = dict.lookup(PDFName.of('Subtype'))?.toString();
      const arr = (k: string) => {
        const a = dict.lookup(PDFName.of(k));
        return a instanceof PDFArray ? a.asArray().map((v) => n(dict.context.lookup(v)) ?? 0) : undefined;
      };
      return { subtype: st === '/Image' ? 'Image' : st === '/Form' ? 'Form' : 'Other', bbox: arr('BBox'), matrix: arr('Matrix') as M | undefined };
    },
    extGState(key) {
      const g = gsDict instanceof PDFDict ? gsDict.lookup(PDFName.of(key)) : undefined;
      const out = new Map<string, number | undefined>();
      if (g instanceof PDFDict) for (const [k, v] of g.entries()) if (k.toString() !== '/Type') out.set(k.toString().slice(1), n(v));
      return out;
    },
  };
}

const pageBox = (page: PDFPage): Rect => {
  const mb = page.getMediaBox();
  return { x: mb.x, y: mb.y, w: mb.width, h: mb.height };
};

/** The Form XObject a form object draws (`/Name Do`), if it is one in the page's resources. */
function formOf(page: PDFPage, o: ContentObject): PDFStream | undefined {
  const op = o.ops[0];
  if (o.kind !== 'form' || o.ops.length !== 1 || op.op !== 'Do' || !isName(op.args[0])) return undefined;
  const xobjs = resourcesOf(page)?.lookup(PDFName.of('XObject'));
  const x = xobjs instanceof PDFDict ? xobjs.lookup(PDFName.of(op.args[0].v)) : undefined;
  return x instanceof PDFStream && x.dict.lookup(PDFName.of('Subtype'))?.toString() === '/Form' ? x : undefined;
}

/** Does a content stream show text? (A quick scan for the BT operator.) */
function showsText(bytes: Uint8Array): boolean {
  return /(^|[\s\]>)}])BT(?=[\s/[(<]|$)/.test(new TextDecoder('latin1').decode(bytes));
}

export function readPage(page: PDFPage): PageContent {
  const res = resourcesOf(page);
  const fonts = new Map<string, FontInfo>();
  const { objects, unknown } = interpret(parseContent(contentBytes(page)), pageResources(page, fonts), pageBox(page));
  const layers = new Map<string, string>();
  const props = res?.lookup(PDFName.of('Properties'));
  if (props instanceof PDFDict) for (const [k, v] of props.entries()) if (v instanceof PDFRef) layers.set(k.decodeText(), v.toString());
  const textForms = new Set<number>();
  objects.forEach((o, i) => {
    const form = o.kind === 'form' ? formOf(page, o) : undefined;
    if (form && showsText(bytesOf(form))) textForms.add(i);
  });
  return { objects, fonts, unknown, layers, textForms };
}

export function writePage(page: PDFPage, objects: ContentObject[]) {
  const bytes = writeContent(emitObjects(objects));
  page.node.set(PDFName.of('Contents'), page.doc.context.register(page.doc.context.flateStream(bytes)));
}

// ---------------------------------------------------------------- edits

export type FontChoice = 'original' | 'NotoSans' | 'NotoSans-Bold' | 'Helvetica' | 'Helvetica-Bold' | 'Times-Roman' | 'Times-Bold' | 'Courier';

export interface ImageData {
  bytes: Uint8Array;
  png: boolean;
}

export type ContentEdit =
  | { type: 'transform'; ids: number[]; m: M }
  | { type: 'delete'; ids: number[] }
  | { type: 'arrange'; ids: number[]; to: 'front' | 'back' | 'forward' | 'backward' }
  | { type: 'duplicate'; ids: number[]; dx: number; dy: number }
  | { type: 'removeClip'; ids: number[] }
  | { type: 'fill'; ids: number[]; color: string | null }
  | { type: 'stroke'; ids: number[]; color: string | null; width?: number }
  | { type: 'text'; id: number; text: string }
  | { type: 'textStyle'; ids: number[]; size?: number; font?: FontChoice; Tc?: number; Tw?: number; Tz?: number; Ts?: number }
  | { type: 'replaceImage'; id: number; image: ImageData }
  | { type: 'addText'; at: { x: number; y: number }; text: string; size: number; color: string; font: FontChoice }
  | { type: 'addImage'; rect: Rect; image: ImageData }
  | { type: 'addShape'; shape: 'rect' | 'ellipse' | 'line'; rect: Rect; stroke: string | null; fill: string | null; width: number }
  /** Draw a Form XObject (already in this document) with matrix `m`; `bbox` is its bounds on the page. */
  | { type: 'addForm'; ref: PDFRef; m: M; bbox: Rect }
  /** Put objects on an optional content group (layer), or take them off any layer with null. */
  | { type: 'layer'; ids: number[]; ocg: PDFRef | null }
  /** Replace Form XObjects by their content, as separate objects (other objects are left as they are). */
  | { type: 'ungroup'; ids: number[] }
  /**
   * Replace text lines by `text`, wrapped into lines of the paragraph they form (a line feed
   * starts a new paragraph). `width` (user space) and `align` override the paragraph's own.
   */
  | { type: 'paragraph'; ids: number[]; text: string; width?: number; align?: Align };

const rgb = (hex: string, op: 'rg' | 'RG'): Op => ({ op, args: [...hexToRgbTuple(hex)] });

/** Text drawing helpers with lazily embedded fonts. */
export class TextWriter {
  private std = new Map<string, PDFFont>();
  private keys = new Map<PDFFont, string>();
  /** Noto Sans engines made beforehand for several texts (see reflow.ts), used by runs(). */
  engines = new Map<FontChoice, TextEngine>();
  constructor(readonly page: PDFPage, private fonts: Map<string, FontInfo>) {}

  private keyFor(font: PDFFont): string {
    let k = this.keys.get(font);
    if (!k) {
      k = this.page.node.newFontDictionary('F', font.ref).toString().slice(1);
      this.keys.set(font, k);
    }
    return k;
  }

  /** Runs that draw `text` at text matrix `tm`, copying the style of `base`. */
  async runs(text: string, base: Omit<TextRun, 'show' | 'text' | 'advance' | 'tm'>, tm: M, choice: FontChoice): Promise<TextRun[]> {
    if (choice === 'original') {
      const f = this.fonts.get(base.font);
      const codes = f?.encode(text);
      if (f && codes) {
        const show = tj(codes);
        const { advance } = measureShow(show, f, base);
        return [{ ...base, tm, show, text, advance }];
      }
      // The original font lacks some characters: fall back to Noto Sans.
      choice = 'NotoSans';
    }
    const doc = this.page.doc;
    let pieces: { font: PDFFont; text: string }[];
    if (choice === 'NotoSans' || choice === 'NotoSans-Bold') {
      const primed = this.engines.get(choice);
      if (primed) pieces = primed.runs(text);
      else {
        const { createTextEngine } = await import('../fonts');
        pieces = (await createTextEngine(doc, [text], choice === 'NotoSans-Bold' ? 'bold' : 'regular')).runs(text);
      }
    } else {
      let f = this.std.get(choice);
      if (!f) this.std.set(choice, (f = doc.embedStandardFont(choice as StandardFonts)));
      const supported = new Set(f.getCharacterSet());
      pieces = [{ font: f, text: [...text].map((ch) => (supported.has(ch.codePointAt(0)!) ? ch : '?')).join('') }];
    }
    const out: TextRun[] = [];
    let x = 0;
    for (const p of pieces) {
      if (!p.text) continue;
      const show = tj(p.font.encodeText(p.text).asBytes());
      const advance = (p.font.widthOfTextAtSize(p.text, base.size) + base.Tc * [...p.text].length) * (base.Tz / 100);
      out.push({ ...base, font: this.keyFor(p.font), tm: mul(translate(x, 0), tm), show, text: p.text, advance });
      x += advance;
    }
    return out;
  }
}

/** Swap the painting operator of a path to add or remove fill/stroke. */
function repaint(op: string, fill: boolean | null, stroke: boolean | null): string {
  const hasF = ['f', 'F', 'f*', 'B', 'B*', 'b', 'b*'].includes(op);
  const hasS = ['S', 's', 'B', 'B*', 'b', 'b*'].includes(op);
  const even = op.endsWith('*');
  const f = fill ?? hasF;
  const s = stroke ?? hasS;
  if (f && s) return even ? 'B*' : 'B';
  if (f) return even ? 'f*' : 'f';
  if (s) return 'S';
  return 'n';
}

const ELLIPSE_K = 0.5523;
function ellipseOps(r: Rect): Op[] {
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2, rx = r.w / 2, ry = r.h / 2, kx = rx * ELLIPSE_K, ky = ry * ELLIPSE_K;
  return [
    { op: 'm', args: [cx + rx, cy] },
    { op: 'c', args: [cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry] },
    { op: 'c', args: [cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy] },
    { op: 'c', args: [cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry] },
    { op: 'c', args: [cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy] },
    { op: 'h', args: [] },
  ];
}

function freshState(patch: Partial<GState> = {}): GState {
  return { ...initialState(), ...patch };
}

async function embedImage(doc: PDFDocument, img: ImageData) {
  return img.png ? doc.embedPng(img.bytes) : doc.embedJpg(img.bytes);
}

/**
 * Apply edits to one page. Object ids are indices into the page's object list
 * as returned by readPage. Returns the indices of the objects to select next.
 */
/** What a paragraph edit did to the page, so comments on it can follow (see store/content.ts). */
export interface EditReport {
  /** The paragraph's bounds before the edit (user space). */
  paragraph?: Rect;
  /** Where each character of the old paragraph went, null where it was deleted (user space). */
  chars?: { from: Rect; to: Rect | null }[];
  /** Objects below that moved down to make room: their bounds before, and the shift. */
  moved?: { rects: Rect[]; dy: number };
}

const unionRect = (rs: Rect[]): Rect => {
  const x = Math.min(...rs.map((r) => r.x));
  const y = Math.min(...rs.map((r) => r.y));
  return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
};

/**
 * A paragraph that grew pushes what is below it in its column down, as a word processor
 * does, until a gap wide enough to take the extra height (the space above a footer, say).
 * Returns the bounds the moved objects had.
 */
function pushDown(objects: ContentObject[], para: Rect, grow: number, lead: number, move: (o: ContentObject, dy: number) => void): Rect[] {
  const below = objects
    .map((o) => ({ o, b: objectBounds(o) }))
    .filter(({ b }) => b.x < para.x + para.w && b.x + b.w > para.x && b.y + b.h <= para.y + 1)
    .sort((p, q) => q.b.y + q.b.h - (p.b.y + p.b.h));
  const moved: Rect[] = [];
  let bottom = para.y;
  for (const { o, b } of below) {
    if (bottom - (b.y + b.h) >= grow + lead) break;
    move(o, -grow);
    moved.push(b);
    bottom = Math.min(bottom, b.y);
  }
  return moved;
}

export async function editPage(page: PDFPage, edits: ContentEdit[], report?: EditReport): Promise<number[]> {
  const { objects, fonts } = readPage(page);
  const writer = new TextWriter(page, fonts);
  let list: (ContentObject | null)[] = [...objects];
  let selection: ContentObject[] = [];
  // Positions of the objects in `list` (selecting everything on a dense page means thousands of lookups).
  let pos = new Map<ContentObject, number>();
  const reindex = () => {
    pos = new Map();
    list.forEach((o, i) => o && pos.set(o, i));
  };
  reindex();
  const pick = (ids: number[]) => ids.map((i) => list[i]).filter((o): o is ContentObject => !!o);
  const replace = (o: ContentObject, next: ContentObject) => {
    const i = pos.get(o)!;
    list[i] = next;
    pos.delete(o);
    pos.set(next, i);
    return next;
  };

  let paragraphReport: { oldChars: { ch: string; box: Rect }[]; next: ContentObject[] } | null = null;
  for (const e of edits) {
    switch (e.type) {
      case 'transform':
        selection = pick(e.ids).map((o) => replace(o, { ...o, user: mul(o.user, e.m) }));
        break;
      case 'delete':
        for (const o of pick(e.ids)) {
          list[pos.get(o)!] = null;
          pos.delete(o);
        }
        selection = [];
        break;
      case 'arrange': {
        const chosen = pick(e.ids);
        const chosenSet = new Set(chosen);
        let all = list.filter((o): o is ContentObject => !!o);
        const rest = all.filter((o) => !chosenSet.has(o));
        if (e.to === 'front') all = [...rest, ...chosen];
        else if (e.to === 'back') all = [...chosen, ...rest];
        else {
          // One step: swap each chosen object with its neighbour.
          const at = new Map(all.map((o, i) => [o, i]));
          const order = e.to === 'forward' ? [...chosen].sort((x, y) => at.get(y)! - at.get(x)!) : [...chosen].sort((x, y) => at.get(x)! - at.get(y)!);
          for (const o of order) {
            const i = at.get(o)!;
            const j = e.to === 'forward' ? i + 1 : i - 1;
            if (j < 0 || j >= all.length || chosenSet.has(all[j])) continue;
            [all[i], all[j]] = [all[j], all[i]];
            at.set(all[i], i);
            at.set(all[j], j);
          }
        }
        list = all;
        reindex();
        selection = chosen;
        break;
      }
      case 'duplicate': {
        const copies = pick(e.ids).map((o) => ({ ...o, user: mul(o.user, translate(e.dx, e.dy)) }));
        for (const c of copies) pos.set(c, list.push(c) - 1);
        selection = copies;
        break;
      }
      case 'removeClip':
        selection = pick(e.ids).map((o) => replace(o, { ...o, state: { ...o.state, clips: [] } }));
        break;
      case 'fill':
        selection = pick(e.ids).map((o) => {
          if (o.kind === 'text') return replace(o, { ...o, state: { ...o.state, fill: e.color ? [rgb(e.color, 'rg')] : o.state.fill } });
          if (o.kind !== 'path') return o;
          const paint = o.ops[o.ops.length - 1];
          const ops = [...o.ops.slice(0, -1), { op: repaint(paint.op, !!e.color, null), args: [] }];
          return replace(o, { ...o, ops, state: { ...o.state, fill: e.color ? [rgb(e.color, 'rg')] : o.state.fill } });
        });
        break;
      case 'stroke':
        selection = pick(e.ids).map((o) => {
          if (o.kind !== 'path') return o;
          const paint = o.ops[o.ops.length - 1];
          const ops = [...o.ops.slice(0, -1), { op: repaint(paint.op, null, !!e.color), args: [] }];
          let state: GState = { ...o.state, stroke: e.color ? [rgb(e.color, 'RG')] : o.state.stroke };
          if (e.width !== undefined) {
            // The width is given in points on the page; undo the object's CTM scale.
            const w = e.width / (maxScale(mul(o.state.ctm, o.user)) || 1);
            state = { ...state, params: { ...state.params, w: { op: { op: 'w', args: [w] } } }, lineWidth: w };
          }
          return replace(o, { ...o, ops, state });
        });
        break;
      case 'text': {
        const o = list[e.id];
        if (!o || o.kind !== 'text') break;
        const r0 = o.runs[0];
        const runs = await writer.runs(e.text, r0, r0.tm, 'original');
        selection = [replace(o, { ...o, runs })];
        break;
      }
      case 'textStyle':
        selection = [];
        for (const o of pick(e.ids)) {
          if (o.kind !== 'text') {
            selection.push(o);
            continue;
          }
          // e.size is the displayed size in points: undo the text matrix and CTM scale.
          const shown = o.runs[0].size * maxScale(mul(o.runs[0].tm, o.state.ctm));
          const scale = e.size && shown ? e.size / shown : 1;
          let runs = o.runs.map((r) => {
            // Keep the line's start in place when the size changes.
            const dx = r.tm[4] - o.runs[0].tm[4];
            const dy = r.tm[5] - o.runs[0].tm[5];
            const tm: M = [r.tm[0], r.tm[1], r.tm[2], r.tm[3], o.runs[0].tm[4] + dx * scale, o.runs[0].tm[5] + dy * scale];
            return { ...r, size: r.size * scale, tm, Tc: e.Tc ?? r.Tc, Tw: e.Tw ?? r.Tw, Tz: e.Tz ?? r.Tz, Ts: e.Ts ?? r.Ts, advance: r.advance * scale };
          });
          if (e.font && e.font !== 'original') {
            const text = runs.map((r) => r.text).join('');
            runs = await writer.runs(text, runs[0], runs[0].tm, e.font);
          } else if (e.Tc !== undefined || e.Tw !== undefined || e.Tz !== undefined) {
            // Spacing changes alter advances: re-measure each run and lay them out again.
            let x = 0;
            runs = runs.map((r, i) => {
              const f = fonts.get(r.font);
              const { advance } = measureShow(r.show, f, r);
              const tm: M = i === 0 ? r.tm : mul(translate(x, 0), runs[0].tm);
              x += advance;
              return { ...r, tm, advance };
            });
          }
          selection.push(replace(o, { ...o, runs }));
        }
        break;
      case 'replaceImage': {
        const o = list[e.id];
        if (!o || o.kind !== 'image') break;
        const img = await embedImage(page.doc, e.image);
        const key = page.node.newXObject('Im', img.ref).toString().slice(1);
        selection = [replace(o, { ...o, ops: [{ op: 'Do', args: [nm(key)] }] })];
        break;
      }
      case 'addText': {
        const base = { font: '', size: e.size, Tc: 0, Tw: 0, Tz: 100, Ts: 0, Tr: 0 };
        const runs = await writer.runs(e.text, base, translate(e.at.x, e.at.y), e.font === 'original' ? 'NotoSans' : e.font);
        const obj: ContentObject = { kind: 'text', state: freshState({ fill: [rgb(e.color, 'rg')] }), mc: [], ops: [], runs, user: IDENTITY, bbox: { x: e.at.x, y: e.at.y, w: 0, h: 0 } };
        list.push(obj);
        selection = [obj];
        break;
      }
      case 'addImage': {
        const img = await embedImage(page.doc, e.image);
        const key = page.node.newXObject('Im', img.ref).toString().slice(1);
        const r = e.rect;
        const obj: ContentObject = { kind: 'image', state: freshState({ ctm: [r.w, 0, 0, r.h, r.x, r.y] }), mc: [], ops: [{ op: 'Do', args: [nm(key)] }], runs: [], user: IDENTITY, bbox: r };
        list.push(obj);
        selection = [obj];
        break;
      }
      case 'addShape': {
        const r = e.rect;
        const geometry: Op[] =
          e.shape === 'rect' ? [{ op: 're', args: [r.x, r.y, r.w, r.h] }]
          : e.shape === 'ellipse' ? ellipseOps(r)
          : [{ op: 'm', args: [r.x, r.y] }, { op: 'l', args: [r.x + r.w, r.y + r.h] }];
        const fill = e.shape === 'line' ? null : e.fill;
        const paint = repaint('n', !!fill, !!e.stroke || e.shape === 'line');
        const state = freshState({
          fill: fill ? [rgb(fill, 'rg')] : [],
          stroke: e.stroke ? [rgb(e.stroke, 'RG')] : [],
          params: { w: { op: { op: 'w', args: [e.width] } }, J: { op: { op: 'J', args: [1] } }, j: { op: { op: 'j', args: [1] } } },
          lineWidth: e.width,
        });
        const obj: ContentObject = { kind: 'path', state, mc: [], ops: [...geometry, { op: paint, args: [] }], runs: [], user: IDENTITY, bbox: r };
        list.push(obj);
        selection = [obj];
        break;
      }
      case 'addForm': {
        const key = page.node.newXObject('Fm', e.ref).toString().slice(1);
        const obj: ContentObject = { kind: 'form', state: freshState({ ctm: e.m }), mc: [], ops: [{ op: 'Do', args: [nm(key)] }], runs: [], user: IDENTITY, bbox: e.bbox };
        list.push(obj);
        selection = [obj];
        break;
      }
      case 'ungroup': {
        const next: ContentObject[] = [];
        for (const o of pick(e.ids)) {
          const parts = inlineForm(page, o, fonts);
          if (!parts) {
            next.push(o);
            continue;
          }
          list.splice(pos.get(o)!, 1, ...parts);
          reindex();
          next.push(...parts);
        }
        selection = next;
        break;
      }
      case 'paragraph': {
        const objs = pick(e.ids).filter((o) => o.kind === 'text');
        if (!objs.length) break;
        // Loaded on demand: the wrapping code stays out of the start-up bundle.
        const { reflowParagraph } = await import('./reflow');
        const next = await reflowParagraph(objs, e, fonts, writer);
        if (!next) break;
        const before = unionRect(objs.map(objectBounds));
        const oldChars = report ? objs.flatMap((o) => charBoxes(o, fonts)) : [];
        const at = Math.min(...objs.map((o) => pos.get(o)!));
        for (const o of objs) list[pos.get(o)!] = null;
        list.splice(at, 0, ...next);
        reindex();
        selection = next;
        // Horizontal text that now reaches lower: make room below it.
        const m = next.length ? mul(mul(next[0].runs[0]?.tm ?? IDENTITY, next[0].state.ctm), next[0].user) : IDENTITY;
        const across = next.length > 0 && m[0] > 0 && Math.abs(m[1]) < 0.02 * m[0];
        const grow = across ? before.y - unionRect(next.map(objectBounds)).y : 0;
        let moved: Rect[] = [];
        if (across && grow > 0.5) {
          const lead = 1.2 * Math.max(...objs.map((o) => (o.runs[0] ? o.runs[0].size * maxScale(mul(o.runs[0].tm, o.state.ctm)) : 0)));
          const inPara = new Set(next);
          const others = list.filter((o): o is ContentObject => !!o && !inPara.has(o));
          moved = pushDown(others, before, grow, lead, (o, dy) => replace(o, { ...o, user: mul(o.user, translate(0, dy)) }));
        }
        if (report) {
          report.paragraph = before;
          if (moved.length) report.moved = { rects: moved, dy: -grow };
          paragraphReport = { oldChars, next };
        }
        break;
      }
      case 'layer': {
        const key = e.ocg ? propertiesKey(page, e.ocg) : null;
        selection = pick(e.ids).map((o) => {
          const mc = o.mc.filter((m) => !isOcMarker(m));
          if (key) mc.push({ op: 'BDC', args: [nm('OC'), nm(key)] });
          return replace(o, { ...o, mc });
        });
        break;
      }
    }
  }
  const final = list.filter((o): o is ContentObject => !!o);
  writePage(page, final);
  if (report && paragraphReport) {
    // The new lines' fonts (some just embedded) as the page now names them.
    const { fonts: now } = readPage(page);
    const { oldChars, next } = paragraphReport;
    const newChars = next.flatMap((o) => charBoxes(o, now));
    const to: (Rect | null)[] = oldChars.map(() => null);
    alignText(oldChars.map((c) => c.ch), newChars.map((c) => c.ch)).forEach((i, j) => {
      if (i >= 0) to[i] = newChars[j].box;
    });
    report.chars = oldChars.map((c, i) => ({ from: c.box, to: to[i] }));
  }
  const finalAt = new Map(final.map((o, i) => [o, i]));
  return selection.map((o) => finalAt.get(o) ?? -1).filter((i) => i >= 0);
}

// ---------------------------------------------------------------- ungrouping forms

const RESOURCE_KINDS = ['Font', 'XObject', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'Properties'] as const;
type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Operators that name a resource: which kind, and which operand (-1: the last). */
const RESOURCE_OPERAND: Record<string, [ResourceKind, number]> = {
  Tf: ['Font', 0], Do: ['XObject', 0], gs: ['ExtGState', 0], cs: ['ColorSpace', 0], CS: ['ColorSpace', 0],
  scn: ['Pattern', -1], SCN: ['Pattern', -1], sh: ['Shading', 0], BDC: ['Properties', 1], DP: ['Properties', 1],
};

/**
 * Add a form's resources to the page's, under new names where the page already uses a name
 * for something else. Returns the renamed entries (old → new) per kind of resource.
 */
function mergeResources(page: PDFPage, form: PDFDict | undefined): Map<ResourceKind, Map<string, string>> {
  const ctx = page.doc.context;
  let res = page.node.Resources();
  if (!res) {
    // Inherited resources may be shared with other pages: give this page its own.
    res = resourcesOf(page)?.clone(ctx) ?? ctx.obj({});
    page.node.set(PDFName.of('Resources'), res);
  }
  const renames = new Map<ResourceKind, Map<string, string>>();
  for (const kind of RESOURCE_KINDS) {
    const src = form?.lookup(PDFName.of(kind));
    if (!(src instanceof PDFDict)) continue;
    let dst = res.lookup(PDFName.of(kind));
    if (!(dst instanceof PDFDict)) {
      dst = ctx.obj({});
      res.set(PDFName.of(kind), dst as PDFDict);
    }
    const into = dst as PDFDict;
    const map = new Map<string, string>();
    for (const [k, v] of src.entries()) {
      const have = into.get(k);
      if (have === undefined) into.set(k, v);
      else if (have !== v && !(have instanceof PDFRef && v instanceof PDFRef && have.toString() === v.toString())) {
        const base = k.decodeText();
        let i = 1;
        while (into.has(PDFName.of(`${base}_${i}`))) i++;
        into.set(PDFName.of(`${base}_${i}`), v);
        map.set(base, `${base}_${i}`);
      }
    }
    if (map.size) renames.set(kind, map);
  }
  return renames;
}

function renameResources(ops: Op[], renames: Map<ResourceKind, Map<string, string>>): Op[] {
  if (!renames.size) return ops;
  return ops.map((op) => {
    const which = RESOURCE_OPERAND[op.op];
    const map = which && renames.get(which[0]);
    if (!map) return op;
    const at = which[1] < 0 ? op.args.length - 1 : which[1];
    const arg = op.args[at];
    if (arg === undefined || !isName(arg) || !map.has(arg.v)) return op;
    const args = [...op.args];
    args[at] = nm(map.get(arg.v)!);
    return { ...op, args };
  });
}

/**
 * The objects a form object draws, as page objects in the same place and graphics state.
 * Null when the object is not a form that can be taken apart (for example one on a layer of its own).
 */
function inlineForm(page: PDFPage, o: ContentObject, fonts: Map<string, FontInfo>): ContentObject[] | null {
  const form = formOf(page, o);
  if (!form) return null;
  const d = form.dict;
  // The form's own layer (/OC) and reference XObjects (/Ref) would be lost.
  if (d.has(PDFName.of('OC')) || d.has(PDFName.of('Ref'))) return null;
  const nums = (k: string) => {
    const a = d.lookup(PDFName.of(k));
    return a instanceof PDFArray ? a.asArray().map((v) => n(d.context.lookup(v)) ?? 0) : undefined;
  };
  const matrix = nums('Matrix');
  const bbox = nums('BBox');
  const res = d.lookup(PDFName.of('Resources'));
  const body = renameResources(parseContent(bytesOf(form)), mergeResources(page, res instanceof PDFDict ? res : undefined));
  const head: Op[] = matrix?.length === 6 && !isIdentity(matrix as M) ? [{ op: 'cm', args: matrix }] : [];
  const clip: Op[] = bbox?.length === 4
    ? [{ op: 're', args: [Math.min(bbox[0], bbox[2]), Math.min(bbox[1], bbox[3]), Math.abs(bbox[2] - bbox[0]), Math.abs(bbox[3] - bbox[1])] }, { op: 'W', args: [] }, { op: 'n', args: [] }]
    : [];
  const parts = (clipped: boolean) =>
    interpret(emitObject({ ...o, ops: [...head, ...(clipped ? clip : []), ...body] }), pageResources(page, fonts), pageBox(page)).objects;
  // The form clips to its bounding box. Most forms draw well inside it: leave the clip off then,
  // so each piece can be moved freely.
  const loose = parts(false);
  const box = objectBounds(o);
  const inside = (r: Rect) => r.x >= box.x - 0.5 && r.y >= box.y - 0.5 && r.x + r.w <= box.x + box.w + 0.5 && r.y + r.h <= box.y + box.h + 0.5;
  return !clip.length || loose.every((p) => inside(objectBounds(p))) ? loose : parts(true);
}

const isOcMarker = (m: Op) => m.op === 'BDC' && typeof m.args[0] === 'object' && m.args[0] !== null && 't' in m.args[0] && m.args[0].t === 'name' && m.args[0].v === 'OC';

/** The page's /Properties name for an optional content group, adding one if needed. */
function propertiesKey(page: PDFPage, ocg: PDFRef): string {
  const ctx = page.doc.context;
  let res = page.node.Resources();
  if (!res) {
    res = ctx.obj({});
    page.node.set(PDFName.of('Resources'), res);
  }
  let props = res.lookup(PDFName.of('Properties'));
  if (!(props instanceof PDFDict)) {
    props = ctx.obj({});
    res.set(PDFName.of('Properties'), props as PDFDict);
  }
  const dict = props as PDFDict;
  for (const [k, v] of dict.entries()) if (v instanceof PDFRef && v.toString() === ocg.toString()) return k.decodeText();
  let i = 1;
  while (dict.has(PDFName.of(`OC${i}`))) i++;
  dict.set(PDFName.of(`OC${i}`), ocg);
  return `OC${i}`;
}

// ---------------------------------------------------------------- layers

export interface LayerInfo {
  /** Reference of the optional content group, e.g. "12 0 R". */
  ref: string;
  name: string;
}

const textOf = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : '');

/** The document's optional content groups (layers). */
export function listLayers(doc: PDFDocument): LayerInfo[] {
  const oc = doc.catalog.lookup(PDFName.of('OCProperties'));
  const ocgs = oc instanceof PDFDict ? oc.lookup(PDFName.of('OCGs')) : undefined;
  if (!(ocgs instanceof PDFArray)) return [];
  return ocgs.asArray().flatMap((r) => {
    const d = doc.context.lookup(r);
    return r instanceof PDFRef && d instanceof PDFDict ? [{ ref: r.toString(), name: textOf(d.lookup(PDFName.of('Name'))) || r.toString() }] : [];
  });
}

export function findLayer(doc: PDFDocument, ref: string): PDFRef | undefined {
  const oc = doc.catalog.lookup(PDFName.of('OCProperties'));
  const ocgs = oc instanceof PDFDict ? oc.lookup(PDFName.of('OCGs')) : undefined;
  return ocgs instanceof PDFArray ? (ocgs.asArray().find((r) => r instanceof PDFRef && r.toString() === ref) as PDFRef | undefined) : undefined;
}

/** Create a visible layer and list it in the viewer's layer order. */
export function createLayer(doc: PDFDocument, name: string): PDFRef {
  const ctx = doc.context;
  const ref = ctx.register(ctx.obj({ Type: 'OCG', Name: textString(name) }));
  let oc = doc.catalog.lookup(PDFName.of('OCProperties'));
  if (!(oc instanceof PDFDict)) {
    oc = ctx.obj({ OCGs: [], D: { Order: [] } });
    doc.catalog.set(PDFName.of('OCProperties'), oc as PDFDict);
  }
  const ocp = oc as PDFDict;
  let ocgs = ocp.lookup(PDFName.of('OCGs'));
  if (!(ocgs instanceof PDFArray)) {
    ocgs = ctx.obj([]);
    ocp.set(PDFName.of('OCGs'), ocgs as PDFArray);
  }
  (ocgs as PDFArray).push(ref);
  let d = ocp.lookup(PDFName.of('D'));
  if (!(d instanceof PDFDict)) {
    d = ctx.obj({});
    ocp.set(PDFName.of('D'), d as PDFDict);
  }
  const order = (d as PDFDict).lookup(PDFName.of('Order'));
  if (order instanceof PDFArray) order.push(ref);
  else (d as PDFDict).set(PDFName.of('Order'), ctx.obj([ref]));
  return ref;
}

// ---------------------------------------------------------------- isolating objects

/**
 * A one-page PDF holding only some objects of a page. With `nativeImage`, the
 * single image object fills the page at one point per pixel, so rendering it
 * at scale 1 gives the image's own pixels. Otherwise the page is the
 * objects' bounding box and the objects keep their positions.
 */
export async function isolateObjects(bytes: Uint8Array, pageIndex: number, ids: number[], opts: { nativeImage?: boolean } = {}): Promise<{ bytes: Uint8Array; box: Rect; width: number; height: number; encodedSize?: number }> {
  const src = await loadForEditing(bytes);
  const page = src.getPage(pageIndex);
  const pc = readPage(page);
  let objs = ids.map((i) => pc.objects[i]).filter(Boolean);
  if (!objs.length) throw new Error('Nothing selected');
  const boxes = objs.map(objectBounds);
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  let box: Rect = { x: x0, y: y0, w: Math.max(...boxes.map((b) => b.x + b.w)) - x0, h: Math.max(...boxes.map((b) => b.y + b.h)) - y0 };
  let width = box.w;
  let height = box.h;
  let encodedSize: number | undefined;
  if (opts.nativeImage) {
    const o = objs[0];
    if (o.kind !== 'image') throw new Error('Not an image');
    const px = imagePixels(page, o);
    encodedSize = px.encodedSize;
    width = px.width;
    height = px.height;
    // Clips, the edit transform and soft masks from ExtGStates are dropped: just the image.
    const params = Object.fromEntries(Object.entries(o.state.params).filter(([, v]) => 'op' in v));
    objs = [{ ...o, user: IDENTITY, mc: [], state: { ...o.state, ctm: [width, 0, 0, height, 0, 0], clips: [], params } }];
    box = { x: 0, y: 0, w: width, h: height };
  }
  writePage(page, objs);
  page.node.delete(PDFName.of('Annots'));
  page.node.delete(PDFName.of('Rotate'));
  page.setMediaBox(box.x, box.y, box.w, box.h);
  page.setCropBox(box.x, box.y, box.w, box.h);
  const out = await PDFDocument.create();
  const [copy] = await out.copyPages(src, [pageIndex]);
  out.addPage(copy);
  return { bytes: await out.save(), box, width, height, encodedSize };
}

/** Pixel size of an image object (XObject or inline). */
function imagePixels(page: PDFPage, o: ContentObject): { width: number; height: number; encodedSize?: number } {
  const op = o.ops[0];
  if (op?.op === 'BI' && op.inline) {
    const num = (...keys: string[]) => keys.map((k) => op.inline!.dict.get(k)).find((v) => typeof v === 'number') as number | undefined;
    return { width: num('W', 'Width') ?? 1, height: num('H', 'Height') ?? 1, encodedSize: op.inline.data.length };
  }
  const key = op?.args[0] && typeof op.args[0] === 'object' && 't' in op.args[0] && op.args[0].t === 'name' ? op.args[0].v : '';
  const xobjs = resourcesOf(page)?.lookup(PDFName.of('XObject'));
  const x = xobjs instanceof PDFDict ? xobjs.lookup(PDFName.of(key)) : undefined;
  if (!(x instanceof PDFStream)) return { width: 1, height: 1 };
  return {
    width: n(x.dict.lookup(PDFName.of('Width'))) ?? 1,
    height: n(x.dict.lookup(PDFName.of('Height'))) ?? 1,
    encodedSize: x instanceof PDFRawStream ? x.contents.length : undefined,
  };
}

/** Summary of an object for the editing UI. */
export interface ObjectInfo {
  id: number;
  kind: ContentObject['kind'];
  bbox: Rect;
  text?: string;
  fontName?: string;
  fontSize?: number;
  fill?: string;
  stroke?: string;
  lineWidth?: number;
  Tc?: number;
  Tw?: number;
  Tz?: number;
  Ts?: number;
  clipped: boolean;
  /** Reference of the layer (optional content group) the object is on, if any. */
  layer?: string;
  /** Can the line's text be re-encoded in its own font? (checked per character on commit) */
  fontKey?: string;
  /** A form whose content shows text (it can be ungrouped to edit that text). */
  hasText?: boolean;
  /** For text: the baseline, to find the paragraph a line belongs to. */
  baseline?: Omit<LineGeom, 'id' | 'text'>;
}

const toHex = (args: unknown[]): string | undefined => {
  const v = args.map((a) => (typeof a === 'number' ? a : 0));
  const rgbv = v.length === 1 ? [v[0], v[0], v[0]] : v.length === 3 ? v : v.length === 4 ? [0, 1, 2].map((i) => (1 - v[i]) * (1 - v[3])) : undefined;
  return rgbv && '#' + rgbv.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0')).join('');
};

function colorOf(ops: Op[]): string | undefined {
  const last = ops[ops.length - 1];
  if (!last) return '#000000';
  if (['g', 'rg', 'k', 'G', 'RG', 'K'].includes(last.op)) return toHex(last.args);
  if (['sc', 'scn', 'SC', 'SCN'].includes(last.op) && last.args.every((a) => typeof a === 'number')) {
    const space = ops[0]?.args[0];
    const v = last.args as number[];
    if (space && typeof space === 'object' && 't' in space && space.t === 'name' && /Gray|RGB|CMYK/.test(space.v)) return toHex(v);
    return v.length === 3 || v.length === 1 || v.length === 4 ? toHex(v) : undefined;
  }
  return undefined;
}

export function describeObjects(pc: PageContent): ObjectInfo[] {
  return pc.objects.map((o, id) => {
    const info: ObjectInfo = { id, kind: o.kind, bbox: objectBounds(o), clipped: o.state.clips.length > 0 };
    const oc = [...o.mc].reverse().find(isOcMarker);
    const key = oc?.args[1] && typeof oc.args[1] === 'object' && 't' in oc.args[1] && oc.args[1].t === 'name' ? oc.args[1].v : undefined;
    if (key && pc.layers.has(key)) info.layer = pc.layers.get(key);
    if (o.kind === 'text') {
      const r = o.runs[0];
      info.text = o.runs.map((x) => x.text).join('');
      info.fontKey = r.font;
      info.fontName = pc.fonts.get(r.font)?.baseFont ?? r.font;
      info.fontSize = Math.round(r.size * maxScale(mul(r.tm, o.state.ctm)) * 100) / 100;
      info.fill = colorOf(o.state.fill);
      Object.assign(info, { Tc: r.Tc, Tw: r.Tw, Tz: r.Tz, Ts: r.Ts });
      const { origin, end, dir, size } = lineGeom(o, pc.fonts, id);
      info.baseline = { origin, end, dir, size };
    }
    if (pc.textForms.has(id)) info.hasText = true;
    if (o.kind === 'path') {
      const paint = o.ops[o.ops.length - 1]?.op ?? 'n';
      if (['f', 'F', 'f*', 'B', 'B*', 'b', 'b*'].includes(paint)) info.fill = colorOf(o.state.fill);
      if (['S', 's', 'B', 'B*', 'b', 'b*'].includes(paint)) info.stroke = colorOf(o.state.stroke);
      info.lineWidth = Math.round(o.state.lineWidth * maxScale(o.state.ctm) * 100) / 100;
    }
    return info;
  });
}

export async function loadForEditing(bytes: Uint8Array): Promise<PDFDocument> {
  return loadForEdit(bytes);
}

