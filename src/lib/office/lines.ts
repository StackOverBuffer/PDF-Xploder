/**
 * Blocks from positioned text lines: headings by body-size ratio (the same heuristic the
 * bookmark tool uses), list markers, paragraphs — with detected tables spliced in at their
 * vertical position.
 */
import type { PositionedLine } from '../textLines';
import type { Block, Presentation } from './blocks';

export function blocksFromLines(
  lines: PositionedLine[],
  tables: { page: number; y: number; rows: string[][] }[] = [],
  opts: { pageWidth?: number } = {},
): Block[] {
  // Reading order: page by page, top down.
  const ordered = [...lines].sort((a, b) => a.page - b.page || b.y - a.y);
  const sizes = new Map<number, number>();
  for (const l of ordered) {
    const s = Math.round(l.size);
    sizes.set(s, (sizes.get(s) ?? 0) + 1);
  }
  const body = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const headingSizes = [...new Set(ordered.map((l) => Math.round(l.size)).filter((s) => s >= body * 1.15))].sort((a, b) => b - a);
  // Position-based alignment, only for lines that clearly do not span the text column:
  // centred when the middle sits on the page middle, right when the edge reaches the margin.
  const alignOf = (l: PositionedLine): 'center' | 'right' | undefined => {
    if (!opts.pageWidth || l.w >= opts.pageWidth * 0.7) return undefined;
    if (Math.abs(l.x + l.w / 2 - opts.pageWidth / 2) <= opts.pageWidth * 0.06) return 'center';
    if (l.x + l.w >= opts.pageWidth * 0.88) return 'right';
    return undefined;
  };
  const blocks: Block[] = ordered.map((l, i) => {
    const level = headingSizes.indexOf(Math.round(l.size));
    const common = {
      size: l.size,
      ...(l.family ? { family: l.family } : {}),
      ...(alignOf(l) ? { align: alignOf(l) } : {}),
      ...(i > 0 && l.page > ordered[i - 1].page ? { pageBreak: true } : {}),
    };
    if (level >= 0) return { kind: 'heading', level: Math.min(6, level + 1), text: l.text, ...common };
    const bullet = /^[-*•‣]\s+/.exec(l.text);
    if (bullet) return { kind: 'list', marker: 'bullet', text: l.text.slice(bullet[0].length), ...common };
    const numbered = /^\d{1,2}[.)]\s+/.exec(l.text);
    if (numbered) return { kind: 'list', marker: 'number', text: l.text.slice(numbered[0].length), ...common };
    return { kind: 'para', text: l.text, ...common };
  });
  // The previous block carries the vertical gap to this one (space after, in points).
  for (let i = 1; i < blocks.length; i++) {
    const prev = ordered[i - 1];
    const cur = ordered[i];
    const gap = prev.page === cur.page ? prev.y - cur.y - Math.max(prev.size, cur.size) : 0;
    const after = Math.max(0, Math.min(120, gap));
    if (after > 0) (blocks[i - 1] as Presentation).after = Math.round(after * 10) / 10;
    else (blocks[i - 1] as Presentation).after = 0;
  }
  // Tables slot in before the first line that lies below them (or on a later page).
  const sorted = [...tables].sort((a, b) => a.page - b.page || b.y - a.y);
  const out: Block[] = [];
  let next = 0;
  ordered.forEach((l, i) => {
    while (next < sorted.length && (l.page > sorted[next].page || (l.page === sorted[next].page && l.y < sorted[next].y - body * 1.2))) {
      out.push({ kind: 'table', rows: sorted[next].rows });
      next++;
    }
    out.push(blocks[i]);
  });
  for (; next < sorted.length; next++) out.push({ kind: 'table', rows: sorted[next].rows });
  return out;
}
