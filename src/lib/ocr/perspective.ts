/**
 * Photographed pages: find the four corners of a sheet of paper in a phone
 * photo and straighten it, so the sheet fills a flat, rectangular page as if
 * it had been scanned. Works on plain pixel buffers without a DOM, so the
 * preview, the page images and the tests share it.
 */
import type { Raster } from './raster';

/** A point in an image's pixels (y down). */
export interface Pt {
  x: number;
  y: number;
}

/** The sheet's corners: top left, top right, bottom right, bottom left. */
export type Quad = [Pt, Pt, Pt, Pt];

const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** Area of a polygon (shoelace), always positive. */
export function polygonArea(p: Pt[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i];
    const b = p[(i + 1) % p.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/** Convex hull (Andrew's monotone chain), counter-clockwise in y-up terms, without collinear points. */
export function convexHull(points: Pt[]): Pt[] {
  const p = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const lower: Pt[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: Pt[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/**
 * Four points in the order top left, top right, bottom right, bottom left
 * (clockwise on screen), whatever order they come in: by their angle around
 * their centre, starting with the one nearest the top left.
 */
export function orderQuad(p: Pt[]): Quad {
  const cx = p.reduce((s, q) => s + q.x, 0) / p.length;
  const cy = p.reduce((s, q) => s + q.y, 0) / p.length;
  // atan2 with y down runs clockwise on screen.
  const s = [...p].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let first = 0;
  for (let i = 1; i < 4; i++) if (s[i].x + s[i].y < s[first].x + s[first].y) first = i;
  return [0, 1, 2, 3].map((i) => s[(first + i) % 4]) as Quad;
}

/** Whether the corners make a proper (convex, not folded) four-sided shape. */
export function isConvexQuad(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const c = cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4]);
    if (Math.abs(c) < 1e-9) return false;
    if (sign && Math.sign(c) !== sign) return false;
    sign = Math.sign(c);
  }
  return true;
}

/**
 * Reduce a convex polygon to the four corners that keep most of its area,
 * by dropping the corner that loses least, one at a time. A sheet's outline
 * keeps its real corners: rounded or dog-eared ones lose a sliver only.
 */
export function quadFromHull(hull: Pt[]): Quad | null {
  if (hull.length < 4) return null;
  const p = [...hull];
  while (p.length > 4) {
    let best = 0;
    let loss = Infinity;
    for (let i = 0; i < p.length; i++) {
      const l = Math.abs(cross(p[(i - 1 + p.length) % p.length], p[i], p[(i + 1) % p.length]));
      if (l < loss) {
        loss = l;
        best = i;
      }
    }
    p.splice(best, 1);
  }
  return orderQuad(p);
}

/**
 * Straight sides for a rough quad: a line fitted (least squares, along its
 * main direction) to the outline points near the middle part of each side,
 * the corners where neighbouring lines meet. Cut-off or rounded corners and
 * a few pixels of noise along the edges then do not pull a corner aside.
 * A side with too few points keeps its rough line.
 */
export function refineQuad(q: Quad, outline: Pt[], near: number): Quad {
  const lines = q.map((a, i) => {
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    let n = 0;
    let mx = 0;
    let my = 0;
    const sel: Pt[] = [];
    for (const p of outline) {
      const t = ((p.x - a.x) * ux + (p.y - a.y) * uy) / len;
      const d = Math.abs((p.x - a.x) * uy - (p.y - a.y) * ux);
      if (t > 0.1 && t < 0.9 && d < near) {
        sel.push(p);
        mx += p.x;
        my += p.y;
        n++;
      }
    }
    if (n < 5) return { px: a.x, py: a.y, dx: ux, dy: uy };
    mx /= n;
    my /= n;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (const p of sel) {
      sxx += (p.x - mx) ** 2;
      sxy += (p.x - mx) * (p.y - my);
      syy += (p.y - my) ** 2;
    }
    const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { px: mx, py: my, dx: Math.cos(angle), dy: Math.sin(angle) };
  });
  return q.map((corner, i) => {
    // Corner i lies where side i − 1 (ending there) meets side i (starting there).
    const l1 = lines[(i + 3) % 4];
    const l2 = lines[i];
    const det = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(det) < 1e-6) return corner;
    const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / det;
    return { x: l1.px + t * l1.dx, y: l1.py + t * l1.dy };
  }) as Quad;
}

/** Otsu's threshold over a histogram of 256 bins: the split with the largest between-class variance, and the two class means. */
function otsuSplit(hist: Float64Array): { t: number; lo: number; hi: number } {
  let total = 0;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    sum += i * hist[i];
  }
  let wB = 0;
  let sB = 0;
  let best = -1;
  let r = { t: 128, lo: 0, hi: 255 };
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB;
    const mF = (sum - sB) / wF;
    const v = wB * wF * (mB - mF) ** 2;
    if (v > best) {
      best = v;
      r = { t, lo: mB, hi: mF };
    }
  }
  return r;
}

