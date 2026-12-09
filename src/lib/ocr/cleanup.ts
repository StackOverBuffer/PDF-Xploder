/**
 * Scan clean-up on plain pixel buffers: straightening a skewed scan, brightness
 * and contrast, adaptive (Sauvola) thresholding to black and white, speck
 * removal (small isolated connected components) and removal of dark scanner
 * borders. Runs without a DOM, so the same code cleans the preview, the page
 * images and the tests. Turning pages upright is a change of the page rotation,
 * not of the pixels: see orientation.ts.
 */
import { binarize, downscale, median, pageBackground, rotateRaster, toGray, transpose, type Box, type Gray, type Raster, type RGB } from './raster';
import { detectSkew } from './skew';

export interface CleanupOptions {
  /** −100 … 100 (0 leaves the image alone). */
  brightness: number;
  /** −100 … 100 (0 leaves the image alone). */
  contrast: number;
  /** Black and white by adaptive threshold. */
  binarize: boolean;
  /** Remove isolated specks up to this diameter in millimetres (0: off). */
  speckSize: number;
  /** Paint dark areas that run in from the image edges (scanner lid, page shadow) in the paper colour. */
  removeBorders: boolean;
  /** Straighten text lines that run at a slight angle (up to 15°), found automatically. */
  deskew: boolean;
  /** Turn pages upright (quarter turns of the page rotation), found automatically. */
  rotate: boolean;
  /** Cut the page to the edges of the paper where the scanner background around it differs from the paper. */
  cropToPaper: boolean;
}

export const DEFAULT_CLEANUP: CleanupOptions = { brightness: 0, contrast: 0, binarize: true, speckSize: 0.6, removeBorders: true, deskew: true, rotate: true, cropToPaper: true };

/** Whether the options change anything at all. */
export const cleanupDoesSomething = (o: CleanupOptions) =>
  o.binarize || o.removeBorders || o.deskew || o.rotate || o.cropToPaper || o.speckSize > 0 || o.brightness !== 0 || o.contrast !== 0;

/** The pixels within `d` of the image edges. */
function ring(width: number, height: number, d: number, at: (i: number) => void) {
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) if (x < d || y < d || x >= width - d || y >= height - d) at(y * width + x);
}

/** Median colour of the outermost pixels: the scanner background where the paper does not reach the edges. */
export function edgeColour(img: Raster): RGB {
  const c: number[][] = [[], [], []];
  const step = Math.max(1, Math.round((img.width + img.height) / 2000));
  let k = 0;
  ring(img.width, img.height, 2, (i) => {
    if (k++ % step) return;
    for (let j = 0; j < 3; j++) c[j].push(img.data[i * 4 + j]);
  });
  return c.map((v) => median(v)) as RGB;
}

/**
 * The paper in a scan, as a box in its pixels, when it lies on a background
 * that differs clearly from the paper (a dark or grey scanner lid, a table
 * under a photographed page). Null when the whole picture is paper, when the
 * paper and the background look alike, or when no clear sheet stands out.
 * `dpi` is the image's resolution.
 */
export function paperBox(img: Raster, dpi: number): Box | null {
  const f = Math.max(1, Math.round(dpi / 50));
  const g = downscale(toGray(img), f);
  const { width: w, height: h, data } = g;
  if (w < 20 || h < 20) return null;
  // The background all round the edges...
  const edge: number[] = [];
  ring(w, h, 2, (i) => edge.push(data[i]));
  const bg = median(edge);
  if (edge.filter((v) => Math.abs(v - bg) <= 25).length < edge.length * 0.8) return null;
  // ...and the paper in the middle must be told apart.
  const centre: number[] = [];
  for (let y = Math.floor(h * 0.3); y < h * 0.7; y++) for (let x = Math.floor(w * 0.3); x < w * 0.7; x++) centre.push(data[y * w + x]);
  const paper = pageBackgroundGray(centre);
  if (Math.abs(paper - bg) < 35) return null;
  // Background: what is reached from the edges through pixels nearer the background's grey than the paper's.
  const isBg = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let top = 0;
  const push = (p: number) => {
    if (!isBg[p] && Math.abs(data[p] - bg) < Math.abs(data[p] - paper)) {
      isBg[p] = 1;
      stack[top++] = p;
    }
  };
  ring(w, h, 1, push);
  while (top) {
    const p = stack[--top];
    const x = p % w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w);
    if (p < (h - 1) * w) push(p + w);
  }
  const sheet = new Uint8Array(w * h);
  for (let i = 0; i < sheet.length; i++) sheet[i] = isBg[i] ? 0 : 1;
  const { size, box } = components({ width: w, height: h, data: sheet });
  let best = 0;
  for (let i = 1; i < size.length; i++) if (size[i] > size[best]) best = i;
  if (!best) return null;
  const [x0, y0, x1, y1] = box[best];
  // A sheet, not a scrap: most of the picture, and filling most of its own box.
  if ((x1 - x0) * (y1 - y0) < w * h * 0.2 || size[best] < (x1 - x0) * (y1 - y0) * 0.7) return null;
  // Nothing to cut: the paper reaches (nearly) every edge.
  const margin = Math.max(1, Math.round(Math.min(w, h) * 0.01));
  if (x0 < margin && y0 < margin && x1 > w - margin && y1 > h - margin) return null;
  // One small pixel inside, past the soft edge of the sheet.
  return {
    x0: Math.min(img.width, (x0 + 1) * f),
    y0: Math.min(img.height, (y0 + 1) * f),
    x1: Math.max(0, Math.min(img.width, (x1 - 1) * f)),
    y1: Math.max(0, Math.min(img.height, (y1 - 1) * f)),
  };
}

