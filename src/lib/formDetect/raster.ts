/**
 * Lines and check boxes of a scanned page (no vector content), from its rendering,
 * with the ruling detection of OCR's table recognition.
 */
import { binarize, toGray, type Raster } from '../ocr/raster';
import { detectRulings, detectTables } from '../ocr/tables';
import type { Line, Shape } from './vectors';

/**
 * Rules and small boxes of a page image rendered at `dpi`, in an upright user space
 * of `heightPt` points (origin at the bottom left of the image).
 */
export function rasterVectors(img: Raster, dpi: number, heightPt: number): { lines: Line[]; shapes: Shape[] } {
  const bin = binarize(toGray(img));
  const k = 72 / dpi;
  const lines: Line[] = [];
  for (const l of detectRulings(bin, { dpi, minLength: 0.25 })) {
    if (l.dir === 'h') lines.push({ dir: 'h', a0: l.x0 * k, a1: l.x1 * k, at: heightPt - l.y0 * k, thickness: l.thickness * k });
    else lines.push({ dir: 'v', a0: heightPt - l.y1 * k, a1: heightPt - l.y0 * k, at: l.x0 * k, thickness: l.thickness * k });
  }
  // Check boxes: short rules that close a small square, with little ink inside.
  const shapes: Shape[] = [];
  const short = detectRulings(bin, { dpi, minLength: 0.07, maxThickness: 0.02 }).filter((l) => Math.hypot(l.x1 - l.x0, l.y1 - l.y0) <= dpi * 0.35);
  for (const t of detectTables(short, dpi)) {
    if (t.cells.length !== 1) continue;
    const c = t.cells[0];
    const w = (c.x1 - c.x0) * k;
    const h = (c.y1 - c.y0) * k;
    if (w < 5 || h < 5 || w > 22 || h > 22 || w / h < 0.75 || w / h > 1.33) continue;
    const pad = Math.max(2, Math.round(dpi / 50));
    let ink = 0;
    let n = 0;
    for (let y = Math.round(c.y0) + pad; y < Math.round(c.y1) - pad; y++)
      for (let x = Math.round(c.x0) + pad; x < Math.round(c.x1) - pad; x++, n++) ink += bin.data[y * bin.width + x];
    if (n && ink / n > 0.5) continue;
    shapes.push({ rect: { x: c.x0 * k, y: heightPt - c.y1 * k, w, h }, stroked: true, filled: false });
  }
  return { lines, shapes };
}
