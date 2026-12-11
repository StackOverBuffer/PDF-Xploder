/**
 * Appearance streams for annotations. Each annotation is drawn into a Form
 * XObject in page user space; the same XObject serves as the /AP of a native
 * PDF annotation, or is painted straight into the page content when flattening.
 */
import { CALLOUT_WIDTH, calloutArrow, calloutLine } from './callout';
import {
  LineCapStyle,
  LineJoinStyle,
  PDFDocument,
  PDFEmbeddedPage,
  PDFFont,
  PDFImage,
  PDFName,
  PDFOperator,
  PDFRef,
  appendBezierCurve,
  closePath,
  degrees,
  drawEllipse,
  drawImage,
  drawPage,
  drawRectangle,
  drawText,
  fill,
  fillAndStroke,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  setFillingColor,
  setGraphicsState,
  setLineCap,
  setLineJoin,
  setLineWidth,
  setStrokingColor,
  stroke,
  type Color,
} from '@cantoo/pdf-lib';
import { hexToRgb } from './color';
import { frameGeom, pdfRectToView, pdfToView, viewRectToPdf, viewToPdf } from './geometry';
import { formatMeasure, labelAnchor, measuredValue, type Measure } from './measure';
import { useLang } from './i18n';
import { cloudEdges, cloudRadius } from './annotGeom';
import type { Annotation, PageGeom, Pt, Rect } from './types';
import { NOTE_SIZE } from './types';
import { fromBase64, keepsAppearance } from './foreignAppearance';
import { keptAppearance } from './foreignKeys';

/** Text shaping: how a string is split over fonts and how wide it is. */
export interface TextEngine {
  runs(text: string): { font: PDFFont; text: string }[];
  width(text: string, size: number): number;
}

/** Engine using one font, replacing characters it cannot encode with '?'. */
export function singleFontEngine(font: PDFFont): TextEngine {
  const supported = new Set(font.getCharacterSet());
  const clean = (t: string) => [...t].map((ch) => (supported.has(ch.codePointAt(0)!) ? ch : '?')).join('');
  return {
    runs: (text) => [{ font, text: clean(text) }],
    width: (text, size) => font.widthOfTextAtSize(clean(text), size),
  };
}

