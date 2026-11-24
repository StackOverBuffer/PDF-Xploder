/**
 * The block model between OOXML and the app's Markdown pipeline: readers turn .docx/.xlsx
 * into blocks, the export side turns text lines into blocks, and blocksToMarkdown feeds
 * markdownToPdf — which brings headings-as-bookmarks, lists and tables along for free.
 */

/** Page-anchored rectangle in points: distance from the page's top-left corner. */
export interface Frame {
  x: number;
  y: number;
  w: number;
}

/** Presentation the readers and writers both understand (everything optional). */
export interface Presentation {
  /** Font size in points. */
  size?: number;
  /** Space after the block, in points (the original's vertical rhythm). */
  after?: number;
  align?: 'center' | 'right';
  /** Font family without its subset prefix, when the text layer names one. */
  family?: string;
  /** Text colour as #rrggbb, from the content stream. */
  color?: string;
  bold?: boolean;
  italic?: boolean;
  /** The original page ended before this block. */
  pageBreak?: boolean;
  /** Spell and grammar checking is off for this text (white overlay text). */
  noProof?: boolean;
  /** The text is present but hidden (the page image carries the visible design). */
  vanish?: boolean;
  /** The block's position on its page (positioned export). */
  frame?: Frame;
  /** The page the block sits on (positioned export). */
  page?: number;
}

export type Block = ({ kind: 'heading'; level: number; text: string } | { kind: 'para'; text: string } | { kind: 'list'; marker: 'bullet' | 'number'; text: string } | { kind: 'table'; rows: string[][] }) & Presentation;

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Blocks as Markdown: GitHub tables (first row as the header), lists, blank-line paragraphs. */
export function blocksToMarkdown(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'heading') out.push(`${'#'.repeat(Math.min(6, Math.max(1, b.level)))} ${b.text}`);
    else if (b.kind === 'para') out.push(b.text);
    else if (b.kind === 'list') out.push(`${b.marker === 'number' ? '1.' : '-'} ${b.text}`);
    else {
      const [head = [], ...rows] = b.rows;
      out.push(`| ${head.map(cell).join(' | ')} |`);
      out.push(`| ${head.map(() => '---').join(' | ')} |`);
      for (const r of rows) out.push(`| ${r.map(cell).join(' | ')} |`);
    }
  }
  return out.join('\n\n');
}
