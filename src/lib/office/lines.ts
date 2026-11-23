/**
 * Blocks from positioned text lines: headings by body-size ratio (the same heuristic the
 * bookmark tool uses), list markers, paragraphs — with detected tables spliced in at their
 * vertical position.
 */
import type { PositionedLine } from '../textLines';
import type { Block } from './blocks';

export function blocksFromLines(lines: PositionedLine[], tables: { page: number; y: number; rows: string[][] }[] = []): Block[] {
  // Reading order: page by page, top down.
  const ordered = [...lines].sort((a, b) => a.page - b.page || b.y - a.y);
  const sizes = new Map<number, number>();
  for (const l of ordered) {
    const s = Math.round(l.size);
    sizes.set(s, (sizes.get(s) ?? 0) + 1);
  }
  const body = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const headingSizes = [...new Set(ordered.map((l) => Math.round(l.size)).filter((s) => s >= body * 1.15))].sort((a, b) => b - a);
  const blocks: Block[] = ordered.map((l) => {
    const level = headingSizes.indexOf(Math.round(l.size));
    if (level >= 0) return { kind: 'heading', level: Math.min(6, level + 1), text: l.text };
    const bullet = /^[-*•‣]\s+/.exec(l.text);
    if (bullet) return { kind: 'list', marker: 'bullet', text: l.text.slice(bullet[0].length) };
    const numbered = /^\d{1,2}[.)]\s+/.exec(l.text);
    if (numbered) return { kind: 'list', marker: 'number', text: l.text.slice(numbered[0].length) };
    return { kind: 'para', text: l.text };
  });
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