/** Greedy word wrap, honouring explicit newlines. */
export function wrapLines(engine: TextEngine, text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const w of para.split(/(\s+)/)) {
      const candidate = line + w;
      if (line && engine.width(candidate.trimEnd(), size) > maxWidth) {
        lines.push(line.trimEnd());
        line = w.trimStart();
      } else {
        line = candidate;
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

/** Collects content-stream operators plus the resources they reference. */
export class Canvas {
  readonly ops: PDFOperator[] = [];
  private fonts = new Map<PDFFont, string>();
  private images = new Map<PDFImage | PDFEmbeddedPage, string>();
  private gstates = new Map<string, { name: string; ca: number; CA: number; BM?: string }>();

  private gs(opacity: number, blend?: 'Multiply'): string | undefined {
    if (opacity >= 1 && !blend) return undefined;
    const key = `${opacity}:${blend ?? ''}`;
    let g = this.gstates.get(key);
    if (!g) {
      g = { name: `GS${this.gstates.size}`, ca: opacity, CA: opacity, BM: blend };
      this.gstates.set(key, g);
    }
    return g.name;
  }

  private fontName(f: PDFFont): string {
    if (!this.fonts.has(f)) this.fonts.set(f, `F${this.fonts.size}`);
    return this.fonts.get(f)!;
  }

  rect(r: Rect, o: { stroke?: string; fill?: string | null; width?: number; opacity?: number; blend?: 'Multiply'; dash?: number[] }) {
    this.ops.push(
      ...drawRectangle({
        x: r.x, y: r.y, width: r.w, height: r.h,
        borderWidth: o.stroke ? o.width ?? 1 : 0,
        borderColor: o.stroke ? hexToRgb(o.stroke) : undefined,
        color: o.fill ? hexToRgb(o.fill) : undefined,
        borderDashArray: o.dash,
        rotate: degrees(0), xSkew: degrees(0), ySkew: degrees(0),
        graphicsState: this.gs(o.opacity ?? 1, o.blend),
      }),
    );
  }

  ellipse(r: Rect, o: { stroke: string; fill: string | null; width: number; opacity: number }) {
    this.ops.push(
      ...drawEllipse({
        x: r.x + r.w / 2, y: r.y + r.h / 2, xScale: r.w / 2, yScale: r.h / 2,
        borderWidth: o.width, borderColor: hexToRgb(o.stroke),
        color: o.fill ? hexToRgb(o.fill) : undefined,
        graphicsState: this.gs(o.opacity),
      }),
    );
  }

  /** Stroke a polyline (or fill a dot when it has a single point). */
  polyline(points: Pt[], o: { color: string; width: number; opacity: number }) {
    if (!points.length) return;
    const gs = this.gs(o.opacity);
    const color: Color = hexToRgb(o.color);
    this.ops.push(pushGraphicsState());
    if (gs) this.ops.push(setGraphicsState(gs));
    if (points.length === 1) {
      const { x, y } = points[0];
      const r = o.width / 2;
      this.ops.push(setFillingColor(color), ...drawEllipse({ x, y, xScale: r, yScale: r, color, borderColor: undefined, borderWidth: 0 }), popGraphicsState());
      return;
    }
    this.ops.push(setStrokingColor(color), setLineWidth(o.width), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round), moveTo(points[0].x, points[0].y));
    for (const p of points.slice(1)) this.ops.push(lineTo(p.x, p.y));
    this.ops.push(stroke(), popGraphicsState());
  }

  polygonFill(points: Pt[], colorHex: string, opacity = 1) {
    const gs = this.gs(opacity);
    this.ops.push(pushGraphicsState());
    if (gs) this.ops.push(setGraphicsState(gs));
    this.ops.push(setFillingColor(hexToRgb(colorHex)), moveTo(points[0].x, points[0].y));
    for (const p of points.slice(1)) this.ops.push(lineTo(p.x, p.y));
    this.ops.push(closePath(), fill(), popGraphicsState());
  }

  /** Fill and stroke a polygon (open: a polyline). */
  polygon(points: Pt[], o: { color: string; width: number; opacity: number; fill: string | null; close: boolean }) {
    if (points.length < 2) {
      this.polyline(points, { color: o.color, width: o.width, opacity: o.opacity });
      return;
    }
    const gs = this.gs(o.opacity);
    const path: PDFOperator[] = [moveTo(points[0].x, points[0].y), ...points.slice(1).map((p) => lineTo(p.x, p.y))];
    if (o.close) path.push(closePath());
    this.ops.push(pushGraphicsState());
    if (gs) this.ops.push(setGraphicsState(gs));
    if (o.fill) {
      this.ops.push(...path, setFillingColor(hexToRgb(o.fill)), fill());
      this.ops.push(...path, setStrokingColor(hexToRgb(o.color)), setLineWidth(o.width), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round), stroke());
    } else {
      this.ops.push(setStrokingColor(hexToRgb(o.color)), setLineWidth(o.width), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round), ...path, stroke());
    }
    this.ops.push(popGraphicsState());
  }

    /** A "cloudy" border: outward scallops along the outline (see cloudEdges). */
  cloudy(points: Pt[], o: { color: string; width: number; opacity: number; fill: string | null; close: boolean }) {
    const segs = cloudEdges(points, cloudRadius(o.width), o.close);
    if (!segs.length) return;
    const gs = this.gs(o.opacity);
    this.ops.push(pushGraphicsState());
    if (gs) this.ops.push(setGraphicsState(gs));
    const path: PDFOperator[] = [moveTo(segs[0].a.x, segs[0].a.y)];
    for (const s of segs) {
      // A quadratic Bézier a–c–b as a cubic one (control points on the tangents).
      path.push(appendBezierCurve((2 * s.a.x + s.c.x) / 3, (2 * s.a.y + s.c.y) / 3, (s.a.x + 2 * s.c.x) / 3, (s.a.y + 2 * s.c.y) / 3, s.b.x, s.b.y));
    }
    if (o.close) path.push(closePath());
    this.ops.push(setStrokingColor(hexToRgb(o.color)), setLineWidth(o.width), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round), ...path);
    if (o.fill) this.ops.push(setFillingColor(hexToRgb(o.fill)), fillAndStroke());
    else this.ops.push(stroke());
    this.ops.push(popGraphicsState());
  }

  /** Draw one line of text starting at `at` (baseline origin, user space), rotated `angle` degrees CCW. */
  text(engine: TextEngine, line: string, at: Pt, o: { size: number; color: string; opacity: number; angle: number }) {
    const a = (o.angle * Math.PI) / 180;
    let dx = 0;
    for (const run of engine.runs(line)) {
      if (!run.text) continue;
      this.ops.push(
        ...drawText(run.font.encodeText(run.text), {
          font: this.fontName(run.font),
          size: o.size,
          color: hexToRgb(o.color),
          x: at.x + Math.cos(a) * dx,
          y: at.y + Math.sin(a) * dx,
          rotate: degrees(o.angle), xSkew: degrees(0), ySkew: degrees(0),
          graphicsState: this.gs(o.opacity),
        }),
      );
      dx += run.font.widthOfTextAtSize(run.text, o.size);
    }
  }

  image(img: PDFImage, at: Pt, w: number, h: number, angle: number, opacity: number) {
    if (!this.images.has(img)) this.images.set(img, `Im${this.images.size}`);
    this.ops.push(
      ...drawImage(this.images.get(img)!, {
        x: at.x, y: at.y, width: w, height: h,
        rotate: degrees(angle), xSkew: degrees(0), ySkew: degrees(0),
        graphicsState: this.gs(opacity),
      }),
    );
  }

  /** Draw an embedded page (another program's appearance) into `r`, unrotated. */
  page(p: PDFEmbeddedPage, r: Rect, opacity: number) {
    if (!this.images.has(p)) this.images.set(p, `Ap${this.images.size}`);
    this.ops.push(
      ...drawPage(this.images.get(p)!, {
        x: r.x, y: r.y, xScale: r.w / p.width, yScale: r.h / p.height,
        rotate: degrees(0), xSkew: degrees(0), ySkew: degrees(0),
        graphicsState: this.gs(opacity),
      }),
    );
  }

  /** Register the collected drawing as a Form XObject with the given bounding box. */
  toXObject(doc: PDFDocument, bbox: Rect): PDFRef {
    const ctx = doc.context;
    const Font: Record<string, PDFRef> = {};
    this.fonts.forEach((name, f) => (Font[name] = f.ref));
    const XObject: Record<string, PDFRef> = {};
    this.images.forEach((name, img) => (XObject[name] = img.ref));
    const ExtGState: Record<string, unknown> = {};
    this.gstates.forEach((g) => {
      ExtGState[g.name] = g.BM ? { Type: 'ExtGState', ca: g.ca, CA: g.CA, BM: PDFName.of(g.BM) } : { Type: 'ExtGState', ca: g.ca, CA: g.CA };
    });
    const stream = ctx.formXObject(this.ops, {
      BBox: [bbox.x, bbox.y, bbox.x + bbox.w, bbox.y + bbox.h],
      Matrix: [1, 0, 0, 1, 0, 0],
      Resources: { Font, XObject, ExtGState } as never,
    });
    return ctx.register(stream);
  }
}

