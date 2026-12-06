/**
 * Page orientation for "Auto-rotate pages": how many clockwise quarter turns
 * make a page's text upright.
 *
 * Pages with a text layer are judged by the direction of their text, which
 * pdf.js reports with every text item: no rendering needed. Scanned pages are
 * rendered and judged from the picture: text lines give a sharp projection
 * profile along their direction (horizontal or vertical), and Latin text has
 * many more ascenders than descenders (upright or upside down). When the
 * picture leaves 0° and 180° (or 90° and 270°) open, an optional recogniser
 * reads a strip both ways and the reading with the higher confidence wins.
 *
 * Tesseract's own orientation detection (OSD) would need the legacy engine and
 * osd.traineddata, which the app does not load; this needs only the LSTM model
 * that OCR already uses, and usually not even that.
 */
import { binarize, crop, downscale, rotateQuarter, rotateRaster, toGray, transpose, type Gray, type Raster } from './raster';
import { detectSkew, uprightness } from './skew';
import { components } from './cleanup';
import type { OcrPage } from './types';

/** A pdf.js text item: its string and text matrix in user space. */
export interface TextItemLike {
  str: string;
  transform: number[];
}

/**
 * Clockwise quarter turns to add to the page's /Rotate so that most of its text
 * reads left to right, or null if the page has too little text to tell.
 */
export function turnsFromText(items: TextItemLike[], pageRotate: number): number | null {
  const weight = [0, 0, 0, 0];
  for (const it of items) {
    const n = it.str.trim().length;
    if (!n || it.transform.length < 4) continue;
    const [a, b] = it.transform;
    if (!a && !b) continue;
    // Counter-clockwise quarter of the baseline direction in user space (y up).
    const k = (((Math.round(Math.atan2(b, a) / (Math.PI / 2)) % 4) + 4) % 4);
    weight[k] += n;
  }
  const total = weight.reduce((s, v) => s + v, 0);
  if (total < 10) return null;
  const k = weight.indexOf(Math.max(...weight));
  if (weight[k] < total * 0.6) return null;
  // Text running k quarters counter-clockwise is upright when the page is shown turned k quarters clockwise.
  return (((k * 90 - pageRotate) / 90) % 4 + 4) % 4;
}

/** Recognise an image (for the optional OCR probe). */
export type Probe = (img: Raster) => Promise<OcrPage>;

export interface OrientationResult {
  /** Clockwise quarter turns that make the image upright; null if it cannot be told (no text, a photo). */
  turns: number | null;
  /** How it was decided. */
  method: 'layout' | 'ocr' | 'none';
}

const grayToRaster = (g: Gray): Raster => {
  const data = new Uint8ClampedArray(g.width * g.height * 4);
  for (let i = 0, o = 0; i < g.data.length; i++, o += 4) {
    data[o] = data[o + 1] = data[o + 2] = g.data[i];
    data[o + 3] = 255;
  }
  return { width: g.width, height: g.height, data };
};

/** How well a recognised strip reads: confident words of more than one letter. */
export function readability(p: OcrPage): number {
  const words = p.lines.flatMap((l) => l.words).filter((w) => w.text.trim().length > 1);
  return words.reduce((s, w) => s + w.conf, 0) / Math.sqrt(words.length + 1);
}

/** The ink mask without blobs that touch the image edges (scanner borders, shadows, cut-off pictures). */
export function withoutEdgeBlobs(bin: Gray): Gray {
  const { width: w, height: h } = bin;
  const { labels, box } = components(bin);
  const out = bin.data.slice();
  for (let i = 0; i < out.length; i++) {
    const l = labels[i];
    if (!l) continue;
    const [x0, y0, x1, y1] = box[l];
    if (x0 === 0 || y0 === 0 || x1 === w || y1 === h) out[i] = 0;
  }
  return { width: w, height: h, data: out };
}

/**
 * Whether the ink looks like text: most of it in many small blobs (letters,
 * words) rather than in a few big ones (photos, drawings). `dpi` is the mask's resolution.
 */
export function textLike(bin: Gray, dpi: number): boolean {
  const { size, box } = components(bin);
  const max = dpi * 0.6;
  let small = 0;
  let inSmall = 0;
  let total = 0;
  for (let i = 1; i < size.length; i++) {
    const [x0, y0, x1, y1] = box[i];
    total += size[i];
    if (Math.min(x1 - x0, y1 - y0) <= max && Math.max(x1 - x0, y1 - y0) >= 2) {
      small++;
      inSmall += size[i];
    }
  }
  return small >= 20 && inSmall >= total * 0.5;
}

/**
 * Orientation of a rendered page. `dpi` is the resolution it was rendered at.
 * Works on a copy reduced to about 150 dpi.
 */
export async function detectOrientation(img: Raster, dpi: number, probe?: Probe): Promise<OrientationResult> {
  const f = Math.max(1, Math.round(dpi / 150));
  const gray = downscale(toGray(img), f);
  const small = downscale(gray, 2);
  const bin = withoutEdgeBlobs(binarize(small));
  let ink = 0;
  for (const v of bin.data) ink += v;
  if (ink < bin.data.length * 0.001 || !textLike(bin, dpi / f / 2)) return { turns: null, method: 'none' };

  // Line direction: text lines give a much sharper projection one way than the other.
  const h = detectSkew(bin);
  const v = detectSkew(transpose(bin));
  if (Math.max(h.confidence, v.confidence) < 0.05) return { turns: null, method: 'none' };
  const vertical = v.confidence > h.confidence * 1.3;
  if (!vertical && !(h.confidence > v.confidence * 1.3)) return { turns: null, method: 'none' };
  const q = vertical ? 1 : 0;

  // Straighten small skews before judging ascenders against descenders.
  let upright = rotateQuarter(grayToRaster(gray), q);
  const skew = (vertical ? v : h).angle;
  if (Math.abs(skew) >= 0.5) upright = rotateRaster(upright, -(vertical ? -skew : skew));
  const up = uprightness(withoutEdgeBlobs(binarize(toGray(upright))));
  if (up.vote === 1) return { turns: q, method: 'layout' };
  if (up.vote === -1) return { turns: q + 2, method: 'layout' };

  if (probe) {
    // A strip across the middle, read both ways.
    const w = Math.min(upright.width, Math.round(upright.width * 0.9));
    const hh = Math.min(upright.height, Math.round(upright.height * 0.4));
    const strip = crop(upright, { x0: (upright.width - w) / 2, y0: (upright.height - hh) / 2, x1: (upright.width + w) / 2, y1: (upright.height + hh) / 2 });
    const a = readability(await probe(strip));
    const b = readability(await probe(rotateQuarter(strip, 2)));
    if (Math.max(a, b) > 0 && (a > b * 1.15 || b > a * 1.15)) return { turns: a >= b ? q : q + 2, method: 'ocr' };
  }
  // Upright or upside down is unclear: leave horizontal text as it is.
  return { turns: vertical ? null : 0, method: 'none' };
}