/** The paper's grey among sampled values: the median of the brighter half (text and pictures are darker). */
function pageBackgroundGray(v: number[]): number {
  const m = median(v);
  return median(v.filter((x) => x >= m));
}

/** Smallest skew worth straightening, in degrees: below it, resampling costs more sharpness than it gains. */
export const MIN_DESKEW = 0.2;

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
 * Only the ink that looks like letters and words: components between about
 * 0.03 and 0.6 inch long and not much longer than they are thick. Frames, ruling lines, big display lettering, pictures and textured
 * backgrounds are dropped, since their long straight edges and bands would
 * otherwise outvote the text when judging which way the lines run and how far
 * they are skewed. `dpi` is the mask's resolution.
 */
export function letterInk(bin: Gray, dpi: number): Gray {
  const { box, labels } = components(bin);
  const keep = new Uint8Array(box.length);
  for (let i = 1; i < box.length; i++) {
    const [x0, y0, x1, y1] = box[i];
    const w = x1 - x0;
    const h = y1 - y0;
    const long = Math.max(w, h);
    const thick = Math.max(1, Math.min(w, h));
    keep[i] = long >= Math.max(2, dpi * 0.03) && long <= dpi * 0.6 && long / thick <= 10 ? 1 : 0;
  }
  const out = new Uint8Array(bin.data.length);
  for (let p = 0; p < out.length; p++) out[p] = keep[labels[p]];
  return { width: bin.width, height: bin.height, data: out };
}

/**
 * How far a scan's text lines run off straight, in degrees clockwise (rotate by
 * −angle to straighten), or 0 when there is no clear skew: too little text, a
 * photo, or lines that are already straight. Lines may run across the image or
 * down it (an image stored turned a quarter). `dpi` is the image's resolution.
 */
export function scanSkew(img: Raster, dpi: number): number {
  const f = Math.max(1, Math.round(dpi / 100));
  const bin = letterInk(withoutEdgeBlobs(binarize(downscale(toGray(img), f))), dpi / f);
  const h = detectSkew(bin);
  const v = detectSkew(transpose(bin));
  // Mirroring across the diagonal turns a clockwise skew into a counter-clockwise one.
  const [angle, confidence] = v.confidence > h.confidence * 1.3 ? [-v.angle, v.confidence] : [h.angle, h.confidence];
  return confidence > 0.05 && Math.abs(angle) >= MIN_DESKEW ? angle : 0;
}

/** Lookup table for brightness (shift) and contrast (stretch about mid-grey). */
export function levelsTable(brightness: number, contrast: number): Uint8ClampedArray {
  const c = Math.max(-100, Math.min(100, contrast)) * 2.55;
  const f = (259 * (c + 255)) / (255 * (259 - c));
  const b = Math.max(-100, Math.min(100, brightness)) * 2.55;
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = f * (v - 128) + 128 + b;
  return lut;
}

/** Apply brightness and contrast to the colour channels (in place). */
export function adjustLevels(r: Raster, brightness: number, contrast: number): Raster {
  if (!brightness && !contrast) return r;
  const lut = levelsTable(brightness, contrast);
  const d = r.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]];
    d[i + 1] = lut[d[i + 1]];
    d[i + 2] = lut[d[i + 2]];
  }
  return r;
}

/**
 * Sauvola's adaptive threshold: a pixel is ink when it is darker than
 * mean · (1 + k · (stddev / 128 − 1)) over a window around it, so text on
 * uneven paper (shadows, yellowing, photographed pages) separates cleanly.
 * Returns an ink mask (1 = ink).
 */
