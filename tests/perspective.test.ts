import { describe, expect, it } from 'vitest';
import { createRaster, type Raster } from '../src/lib/ocr/raster';
import { convexHull, findSheet, homography, isConvexQuad, orderQuad, pageSizeFor, PAPER, project, quadFromHull, sheetAspect, warpQuad, warpSize, type Pt, type Quad } from '../src/lib/ocr/perspective';

/** A pinhole camera looking at an A4 sheet (millimetres) tilted back by `tilt`° and turned by `turn`°. */
function photographA4(tilt: number, turn: number, f = 720, w = 1000, h = 800): Quad {
  const t = (tilt * Math.PI) / 180;
  const r = (turn * Math.PI) / 180;
  const corners = [[-105, -148.5], [105, -148.5], [105, 148.5], [-105, 148.5]];
  return corners.map(([X0, Y0]) => {
    // Turned in its own plane, then tilted about the horizontal axis, 450 mm in front of the camera.
    const X = X0 * Math.cos(r) - Y0 * Math.sin(r);
    const Y1 = X0 * Math.sin(r) + Y0 * Math.cos(r);
    const Y = Y1 * Math.cos(t);
    const Z = 450 + Y1 * Math.sin(t);
    return { x: w / 2 + (f * X) / Z, y: h / 2 + (f * Y) / Z };
  }) as Quad;
}

const inside = (q: Quad, p: Pt) => {
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    if ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) < 0) return false;
  }
  return true;
};

/** A photo: a sheet of white paper with lines of dark "text" on a brown desk. */
function photo(q: Quad, w = 1000, h = 800): Raster {
  const r = createRaster(w, h, [120, 80, 50]);
  const H = homography(q, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }])!;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = { x: x + 0.5, y: y + 0.5 };
      if (!inside(q, p)) continue;
      const u = project(H, p);
      const text = u.x > 0.12 && u.x < 0.88 && u.y > 0.1 && u.y < 0.9 && Math.floor(u.y * 60) % 3 === 0;
      const v = text ? 30 : 235 - Math.round(u.x * 25); // a little shadow towards the right
      const o = (y * w + x) * 4;
      r.data[o] = r.data[o + 1] = r.data[o + 2] = v;
    }
  return r;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