// ---------------------------------------------------------------- bounds

const pad = (r: Rect, p: number): Rect => ({ x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p });

function boundsOf(points: Pt[]): Rect {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function unionRects(rects: Rect[]): Rect {
  return boundsOf(rects.flatMap((r) => [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y + r.h }]));
}

export function arrowHeadPoints(p1: Pt, p2: Pt, width: number): [Pt, Pt] {
  const ang = Math.atan2(p2.y - p1.y, p2.x - p1.x);
  const len = Math.max(8, width * 4);
  const pts = [-1, 1].map((s) => {
    const t = ang + Math.PI + s * (Math.PI / 7);
    return { x: p2.x + Math.cos(t) * len, y: p2.y + Math.sin(t) * len };
  });
  return [pts[0], pts[1]];
}

/** User-space rectangle an annotation occupies (its /Rect and appearance BBox). */
/** Measurement label: text, font size and where it sits (a page-upright box, user space). */
const LABEL_SIZE = 9;
export function measureLabel(a: Annotation, g: PageGeom): { text: string; box: Rect; at: Pt } | null {
  const m: Measure | undefined = 'measure' in a ? a.measure : undefined;
  if (!m) return null;
  const pts = a.type === 'line' || a.type === 'arrow' ? [a.p1, a.p2] : 'vertices' in a ? a.vertices : [];
  const text = formatMeasure(m.kind, measuredValue(m.kind, pts, m.scale), m.scale.unit, useLang.getState().lang);
  const anchor = labelAnchor(m.kind, pts.map((p) => pdfToView(g, p)));
  const w = text.length * LABEL_SIZE * 0.56 + LABEL_SIZE * 0.8;
  const h = LABEL_SIZE * 1.5;
  const view = { left: anchor.x - w / 2, top: anchor.y - LABEL_SIZE * 0.9, width: w, height: h };
  return { text, box: viewRectToPdf(g, view), at: viewToPdf(g, { x: anchor.x, y: anchor.y + LABEL_SIZE * 0.35 }) };
}