export function adaptiveThreshold(g: Gray, window: number, k = 0.2): Gray {
  const { width: w, height: h, data } = g;
  const W = w + 1;
  // Integral images of values and squares (Float64: sums of squares overflow 32 bits on big scans).
  const sum = new Float64Array(W * (h + 1));
  const sq = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0;
    let rq = 0;
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      rs += v;
      rq += v * v;
      sum[(y + 1) * W + x + 1] = sum[y * W + x + 1] + rs;
      sq[(y + 1) * W + x + 1] = sq[y * W + x + 1] + rq;
    }
  }
  const r = Math.max(1, Math.round(window / 2));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w, x + r + 1);
      const n = (x1 - x0) * (y1 - y0);
      const s = sum[y1 * W + x1] - sum[y0 * W + x1] - sum[y1 * W + x0] + sum[y0 * W + x0];
      const q = sq[y1 * W + x1] - sq[y0 * W + x1] - sq[y1 * W + x0] + sq[y0 * W + x0];
      const m = s / n;
      const sd = Math.sqrt(Math.max(0, q / n - m * m));
      const t = m * (1 + k * (sd / 128 - 1));
      out[y * w + x] = data[y * w + x] <= t ? 1 : 0;
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * Connected components (8-neighbourhood) of an ink mask: a label per pixel
 * (0 = background) and each component's pixel count and bounds.
 */
export function components(mask: Gray): { labels: Int32Array; size: number[]; box: number[][] } {
  const { width: w, height: h, data } = mask;
  const labels = new Int32Array(w * h);
  const size = [0];
  const box: number[][] = [[0, 0, 0, 0]];
  const stack = new Int32Array(w * h);
  let next = 1;
  for (let start = 0; start < data.length; start++) {
    if (!data[start] || labels[start]) continue;
    const id = next++;
    let n = 0;
    let [x0, y0, x1, y1] = [w, h, -1, -1];
    let top = 0;
    stack[top++] = start;
    labels[start] = id;
    while (top) {
      const p = stack[--top];
      n++;
      const px = p % w;
      const py = (p - px) / w;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = py + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = px + dx;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (data[q] && !labels[q]) {
            labels[q] = id;
            stack[top++] = q;
          }
        }
      }
    }
    size.push(n);
    box.push([x0, y0, x1 + 1, y1 + 1]);
  }
  return { labels, size, box };
}

/**
 * Specks: components no wider or taller than `maxDiameter` pixels with no other
 * ink within `isolation` pixels. Dots of i and j, full stops and the like sit
 * next to letters and stay. Returns a mask of the speck pixels.
 */
export function findSpecks(mask: Gray, maxDiameter: number, isolation = Math.max(2, Math.round(maxDiameter * 2))): Gray {
  const { width: w, height: h } = mask;
  const { labels, size, box } = components(mask);
  const out = new Uint8Array(w * h);
  const maxArea = Math.max(1, Math.ceil(maxDiameter * maxDiameter));
  for (let id = 1; id < size.length; id++) {
    const [x0, y0, x1, y1] = box[id];
    if (size[id] > maxArea || x1 - x0 > maxDiameter || y1 - y0 > maxDiameter) continue;
    let alone = true;
    const gx0 = Math.max(0, x0 - isolation);
    const gy0 = Math.max(0, y0 - isolation);
    const gx1 = Math.min(w, x1 + isolation);
    const gy1 = Math.min(h, y1 + isolation);
    scan: for (let y = gy0; y < gy1; y++)
      for (let x = gx0; x < gx1; x++) {
        const l = labels[y * w + x];
        if (l && l !== id) {
          alone = false;
          break scan;
        }
      }
    if (!alone) continue;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (labels[y * w + x] === id) out[y * w + x] = 1;
  }
  return { width: w, height: h, data: out };
}

/**
 * Dark regions connected to the image edges: everything darker than `limit`
 * reachable from an edge pixel through dark pixels (4-neighbourhood).
 * Returns their mask.
 */
