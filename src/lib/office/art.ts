/**
 * Page art for the Word export: the parts of a page that are not text — vector paths and
 * images — with their positions, colours and weights, straight from the app's content
 * parser (the same model the Edit Objects tool shows). Also matches text lines to the
 * content objects they sit in, to carry colour and weight into the runs.
 */
import type { Op } from '../content/syntax';
import { apply, type M } from '../content/matrix';
import type { ObjectInfo } from '../content/page';
import type { PositionedLine } from '../textLines';
import type { Rect } from '../types';

export interface ArtShape {
  kind: 'rect' | 'line' | 'poly';
  /** User-space rectangle of the shape. */
  rect: Rect;
  fill?: string;
  stroke?: string;
  lineWidth?: number;
  /** VML path (coordsize-space) for polylines. */
  vml?: string;
  /** coordsize of the VML path. */
  size?: { w: number; h: number };
}

export interface ArtImage {
  id: number;
  rect: Rect;
  /** Encoded bytes: JPEG as stored, PNG for decoded pixels. */
  data: Uint8Array;
  png: boolean;
}

export interface PageArt {
  shapes: ArtShape[];
  images: ArtImage[];
}

export interface PathSeg {
  kind: 'rect' | 'M' | 'L' | 'C' | 'Z';
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  pts: { x: number; y: number }[];
}

/** Raw path operators to user-space segments (path coordinates live below the CTM). */
export function pathPointsOf(ops: Op[], ctm: M): PathSeg[] {
  const at = (x: unknown, y: unknown) => {
    const p = apply(ctm, typeof x === 'number' ? x : 0, typeof y === 'number' ? y : 0);
    return { x: p.x, y: p.y };
  };
  const segs: PathSeg[] = [];
  for (const op of ops) {
    const a = op.args;
    switch (op.op) {
      case 're': {
        const [x, y, w, h] = a.map((v) => (typeof v === 'number' ? v : 0));
        const p0 = at(x, y);
        const p1 = at(x + w, y + h);
        segs.push({ kind: 'rect', x: Math.min(p0.x, p1.x), y: Math.min(p0.y, p1.y), w: Math.abs(p1.x - p0.x), h: Math.abs(p1.y - p0.y), pts: [] });
        break;
      }
      case 'm': segs.push({ kind: 'M', pts: [at(a[0], a[1])] }); break;
      case 'l': segs.push({ kind: 'L', pts: [at(a[0], a[1])] }); break;
      case 'c': segs.push({ kind: 'C', pts: [at(a[0], a[1]), at(a[2], a[3]), at(a[4], a[5])] }); break;
      case 'v': segs.push({ kind: 'C', pts: [at(a[0], a[1]), at(a[2], a[3]), at(a[2], a[3])] }); break;
      case 'y': segs.push({ kind: 'C', pts: [at(a[0], a[1]), at(a[2], a[3]), at(a[2], a[3])] }); break;
      case 'h': segs.push({ kind: 'Z', pts: [] }); break;
    }
  }
  return segs;
}

export function classifyPath(segs: PathSeg[]): 'rect' | 'line' | 'poly' {
  const corners = segs.filter((s) => s.kind === 'M' || s.kind === 'L').map((s) => s.pts[0]).filter((p) => p && Number.isFinite(p.x));
  const lines = segs.filter((s) => s.kind === 'L');
  // One straight stroke: exactly one line-to (stray movetos happen, e.g. "m m l S").
  if (lines.length === 1 && !segs.some((s) => s.kind === 'C' || s.kind === 'Z') && segs[segs.length - 1].kind === 'L') return 'line';
  // A closed four-corner polygon with two x and two y values is a rectangle in disguise
  // (most "rectangles" in real PDFs are drawn as polygons, not with the re operator).
  if (segs.some((s) => s.kind === 'Z') && corners.length === 4) {
    const xs = [...new Set(corners.map((p) => Math.round(p.x * 100) / 100))];
    const ys = [...new Set(corners.map((p) => Math.round(p.y * 100) / 100))];
    if (xs.length === 2 && ys.length === 2) return 'rect';
  }
  if (segs.length === 1 && segs[0].kind === 'rect') return 'rect';
  return 'poly';
}

/** VML path of segments, local to the shape's bounding box (coordsize = box size). */
export function vmlPath(segs: PathSeg[], box: { x: number; y: number; w: number; h: number }): string {
  const at = (p: { x: number; y: number }) => `${Math.round((p.x - box.x) * 100) / 100},${Math.round((box.y + box.h - p.y) * 100) / 100}`;
  const out: string[] = [];
  for (const s of segs) {
    if (s.kind === 'M') out.push(`m${at(s.pts[0])}`);
    else if (s.kind === 'L') out.push(`l${at(s.pts[0])}`);
    else if (s.kind === 'C') out.push(`c${s.pts.map(at).join(' ')}`);
    else if (s.kind === 'Z') out.push('xe');
  }
  return out.join('');
}