describe('photographed pages', () => {
  it('orders four points clockwise from the top left', () => {
    const q = orderQuad([{ x: 90, y: 95 }, { x: 10, y: 5 }, { x: 5, y: 90 }, { x: 100, y: 10 }]);
    expect(q).toEqual([{ x: 10, y: 5 }, { x: 100, y: 10 }, { x: 90, y: 95 }, { x: 5, y: 90 }]);
    expect(isConvexQuad(q)).toBe(true);
    expect(isConvexQuad([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 10 }])).toBe(false);
  });

  it('reduces an outline with cut corners to its four corners', () => {
    const hull = convexHull([
      { x: 2, y: 0 }, { x: 98, y: 0 }, { x: 100, y: 2 }, { x: 100, y: 148 }, { x: 98, y: 150 }, { x: 2, y: 150 }, { x: 0, y: 148 }, { x: 0, y: 2 }, { x: 50, y: 50 },
    ]);
    const q = quadFromHull(hull)!;
    const want = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 150 }, { x: 0, y: 150 }];
    q.forEach((p, i) => expect(dist(p, want[i])).toBeLessThan(3));
  });

  it('maps four points onto four points', () => {
    const from = [{ x: 10, y: 20 }, { x: 300, y: 40 }, { x: 280, y: 400 }, { x: 30, y: 380 }];
    const to = [{ x: 0, y: 0 }, { x: 210, y: 0 }, { x: 210, y: 297 }, { x: 0, y: 297 }];
    const H = homography(from, to)!;
    from.forEach((p, i) => {
      const q = project(H, p);
      expect(q.x).toBeCloseTo(to[i].x, 6);
      expect(q.y).toBeCloseTo(to[i].y, 6);
    });
    expect(homography([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }], to)).toBeNull();
  });

  it('tells the proportions of a sheet photographed at an angle', () => {
    for (const [tilt, turn] of [[0, 0], [35, 0], [40, 8], [25, -15]]) {
      const q = photographA4(tilt, turn);
      expect(sheetAspect(q, 1000, 800)).toBeCloseTo(210 / 297, 1);
    }
    // Tilted, the far side looks shorter: the side lengths alone would get it wrong.
    const q = photographA4(45, 0);
    const naive = (dist(q[0], q[1]) + dist(q[3], q[2])) / (dist(q[0], q[3]) + dist(q[1], q[2]));
    expect(Math.abs(naive - 210 / 297)).toBeGreaterThan(0.1);
    expect(Math.abs(sheetAspect(q, 1000, 800) - 210 / 297)).toBeLessThan(0.02);
    // Corners that fit no camera looking at the middle of the picture (a cropped photo) throw the focal length
    // off; a phone's usual lens stands in, and the answer stays near the truth.
    const cropped = [{ x: 520, y: 420 }, { x: 1960, y: 560 }, { x: 2150, y: 2850 }, { x: 300, y: 2700 }] as Quad;
    expect(Math.abs(sheetAspect(cropped, 2400, 3200) - 210 / 297)).toBeLessThan(0.03);
  });

  it('snaps to A4 or Letter when the sheet is close to one of them', () => {
    expect(pageSizeFor(0.71, 'auto')).toEqual({ width: PAPER.a4[0], height: PAPER.a4[1] });
    expect(pageSizeFor(1 / 0.772, 'auto')).toEqual({ width: 792, height: 612 });
    const odd = pageSizeFor(0.5, 'auto');
    expect(odd.height).toBeCloseTo(841.89);
    expect(odd.width).toBeCloseTo(841.89 / 2);
    expect(pageSizeFor(0.5, 'letter')).toEqual({ width: 612, height: 792 });
  });

  it('finds the corners of a sheet on a desk', () => {
    for (const [tilt, turn] of [[30, 0], [40, 10], [20, -20]]) {
      const truth = photographA4(tilt, turn);
      const found = findSheet(photo(truth))!;
      expect(found).not.toBeNull();
      found.forEach((p, i) => expect(dist(p, truth[i])).toBeLessThan(14));
    }
  });

  it('finds nothing when the paper fills the picture or there is no paper', () => {
    expect(findSheet(createRaster(400, 300, [240, 240, 240]))).toBeNull();
    expect(findSheet(createRaster(400, 300, [120, 80, 50]))).toBeNull();
    // Paper over the whole picture, with text on it.
    expect(findSheet(photo([{ x: -5, y: -5 }, { x: 1005, y: -5 }, { x: 1005, y: 805 }, { x: -5, y: 805 }]))).toBeNull();
    // A typed page with a coloured band across the top: the band is no desk the paper lies on.
    const page = createRaster(400, 560, [250, 250, 250]);
    for (let y = 0; y < 30; y++) for (let x = 0; x < 400; x++) page.data.set([30, 90, 60], (y * 400 + x) * 4);
    expect(findSheet(page)).toBeNull();
  });

  it('straightens the sheet so its text lines run level', () => {
    const truth = photographA4(35, 8);
    const img = photo(truth);
    const page = pageSizeFor(sheetAspect(truth, img.width, img.height), 'auto');
    expect(page).toEqual({ width: PAPER.a4[0], height: PAPER.a4[1] });
    const size = warpSize(truth, page);
    const out = warpQuad(img, truth, size.width, size.height);
    expect(out.width / out.height).toBeCloseTo(210 / 297, 2);
    // No desk left at the edges: every pixel is paper or text.
    let desk = 0;
    for (let y = 2; y < out.height - 2; y++) for (let x = 2; x < out.width - 2; x++) { const o = (y * out.width + x) * 4; if (out.data[o] !== out.data[o + 2]) desk++; }
    expect(desk).toBe(0);
    // A text line is dark all along, the gap below it light all along.
    const row = (v: number) => Math.round(v * out.height);
    const line = row(30.5 / 60); // middle of a text line (rows where floor(u.y·60) % 3 === 0)
    const gap = row(31.5 / 60);
    const mean = (y: number) => {
      let s = 0;
      let n = 0;
      for (let x = Math.round(out.width * 0.2); x < out.width * 0.8; x++, n++) s += out.data[(y * out.width + x) * 4];
      return s / n;
    };
    expect(mean(line)).toBeLessThan(60);
    expect(mean(gap)).toBeGreaterThan(200);
  });

  it('fills what lies outside the photo with white', () => {
    const img = createRaster(10, 10, [0, 0, 0]);
    const out = warpQuad(img, [{ x: -10, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: -10, y: 10 }], 20, 10);
    expect(out.data[(5 * 20 + 1) * 4]).toBe(255);
    expect(out.data[(5 * 20 + 15) * 4]).toBe(0);
  });
});