export function annotationRect(a: Annotation, g: PageGeom): Rect {
  const label = measureLabel(a, g);
  const r = annotationShapeRect(a, g);
  return label ? unionRects([r, label.box]) : r;
}

function annotationShapeRect(a: Annotation, g: PageGeom): Rect {
  switch (a.type) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
      return pad(unionRects(a.rects), 1);
    case 'ink':
      return pad(boundsOf(a.paths.flat()), a.width / 2 + 1);
    case 'line':
      return pad(boundsOf([a.p1, a.p2]), a.width / 2 + 1);
    case 'arrow':
      return pad(boundsOf([a.p1, a.p2, ...arrowHeadPoints(a.p1, a.p2, a.width)]), a.width / 2 + 1);
    case 'polygon':
    case 'polyline':
      return pad(boundsOf(a.vertices), a.width / 2 + 1);
    case 'cloud': {
      const segs = cloudEdges(a.vertices, cloudRadius(a.width), true);
      const pts = segs.flatMap((s) => [s.a, s.b, s.c]);
      return pad(boundsOf(pts), a.width / 2 + 1);
    }
    case 'rect':
    case 'ellipse':
      return pad(a.rect, a.width / 2);
    case 'stamp':
      // Our stamps' 3 pt frame reaches over the rect; another program's drawing fits it.
      return a.appearance ? a.rect : pad(a.rect, 1.5);
    case 'note': {
      const v = pdfToView(g, a.at);
      return boundsOf([a.at, viewToPdf(g, { x: v.x + NOTE_SIZE, y: v.y + NOTE_SIZE })]);
    }
    case 'text': {
      // A callout's line and arrowhead lie outside the box.
      const line = a.callout ? calloutLine(a.rect, a.callout) : [];
      if (!line.length) return a.rect;
      return unionRects([a.rect, pad(boundsOf([...line, ...calloutArrow(line[1], line[0], CALLOUT_WIDTH)]), CALLOUT_WIDTH)]);
    }
    default:
      return a.rect;
  }
}

// ---------------------------------------------------------------- drawing

export interface DrawContext {
  doc: PDFDocument;
  engine: TextEngine;
  bold: TextEngine;
  /** Embedded images, cached by data URL. */
  images: Map<string, PDFImage>;
  /** Embedded stamp appearances (see StampAnnot.appearance), cached by their data. */
  pages?: Map<string, PDFEmbeddedPage>;
}

function dataUrlBytes(src: string): { bytes: Uint8Array; png: boolean } {
  const [head, data] = src.split(',');
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return { bytes: out, png: head.includes('image/png') };
}

async function embedImage(ctx: DrawContext, src: string): Promise<PDFImage> {
  let img = ctx.images.get(src);
  if (!img) {
    const { bytes, png } = dataUrlBytes(src);
    img = png ? await ctx.doc.embedPng(bytes) : await ctx.doc.embedJpg(bytes);
    ctx.images.set(src, img);
  }
  return img;
}

/** Map a view-space point of `frame` to user space and draw a line between two of them. */
function viewLine(c: Canvas, frame: PageGeom, a: Pt, b: Pt, color: string, width: number, opacity: number) {
  c.polyline([viewToPdf(frame, a), viewToPdf(frame, b)], { color, width, opacity });
}

export interface AppearanceOptions {
  /** Draw redaction marks as solid black (when applying them) instead of as a preview outline. */
  burnRedactions?: boolean;
  /** The acting user, written as the /T of the review status annotation (see annotIO). */
  author?: string;
  /** A flattened copy has no editable comments left, so it gets no status annotations either. */
  flatten?: boolean;
  /** false: no private model (/AwesomePDF…) is written, as after Sanitize removed hidden data. */
  privateData?: boolean;
}