/** Longest side of the picture the edges are looked for in, in pixels. */
const DETECT_SIDE = 400;

/**
 * The corners of a sheet of paper in a photo, in the photo's pixels: the
 * largest bright, colourless area that stands out clearly from a darker or
 * more colourful background (a desk, a table, a lap) that shows along at
 * least three edges of the picture. Null when no sheet stands out: the paper
 * fills the picture, runs off more than one edge, or lies on something as
 * light as itself.
 */
export function findSheet(img: Raster): Quad | null {
  const f = Math.max(1, Math.ceil(Math.max(img.width, img.height) / DETECT_SIDE));
  const w = Math.floor(img.width / f);
  const h = Math.floor(img.height / f);
  if (w < 16 || h < 16) return null;
  // Paper is light and nearly colourless: brightness less saturation, averaged over f × f blocks.
  const v = new Uint8Array(w * h);
  const hist = new Float64Array(256);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let yy = y * f; yy < y * f + f; yy++)
        for (let xx = x * f; xx < x * f + f; xx++) {
          const o = (yy * img.width + xx) * 4;
          const r = img.data[o];
          const g = img.data[o + 1];
          const b = img.data[o + 2];
          s += (r * 299 + g * 587 + b * 114) / 1000 - (Math.max(r, g, b) - Math.min(r, g, b));
        }
      const val = Math.max(0, Math.min(255, Math.round(s / (f * f))));
      v[y * w + x] = val;
      hist[val]++;
    }
  const { t, lo, hi } = otsuSplit(hist);
  if (hi - lo < 40) return null;
  // The paper: the largest light region (4-neighbourhood), and with it everything it encloses (the text on it).
  const label = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let best = 0;
  let bestSize = 0;
  let next = 1;
  for (let s0 = 0; s0 < v.length; s0++) {
    if (v[s0] <= t || label[s0]) continue;
    const id = next++;
    let n = 0;
    let top = 0;
    stack[top++] = s0;
    label[s0] = id;
    while (top) {
      const p = stack[--top];
      n++;
      const x = p % w;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < (h - 1) * w ? p + w : -1];
      for (const q of nb)
        if (q >= 0 && !label[q] && v[q] > t) {
          label[q] = id;
          stack[top++] = q;
        }
    }
    if (n > bestSize) {
      bestSize = n;
      best = id;
    }
  }
  if (!best || bestSize < w * h * 0.05) return null;
  // A sheet lies on something: the background shows along at least three edges of the picture (a quarter of each),
  // not just a coloured band at the top of a page with no photo on it.
  const along = (n: number, at: (i: number) => number) => {
    let bg = 0;
    for (let i = 0; i < n; i++) if (label[at(i)] !== best) bg++;
    return bg / n;
  };
  const sides = [along(w, (x) => x), along(w, (x) => (h - 1) * w + x), along(h, (y) => y * w), along(h, (y) => y * w + w - 1)];
  if (sides.filter((v) => v >= 0.25).length < 3) return null;
  // The outline: each row's leftmost and rightmost paper pixel, each column's topmost and bottommost (pixel centres).
  const edge: Pt[] = [];
  const colTop = new Int32Array(w).fill(-1);
  const colBottom = new Int32Array(w).fill(-1);
  for (let y = 0; y < h; y++) {
    let x0 = -1;
    let x1 = -1;
    for (let x = 0; x < w; x++)
      if (label[y * w + x] === best) {
        if (x0 < 0) x0 = x;
        x1 = x;
        if (colTop[x] < 0) colTop[x] = y;
        colBottom[x] = y;
      }
    if (x0 >= 0) edge.push({ x: x0 + 0.5, y: y + 0.5 }, { x: x1 + 0.5, y: y + 0.5 });
  }
  for (let x = 0; x < w; x++) if (colTop[x] >= 0) edge.push({ x: x + 0.5, y: colTop[x] + 0.5 }, { x: x + 0.5, y: colBottom[x] + 0.5 });
  const rough = quadFromHull(convexHull(edge));
  if (!rough || !isConvexQuad(rough)) return null;
  const quad = refineQuad(rough, edge, Math.max(2, Math.min(w, h) * 0.02));
  if (!isConvexQuad(quad)) return null;
  const area = polygonArea(quad);
  // A sheet: a good part of the picture that fills its outline, not a light streak or a lamp.
  if (area < w * h * 0.05 || bestSize < area * 0.75) return null;
  // Nothing to straighten: the paper reaches every corner of the picture.
  const m = Math.max(2, Math.min(w, h) * 0.02);
  const corners: Pt[] = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
  if (quad.every((q, i) => Math.hypot(q.x - corners[i].x, q.y - corners[i].y) < m)) return null;
  // Each corner a little inside, past the soft, blurred edge of the sheet, so no background shows along the sides.
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
  return quad.map((q) => {
    const d = Math.hypot(cx - q.x, cy - q.y) || 1;
    const x = (q.x + ((cx - q.x) / d) * 1.2) * f;
    const y = (q.y + ((cy - q.y) / d) * 1.2) * f;
    return { x: Math.max(0, Math.min(img.width, x)), y: Math.max(0, Math.min(img.height, y)) };
  }) as Quad;
}

