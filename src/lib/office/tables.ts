/**
 * Fills the ruling-line grids of a page with text: the table geometry comes from the OCR
 * engine's rulings detector (image pixels, y down), the text lines come from the text
 * layer (user space, y up). One row set per detected table, in page order.
 */
import type { Table } from '../ocr/types';

export interface TableHit {
  /** Top edge of the table in user space, for splicing into exported blocks. */
  y: number;
  /** Left edge and width in user space (for positioning the exported table). */
  x: number;
  w: number;
  rows: string[][];
}

/** Where each line belongs: its cell's text, joined with spaces when lines share a cell. */
export function fillTables(
  lines: { x: number; y: number; text: string }[],
  tables: Table[],
  scale: number,
  pageHeight: number,
): TableHit[] {
  const hits: { y: number; x: number; w: number; rows: string[][]; used: boolean }[] = [];
  for (const t of tables) {
    const grid: string[][] = [];
    for (let r = 0; r + 1 < t.rows.length; r++) grid.push(new Array(Math.max(0, t.cols.length - 1)).fill(''));
    hits.push({
      y: pageHeight - t.box.y0 / scale,
      x: t.cols[0] / scale,
      w: (t.cols[t.cols.length - 1] - t.cols[0]) / scale,
      rows: grid,
      used: false,
    });
  }
  for (const line of lines) {
    const imgX = line.x * scale;
    const imgY = (pageHeight - line.y) * scale;
    hits.forEach((hit, h) => {
      const t = tables[h];
      if (imgY < t.rows[0] || imgY >= t.rows[t.rows.length - 1]) return;
      const row = t.rows.findIndex((y, i) => i + 1 < t.rows.length && imgY >= y && imgY < t.rows[i + 1]);
      if (row < 0) return;
      const col = t.cols.findIndex((x, i) => i + 1 < t.cols.length && imgX >= x && imgX < t.cols[i + 1]);
      if (col < 0) return;
      hit.rows[row][col] = hit.rows[row][col] ? `${hit.rows[row][col]} ${line.text}` : line.text;
      hit.used = true;
    });
  }
  return hits
    .filter((h) => h.used)
    .map(({ y, x, w, rows }) => ({ y, x, w, rows }))
    .sort((a, b) => b.y - a.y);
}