/** Another program's drawing (a one-page PDF, base64), embedded once per document. */
async function embedAppearance(ctx: DrawContext, appearance: string) {
  ctx.pages ??= new Map();
  let p = ctx.pages.get(appearance);
  if (!p) {
    [p] = await ctx.doc.embedPdf(fromBase64(appearance), [0]);
    ctx.pages.set(appearance, p);
  }
  return p;
}

/** Build the appearance of an annotation; returns the XObject and the rect it covers. */
export async function buildAppearance(
  ctx: DrawContext,
  a: Annotation,
  g: PageGeom,
  opts: AppearanceOptions = {},
): Promise<{ ref: PDFRef; rect: Rect }> {
  const c = new Canvas();
  // Another program's drawing the model cannot reproduce (a squiggle, closed arrows, a
  // dashed border…): kept while the annotation is unchanged.
  const kept = keptAppearance(a);
  if (kept) {
    c.page(await embedAppearance(ctx, kept.ap), kept.rect, 1);
    return { ref: c.toXObject(ctx.doc, kept.rect), rect: kept.rect };
  }
  const op = a.opacity;
  switch (a.type) {
    case 'highlight':
      for (const r of a.rects) c.rect(r, { fill: a.color, opacity: op, blend: 'Multiply' });
      break;
    case 'underline':
    case 'strikeout': {
      const fg = frameGeom(g, a.rot);
      for (const r of a.rects) {
        const v = pdfRectToView(fg, r);
        const y = a.type === 'underline' ? v.top + v.height * 0.94 : v.top + v.height * 0.55;
        viewLine(c, fg, { x: v.left, y }, { x: v.left + v.width, y }, a.color, Math.max(0.8, v.height * 0.07), op);
      }
      break;
    }
    case 'ink':
      for (const path of a.paths) c.polyline(path, { color: a.color, width: a.width, opacity: op });
      break;
    case 'rect':
      c.rect(a.rect, { stroke: a.color, fill: a.fill, width: a.width, opacity: op });
      break;
    case 'ellipse':
      c.ellipse(a.rect, { stroke: a.color, fill: a.fill, width: a.width, opacity: op });
      break;
    case 'line':
    case 'arrow':
      c.polyline([a.p1, a.p2], { color: a.color, width: a.width, opacity: op });
      if (a.type === 'arrow') {
        const [h1, h2] = arrowHeadPoints(a.p1, a.p2, a.width);
        c.polyline([h1, a.p2, h2], { color: a.color, width: a.width, opacity: op });
      }
      if (a.measure) {
        // Ticks across the ends, as on dimension lines.
        const l = Math.hypot(a.p2.x - a.p1.x, a.p2.y - a.p1.y) || 1;
        const n = { x: (-(a.p2.y - a.p1.y) / l) * 5, y: ((a.p2.x - a.p1.x) / l) * 5 };
        for (const p of [a.p1, a.p2]) c.polyline([{ x: p.x - n.x, y: p.y - n.y }, { x: p.x + n.x, y: p.y + n.y }], { color: a.color, width: a.width, opacity: op });
      }
      break;
    case 'polygon':
    case 'polyline':
      c.polygon(a.vertices, { color: a.color, width: a.width, opacity: op, fill: a.fill, close: a.type === 'polygon' });
      break;
    case 'cloud':
      c.cloudy(a.vertices, { color: a.color, width: a.width, opacity: op, fill: a.fill, close: true });
      break;
    case 'text': {
      if (keepsAppearance(a)) {
        c.page(await embedAppearance(ctx, a.appearance), a.rect, op);
        break;
      }
      const fg = frameGeom(g, a.rot);
      const v = pdfRectToView(fg, a.rect);
      if (a.callout) c.rect(a.rect, { fill: '#ffffff', opacity: op });
      if (a.border) c.rect(a.rect, { stroke: a.color, width: 1, opacity: op });
      const line = a.callout ? calloutLine(a.rect, a.callout) : [];
      if (line.length) {
        const [h1, h2] = calloutArrow(line[1], line[0], CALLOUT_WIDTH);
        c.polyline(line, { color: a.color, width: CALLOUT_WIDTH, opacity: op });
        c.polyline([h1, line[0], h2], { color: a.color, width: CALLOUT_WIDTH, opacity: op });
      }
      const p = 4;
      const lh = a.fontSize * 1.2;
      wrapLines(ctx.engine, a.text, a.fontSize, v.width - p * 2).forEach((line, i) => {
        const baseline = v.top + p + a.fontSize * 0.9 + i * lh;
        if (line && baseline <= v.top + v.height + a.fontSize * 0.3) {
          c.text(ctx.engine, line, viewToPdf(fg, { x: v.left + p, y: baseline }), { size: a.fontSize, color: a.color, opacity: op, angle: fg.rotation });
        }
      });
      break;
    }
    case 'stamp': {
      if (a.appearance) {
        c.page(await embedAppearance(ctx, a.appearance), a.rect, op);
        break;
      }
      const fg = frameGeom(g, a.rot);
      const v = pdfRectToView(fg, a.rect);
      if (a.kind) {
        // A Fill & Sign mark: the glyph fills the rect in the stamp's own frame, no box.
        const w = Math.max(1.5, Math.min(v.width, v.height) * 0.14);
        const P = (fx: number, fy: number): Pt => ({ x: v.left + fx * v.width, y: v.top + fy * v.height });
        const strokes = a.kind === 'check'
          ? [[P(0.2, 0.55), P(0.38, 0.8), P(0.85, 0.2)]]
          : [[P(0.2, 0.2), P(0.8, 0.8)], [P(0.8, 0.2), P(0.2, 0.8)]];
        for (const pts of strokes) c.polyline(pts.map((p) => viewToPdf(fg, p)), { color: a.color, width: w, opacity: op });
        break;
      }
      c.rect(a.rect, { stroke: a.color, width: 3, opacity: op });
      const label = a.label.toUpperCase();
      let size = v.height * 0.55;
      const tw = ctx.bold.width(label, size);
      if (tw > v.width * 0.9) size *= (v.width * 0.9) / tw;
      const w = ctx.bold.width(label, size);
      c.text(ctx.bold, label, viewToPdf(fg, { x: v.left + (v.width - w) / 2, y: v.top + v.height / 2 + size * 0.35 }), { size, color: a.color, opacity: op, angle: fg.rotation });
      break;
    }
    case 'image': {
      const fg = frameGeom(g, a.rot);
      const v = pdfRectToView(fg, a.rect);
      const img = await embedImage(ctx, a.src);
      c.image(img, viewToPdf(fg, { x: v.left, y: v.top + v.height }), v.width, v.height, fg.rotation, op);
      break;
    }
    case 'redact':
      if (opts.burnRedactions) c.rect(a.rect, { fill: '#000000' });
      else c.rect(a.rect, { stroke: '#d50000', fill: '#000000', width: 1.5, opacity: 0.35, dash: [4, 2] });
      break;
    case 'note': {
      // A speech bubble drawn in the note's own upright frame.
      const o = pdfToView(g, a.at);
      const s = NOTE_SIZE / 20;
      const P = (x: number, y: number) => viewToPdf(g, { x: o.x + x * s, y: o.y + y * s });
      const bubble = [P(1.5, 1), P(18.5, 1), P(18.5, 14), P(7, 14), P(2.5, 18.5), P(2.5, 14), P(1.5, 14)];
      c.polygonFill(bubble, a.color);
      c.polyline([...bubble, bubble[0]], { color: '#5d4037', width: 1, opacity: 1 });
      c.polyline([P(5, 5.5), P(15, 5.5)], { color: '#5d4037', width: 1, opacity: 1 });
      c.polyline([P(5, 9.5), P(12, 9.5)], { color: '#5d4037', width: 1, opacity: 1 });
      break;
    }
  }
  // Measurements show their value on a white box.
  const label = measureLabel(a, g);
  if (label) {
    c.rect(label.box, { stroke: a.color, fill: '#ffffff', width: 0.5, opacity: Math.max(op, 0.9) });
    const w = ctx.engine.width(label.text, LABEL_SIZE);
    const at = pdfToView(g, label.at);
    c.text(ctx.engine, label.text, viewToPdf(g, { x: at.x - w / 2, y: at.y }), { size: LABEL_SIZE, color: a.color, opacity: 1, angle: g.rotation });
  }
  const rect = annotationRect(a, g);
  return { ref: c.toXObject(ctx.doc, rect), rect };
}