/**
 * The 3 × 3 projective transform (row-major, last entry 1) that takes the
 * four points `from` to the four points `to`. Null when the points are
 * degenerate (three in a line).
 */
export function homography(from: Pt[], to: Pt[]): number[] | null {
  // Eight equations in the eight unknowns h0 … h7, solved by Gaussian elimination with partial pivoting.
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i];
    const { x: u, y: v } = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    if (Math.abs(A[piv][c]) < 1e-12) return null;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const k = A[r][c] / A[c][c];
      if (k) for (let j = c; j < 9; j++) A[r][j] -= k * A[c][j];
    }
  }
  return [...A.map((row, i) => row[8] / row[i]), 1];
}

/** Apply a projective transform to a point. */
export function project(H: number[], p: Pt): Pt {
  const d = H[6] * p.x + H[7] * p.y + H[8];
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / d, y: (H[3] * p.x + H[4] * p.y + H[5]) / d };
}

/**
 * Width ÷ height of the real sheet whose photo has these corners, taken by a
 * camera looking at the middle of a `w` × `h` picture (Zhang and He,
 * "Whiteboard scanning and image enhancement", 2007). When the corners do not
 * fit a camera at all, the mean lengths of opposite sides decide.
 */
export function sheetAspect(q: Quad, w: number, h: number): number {
  const sides = () => (Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y) + Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y)) / (Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y) + Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y));
  const u0 = w / 2;
  const v0 = h / 2;
  // Zhang and He's numbering: m1 top left, m2 top right, m3 bottom left, m4 bottom right.
  const [m1, m2, m4, m3] = q.map((p) => [p.x, p.y, 1]);
  const cr = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cr(m1, m4), m3) / dot(cr(m2, m4), m3);
  const k3 = dot(cr(m1, m4), m2) / dot(cr(m3, m4), m2);
  const n2 = m2.map((v, i) => k2 * v - m1[i]);
  const n3 = m3.map((v, i) => k3 * v - m1[i]);
  if (!Number.isFinite(k2) || !Number.isFinite(k3)) return sides();
  // The focal length follows from the two vanishing points, but it is easily thrown off: by a pair of sides that run
  // (nearly) parallel in the photo, by corners a few pixels out, by a cropped photo whose middle is not the camera's.
  // Outside what phone cameras have, their usual lens (about 26 mm full-frame equivalent: 0.72 × the long side of the
  // picture) stands in for it.
  const long = Math.max(w, h);
  let f2 = Math.abs(n2[2] * n3[2]) > 1e-6 ? -((n2[0] * n3[0] - (n2[0] * n3[2] + n2[2] * n3[0]) * u0 + n2[2] * n3[2] * u0 * u0) + (n2[1] * n3[1] - (n2[1] * n3[2] + n2[2] * n3[1]) * v0 + n2[2] * n3[2] * v0 * v0)) / (n2[2] * n3[2]) : NaN;
  if (!(f2 > (0.5 * long) ** 2 && f2 < (1.6 * long) ** 2)) f2 = (0.72 * long) ** 2;
  // |A⁻¹ n|² with A the camera matrix [f 0 u0; 0 f v0; 0 0 1].
  const len2 = (n: number[]) => ((n[0] - u0 * n[2]) ** 2 + (n[1] - v0 * n[2]) ** 2) / f2 + n[2] * n[2];
  const r = Math.sqrt(len2(n2) / len2(n3));
  // A wildly different answer means the corners do not fit a pinhole camera (a hand-drawn quad): trust the sides.
  const s = sides();
  return Number.isFinite(r) && r > 0 && r / s < 2 && s / r < 2 ? r : s;
}

