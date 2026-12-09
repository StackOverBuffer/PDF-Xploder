import { describe, expect, it } from 'vitest';
import { computeLayout, GAP, PAD } from '../src/lib/viewLayout';
import { placedRects, viewerDropTarget } from '../src/lib/dropTarget';
import type { PageGeom } from '../src/lib/types';

const g = (w: number, h: number): PageGeom => ({ view: [0, 0, w, h], rotation: 0 });
const three = [g(200, 300), g(200, 300), g(200, 300)];

describe('viewer drop target', () => {
  const L = computeLayout(three, 1, 'continuous');

  it('finds the page and the point on it', () => {
    expect(viewerDropTarget(L, 10, PAD + 50)).toEqual({ kind: 'page', page: 0, vx: 110, vy: 50 });
    expect(viewerDropTarget(L, -100, PAD + 300 + GAP + 10)).toEqual({ kind: 'page', page: 1, vx: 0, vy: 10 });
  });

  it('inserts between pages in the gap and near the edges', () => {
    const row2 = L.rows[1].top;
    expect(viewerDropTarget(L, 0, row2 - GAP / 2)).toEqual({ kind: 'gap', at: 1 });
    expect(viewerDropTarget(L, 0, row2 + 3)).toEqual({ kind: 'gap', at: 1 });
    expect(viewerDropTarget(L, 0, row2 - GAP - 3)).toEqual({ kind: 'gap', at: 1 });
    expect(viewerDropTarget(L, 0, 2)).toEqual({ kind: 'gap', at: 0 });
    expect(viewerDropTarget(L, 0, L.total - 2)).toEqual({ kind: 'gap', at: 3 });
  });

  it('puts a drop beside a page on that page, clamped', () => {
    expect(viewerDropTarget(L, 400, PAD + 20)).toEqual({ kind: 'page', page: 0, vx: 200, vy: 20 });
    expect(viewerDropTarget(L, -400, PAD + 20)).toEqual({ kind: 'page', page: 0, vx: 0, vy: 20 });
  });

  it('picks the nearer page of a facing row', () => {
    const F = computeLayout(three, 1, 'continuousFacing');
    expect(viewerDropTarget(F, 30, PAD + 50)).toMatchObject({ kind: 'page', page: 1 });
    expect(viewerDropTarget(F, -30, PAD + 50)).toMatchObject({ kind: 'page', page: 0 });
    expect(viewerDropTarget(F, 0, F.rows[1].top - GAP / 2)).toEqual({ kind: 'gap', at: 2 });
  });

  it('works at other zoom levels', () => {
    const Z = computeLayout(three, 2, 'continuous');
    expect(viewerDropTarget(Z, 0, PAD + 100)).toEqual({ kind: 'page', page: 0, vx: 100, vy: 50 });
  });
});

describe('placed image rectangles', () => {
  const page = { width: 600, height: 800 };

  it('centres the image on the point at its natural size (×0.75) when it fits', () => {
    expect(placedRects(page, [{ width: 200, height: 100 }], { x: 300, y: 400 })).toEqual([{ left: 225, top: 362.5, width: 150, height: 75 }]);
  });

  it('limits the size to 60% of the page', () => {
    const [r] = placedRects(page, [{ width: 4000, height: 3000 }], { x: 300, y: 400 });
    expect(r.width).toBeCloseTo(360);
    expect(r.height).toBeCloseTo(270);
  });

  it('cascades several images by 16 pt and keeps them on the page', () => {
    const rs = placedRects(page, [{ width: 100, height: 100 }, { width: 100, height: 100 }], { x: 300, y: 400 });
    expect(rs[1].left - rs[0].left).toBe(16);
    expect(rs[1].top - rs[0].top).toBe(16);
    const [edge] = placedRects(page, [{ width: 200, height: 200 }], { x: 590, y: 5 });
    expect(edge.left + edge.width).toBe(600);
    expect(edge.top).toBe(0);
  });
});