export function edgeDarkness(g: Gray, limit: number): Gray {
  const { width: w, height: h, data } = g;
  const out = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let top = 0;
  const push = (p: number) => {
    if (!out[p] && data[p] < limit) {
      out[p] = 1;
      stack[top++] = p;
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (top) {
    const p = stack[--top];
    const x = p % w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w);
    if (p < (h - 1) * w) push(p + w);
  }
  return { width: w, height: h, data: out };
}

/** Grow a mask by `r` pixels in every direction (a square neighbourhood). */
export function dilate(mask: Gray, r: number): Gray {
  if (r < 1) return mask;
  const { width: w, height: h, data } = mask;
  const pass = (src: Uint8Array, len: number, lines: number, at: (line: number, i: number) => number) => {
    const out = new Uint8Array(src.length);
    for (let l = 0; l < lines; l++) {
      // Distance to the nearest set pixel along the line, from both sides.
      let last = -Infinity;
      const near = new Float64Array(len).fill(Infinity);
      for (let i = 0; i < len; i++) {
        if (src[at(l, i)]) last = i;
        near[i] = i - last;
      }
      last = Infinity;
      for (let i = len - 1; i >= 0; i--) {
        if (src[at(l, i)]) last = i;
        if (Math.min(near[i], last - i) <= r) out[at(l, i)] = 1;
      }
    }
    return out;
  };
  const rows = pass(data, w, h, (y, x) => y * w + x);
  return { width: w, height: h, data: pass(rows, h, w, (x, y) => y * w + x) };
}

function paint(r: Raster, mask: Gray, c: RGB) {
  const d = r.data;
  for (let i = 0, o = 0; i < mask.data.length; i++, o += 4)
    if (mask.data[i]) {
      d[o] = c[0];
      d[o + 1] = c[1];
      d[o + 2] = c[2];
      d[o + 3] = 255;
    }
}

export interface CleanupResult {
  /** The cleaned image (RGBA; pure black and white when binarised). */
  image: Raster;
  /** Set when binarised: the ink mask (1 = black), ready to store as a 1-bit image. */
  ink?: Gray;
  /** The skew that was straightened, in degrees clockwise (0: none). */
  skew: number;
  /** The paper's box in the image's pixels (after straightening), when it should be cut to it. */
  paper?: Box;
}

/**
 * Clean a scanned image. `dpi` is its resolution, which sets the threshold
 * window and the speck size in pixels. Straightening keeps the image's size:
 * the corners it turns in are filled with the paper colour.
 */
export function cleanScan(src: Raster, o: CleanupOptions, dpi: number): CleanupResult {
  const skew = o.deskew ? scanSkew(src, dpi) : 0;
  // Turned first, the corners filled like the edges, so the paper and the borders are found as they will stay.
  let img: Raster = skew ? rotateRaster(src, -skew, edgeColour(src)) : { width: src.width, height: src.height, data: src.data.slice() };
  const paper = pageBackground(img);
  const sheet = o.cropToPaper ? paperBox(img, dpi) ?? undefined : undefined;

  let border: Gray | undefined;
  if (o.removeBorders) {
    const g = toGray(img);
    const paperLum = (paper[0] * 299 + paper[1] * 587 + paper[2] * 114) / 1000;
    // Grown a little: the soft edge between border and paper is lighter than the limit but still dark.
    border = dilate(edgeDarkness(g, Math.min(110, paperLum * 0.5)), Math.round(dpi / 50));
    // Paper colour, not white: next to white, the adaptive threshold would take plain paper for ink.
    paint(img, border, paper);
  }
  adjustLevels(img, o.brightness, o.contrast);

  const window = Math.max(15, Math.round(dpi / 6));
  const speckPx = (o.speckSize / 25.4) * dpi;
  if (o.binarize) {
    const ink = adaptiveThreshold(toGray(img), window);
    if (speckPx >= 1) {
      const specks = findSpecks(ink, speckPx);
      for (let i = 0; i < ink.data.length; i++) if (specks.data[i]) ink.data[i] = 0;
    }
    if (border) for (let i = 0; i < ink.data.length; i++) if (border.data[i]) ink.data[i] = 0;
    const d = img.data;
    for (let i = 0, p = 0; i < ink.data.length; i++, p += 4) {
      const v = ink.data[i] ? 0 : 255;
      d[p] = d[p + 1] = d[p + 2] = v;
      d[p + 3] = 255;
    }
    return { image: img, ink, skew, paper: sheet };
  }
  if (speckPx >= 1) {
    const specks = findSpecks(adaptiveThreshold(toGray(img), window), speckPx);
    paint(img, specks, adjustedPaper(paper, o));
  }
  return { image: img, skew, paper: sheet };
}

/** The paper colour after brightness and contrast. */
function adjustedPaper(paper: RGB, o: CleanupOptions): RGB {
  const lut = levelsTable(o.brightness, o.contrast);
  return paper.map((v) => lut[v]) as RGB;
}

/** Pack an ink mask as 1-bit DeviceGray rows (0 = black), as a PDF image stores them. */
export function packBits(ink: Gray): Uint8Array {
  const { width: w, height: h, data } = ink;
  const row = Math.ceil(w / 8);
  const out = new Uint8Array(row * h).fill(0xff);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) if (data[y * w + x]) out[y * row + (x >> 3)] &= ~(0x80 >> (x & 7));
  return out;
}