/** Paper sizes the result can be given, in points (portrait). */
export const PAPER = { a4: [595.28, 841.89], letter: [612, 792] } as const;
export type PaperChoice = 'auto' | keyof typeof PAPER;

/**
 * The size in points of the straightened page with the sheet's proportions:
 * A4 or Letter when the photographed sheet is close to one of them (or the
 * choice names one), otherwise as long as A4 on its long side.
 */
export function pageSizeFor(aspect: number, choice: PaperChoice): { width: number; height: number } {
  const landscape = aspect > 1;
  const a = landscape ? 1 / aspect : aspect;
  const fit = ([pw, ph]: readonly [number, number]) => (landscape ? { width: ph, height: pw } : { width: pw, height: ph });
  if (choice !== 'auto') return fit(PAPER[choice]);
  // The nearer of the two, within 5 % (the proportions taken from a photo are not exact).
  const off = (k: keyof typeof PAPER) => Math.abs(a / (PAPER[k][0] / PAPER[k][1]) - 1);
  const near = off('a4') <= off('letter') ? 'a4' : 'letter';
  if (off(near) < 0.05) return fit(PAPER[near]);
  const long = PAPER.a4[1];
  return landscape ? { width: long, height: long * a } : { width: long * a, height: long };
}

/**
 * The part of `img` inside the corners `q`, straightened to a `width` ×
 * `height` picture (bilinear). Pixels the corners place outside the photo
 * come out white.
 */
export function warpQuad(img: Raster, q: Quad, width: number, height: number): Raster {
  const W = Math.max(1, Math.round(width));
  const H = Math.max(1, Math.round(height));
  const out = new Uint8ClampedArray(W * H * 4);
  const M = homography([{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }], q);
  if (!M) return { width: W, height: H, data: out.fill(255) };
  const { width: w, height: h, data } = img;
  for (let Y = 0; Y < H; Y++) {
    const py = Y + 0.5;
    for (let X = 0; X < W; X++) {
      const px = X + 0.5;
      const d = M[6] * px + M[7] * py + M[8];
      const sx = (M[0] * px + M[1] * py + M[2]) / d - 0.5;
      const sy = (M[3] * px + M[4] * py + M[5]) / d - 0.5;
      const o = (Y * W + X) * 4;
      out[o + 3] = 255;
      if (!(sx > -1 && sy > -1 && sx < w && sy < h)) {
        out[o] = out[o + 1] = out[o + 2] = 255;
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const xa = Math.max(0, x0);
      const xb = Math.min(w - 1, x0 + 1);
      const ya = Math.max(0, y0);
      const yb = Math.min(h - 1, y0 + 1);
      const i00 = (ya * w + xa) * 4;
      const i10 = (ya * w + xb) * 4;
      const i01 = (yb * w + xa) * 4;
      const i11 = (yb * w + xb) * 4;
      for (let c = 0; c < 3; c++) {
        const top = data[i00 + c] + (data[i10 + c] - data[i00 + c]) * fx;
        const bot = data[i01 + c] + (data[i11 + c] - data[i01 + c]) * fx;
        out[o + c] = top + (bot - top) * fy;
      }
    }
  }
  return { width: W, height: H, data: out };
}

/** Pixel size of the straightened picture: about as many pixels across the sheet as the photo has there, in the page's proportions. */
export function warpSize(q: Quad, page: { width: number; height: number }, maxSide = 6000): { width: number; height: number } {
  const across = Math.max(Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y), Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y));
  const down = Math.max(Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y), Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y));
  // Pixels per point: the larger of the two directions, so neither loses detail.
  let k = Math.max(across / page.width, down / page.height);
  k = Math.min(k, maxSide / Math.max(page.width, page.height));
  return { width: Math.max(1, Math.round(page.width * k)), height: Math.max(1, Math.round(page.height * k)) };
}
