/**
 * Layout blocks: lines grouped the way the page shows them — visual paragraphs become one
 * block, positioned absolutely on its page (a Word text frame). This is what preserves a
 * designed layout in the exported document: position, width and size per block, tables
 * floating at their coordinates.
 */
import type { PositionedLine } from '../textLines';
import type { Block, Presentation } from './blocks';

/** Page-anchored rectangle in points: distance from the page's top-left corner. */
export interface Frame {
  x: number;
  y: number;
  w: number;
}

/** Block list in reading order, groups joined, each block framed at its page position. */
export function layoutBlocks(
  lines: PositionedLine[],
  tables: { page: number; y: number; x: number; w: number; rows: string[][] }[] = [],
  opts: { pageWidth?: number; pageHeight?: number; noProof?: boolean; vanish?: boolean } = {},
): Block[] {
  const ordered = [...lines].filter((l) => l.text.trim()).sort((a, b) => a.page - b.page || b.y - a.y);
  const sizes = new Map<number, number>();
  for (const l of ordered) {
    const s = Math.round(l.size);
    sizes.set(s, (sizes.get(s) ?? 0) + 1);
  }
  const body = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const headingSizes = [...new Set(ordered.map((l) => Math.round(l.size)).filter((s) => s >= body * 1.15))].sort((a, b) => b - a);

  // Two lines share a block when they follow at normal line pitch and overlap sideways;
  // a bigger gap or a different column starts a new block (and later, a new frame).
  type Group = { page: number; lines: PositionedLine[]; x0: number; x1: number };
  const startsList = (text: string) => /^[-*•‣]\s+/.test(text) || /^\d{1,2}[.)]\s+/.test(text);
  const groups: Group[] = [];
  for (const l of ordered) {
    const g = groups[groups.length - 1];
    const last = g?.lines[g.lines.length - 1];
    const pitch = last ? last.y - l.y : Number.NaN;
    const overlap = g ? Math.min(g.x1, l.x + l.w) - Math.max(g.x0, l.x) : -1;
    if (
      g && last && g.page === l.page
      && !startsList(l.text)
      // Different sizes are different roles (a kicker above a headline, a row title above
      // its description): they never share a block, however tight the vertical pitch is.
      && Math.abs(last.size - l.size) <= Math.max(last.size, l.size) * 0.25
      // Nor do different weights: a bold row title stays apart from its regular text.
      && !!last.bold === !!l.bold
      && pitch <= Math.max(last.size, l.size) * 1.35 + 2
      && (l.w === 0 || overlap >= Math.min(g.x1 - g.x0, l.w) * 0.4)
    ) {
      g.lines.push(l);
      g.x0 = Math.min(g.x0, l.x);
      g.x1 = Math.max(g.x1, l.x + l.w);
    } else {
      groups.push({ page: l.page, lines: [l], x0: l.x, x1: l.x + l.w });
    }
  }

  const blocks: Block[] = groups.map((g, i) => {
    const first = g.lines[0];
    const text = g.lines.map((l) => l.text).join(' ');
    const common = {
      size: first.size,
      ...(first.family ? { family: first.family } : {}),
      ...(first.color ? { color: first.color } : {}),
      ...(first.bold ? { bold: true } : {}),
      ...(first.italic ? { italic: true } : {}),
      ...(opts.noProof ? { noProof: true } : {}),
      ...(opts.vanish ? { vanish: true } : {}),
      ...(opts.pageHeight !== undefined ? { page: g.page, frame: { x: g.x0, y: opts.pageHeight - first.y, w: (g.x1 - g.x0) * 1.15 + 4 } } : {}),
      ...(i > 0 && g.page > groups[i - 1].page ? { pageBreak: true } : {}),
    };
    const level = headingSizes.indexOf(Math.round(first.size));
    if (level >= 0) return { kind: 'heading', level: Math.min(6, level + 1), text, ...common };
    const bullet = /^[-*•‣]\s+/.exec(first.text);
    if (bullet) return { kind: 'list', marker: 'bullet', text: `${first.text.slice(bullet[0].length)}${g.lines.length > 1 ? ` ${g.lines.slice(1).map((l) => l.text).join(' ')}` : ''}`, ...common };
    const numbered = /^\d{1,2}[.)]\s+/.exec(first.text);
    if (numbered) return { kind: 'list', marker: 'number', text: `${first.text.slice(numbered[0].length)}${g.lines.length > 1 ? ` ${g.lines.slice(1).map((l) => l.text).join(' ')}` : ''}`, ...common };
    return { kind: 'para', text, ...common };
  });

  // The width headroom must not let a block reach into a row neighbour's column.
  // Frames occupy [y, y + height]: a group of n lines stands about n × 1.3 × size tall.
  const frameHeight = (i: number) => 6 + groups[i].lines.length * groups[i].lines[0].size * 1.3;
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i] as Presentation & { frame?: { x: number; y: number; w: number } };
    if (!a.frame) continue;
    for (let k = i + 1; k < blocks.length; k++) {
      const b = blocks[k] as Presentation & { frame?: { x: number; y: number; w: number } };
      if (!b.frame) continue;
      if ((b.page ?? a.page ?? 0) !== (a.page ?? 0)) break;
      const verticalOverlap = a.frame.y < b.frame.y + frameHeight(k) && b.frame.y < a.frame.y + frameHeight(i);
      // Only a neighbour to the right clamps; the block below in the same column may not
      // (it sits under this one, not beside it).
      if (verticalOverlap && b.frame.x > a.frame.x + 2 && a.frame.x + a.frame.w > b.frame.x - 2) {
        a.frame.w = Math.max(20, b.frame.x - a.frame.x - 2);
      }
    }
  }

  // Tables float at their coordinates, spliced where the reading order puts them.
  const sorted = [...tables].sort((a, b) => a.page - b.page || b.y - a.y);
  const out: Block[] = [];
  let next = 0;
  let lastPage = -1;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    while (next < sorted.length && (g.page > sorted[next].page || (g.page === sorted[next].page && g.lines[0].y < sorted[next].y))) {
      const t = sorted[next];
      out.push({
        kind: 'table',
        rows: t.rows,
        ...(opts.pageHeight !== undefined ? { frame: { x: t.x, y: opts.pageHeight - t.y, w: t.w } } : {}),
        ...(t.page > lastPage && out.length ? { pageBreak: true } : {}),
      } as Block);
      lastPage = t.page;
      next++;
    }
    lastPage = g.page;
    out.push(blocks[i]);
  }
  for (; next < sorted.length; next++) {
    const t = sorted[next];
    out.push({
      kind: 'table',
      rows: t.rows,
      ...(opts.pageHeight !== undefined ? { frame: { x: t.x, y: opts.pageHeight - t.y, w: t.w } } : {}),
      ...(out.length ? { pageBreak: true } : {}),
    } as Block);
  }
  return out;
}