/** Does a page carry more drawing than text? Such pages go out as page images in the
 * editable export — reconstructing their shapes as Word drawing objects turns them into
 * garbage, while their text labels would sit in a picture of nothing. */
export function drawingLike(infos: ObjectInfo[], pageArea: number): boolean {
  const paths = infos.filter((o) => o.kind === 'path');
  const texts = infos.filter((o) => o.kind === 'text' && o.text).length;
  if (paths.some((o) => o.bbox.w * o.bbox.h > pageArea * 0.12)) return true;
  return paths.length >= 10 && paths.length > texts;
}

/** Colour and weight of the content object a line sits in (by containment of its centre). */
export function decorateLines(lines: PositionedLine[], infos: ObjectInfo[]): PositionedLine[] {
  const texts = infos.filter((o) => o.kind === 'text' && o.text);
  return lines.map((l) => {
    const centre = { x: l.x + l.w / 2, y: l.y - l.size / 2 };
    // Object boxes are user-space, y growing upwards: bbox.y is the bottom edge.
    const hit = texts.find((o) => centre.x >= o.bbox.x && centre.x <= o.bbox.x + o.bbox.w && centre.y >= o.bbox.y && centre.y <= o.bbox.y + o.bbox.h);
    if (!hit) return l;
    return {
      ...l,
      ...(hit.fill ? { color: hit.fill } : {}),
      ...(hit.fontName ? { bold: /bold|black|heavy|semibold/i.test(hit.fontName), italic: /italic|oblique/i.test(hit.fontName) } : {}),
    };
  });
}

// ---------------------------------------------------------------- from real pages

import { PDFDict, PDFName, PDFRawStream, type PDFPage } from '@cantoo/pdf-lib';
import type { PageContent } from '../content/page';
import { describeObjects } from '../content/page';
import { readImage } from '../optimize';
import { crc32 } from '../zip';
import { isName } from '../content/syntax';

/** RGBA pixels to a PNG (zlib via the platform's CompressionStream, no dependency). */
export async function pngFromRgba(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const channels = 4;
  const raw = new Uint8Array((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * channels + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = y * (width * channels + 1) + 1 + x * channels;
      raw.set(rgba.subarray(s, s + channels), d);
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  const idat = new Uint8Array(await new Response(stream).arrayBuffer());
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** RGB pixels as a PNG (three-channel wrapper). */
export async function pngFromRgb(rgb: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = rgb[i * 3];
    rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  return pngFromRgba(rgba, width, height);
}

/** The non-text parts of one page: vector shapes and images, with placement and colour. */
export async function artFromPage(pc: PageContent, page: PDFPage): Promise<PageArt> {
  const infos = describeObjects(pc);
  const shapes: ArtShape[] = [];
  const images: ArtImage[] = [];
  const xobjects = page.node.Resources()?.lookup(PDFName.of('XObject'));
  for (const [id, o] of pc.objects.entries()) {
    const info = infos[id];
    if (o.kind === 'image') {
      const nameOp = o.ops.find((op) => op.op === 'Do');
      const key = nameOp && isName(nameOp.args[0]) ? nameOp.args[0].v : '';
      const dict = xobjects instanceof PDFDict ? xobjects.lookup(PDFName.of(key)) : undefined;
      if (!(dict instanceof PDFRawStream)) continue;
      const read = readImage(dict);
      if (!read) continue;
      if ('jpeg' in read.src) images.push({ id, rect: o.bbox, data: read.src.jpeg, png: false });
      else if ('rgb' in read.src) images.push({ id, rect: o.bbox, data: await pngFromRgb(read.src.rgb, read.src.width, read.src.height), png: true });
    } else if (o.kind === 'path') {
      const segs = pathPointsOf(o.ops, o.state.ctm);
      if (!segs.length) continue;
      const kind = classifyPath(segs);
      const rect = info.bbox;
      // Freeform shapes (curves and polygons) reconstruct badly in Word — out they stay.
      if (kind === 'poly') continue;
      if (kind !== 'line' && rect.w * rect.h < 0.5) continue;
      // A shape that fills a quarter of the page is a plan wall or a background: as a Word
      // rectangle its hollow interior would come out solid — leave it to the design copy.
      const media = page.getMediaBox();
      if (kind !== 'line' && rect.w * rect.h > media.width * media.height * 0.25) continue;
      const shape: ArtShape = {
        kind,
        rect,
        ...(info.fill ? { fill: info.fill } : {}),
        ...(info.stroke ? { stroke: info.stroke } : {}),
        ...(info.lineWidth ? { lineWidth: info.lineWidth } : {}),
      };
      shapes.push(shape);
    }
  }
  if (shapes.length > 400) shapes.length = 400;
  if (images.length > 100) images.length = 100;
  return { shapes, images };
}
