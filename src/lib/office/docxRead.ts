/**
 * Reads a .docx (WordprocessingML) into blocks: paragraphs with heading styles, list
 * paragraphs and tables. A best-effort single-pass string walker — no XML parser
 * dependency — good enough for the tags Word and LibreOffice actually write.
 */
import { blocksToMarkdown, type Block } from './blocks';
import { closerOf as closer, decodeEntities as decode, opensAt as opens } from './xml';
import { readZip } from './zipRead';

/** Text of a paragraph: its runs' w:t contents, with tabs and breaks as spaces. */
function paragraphText(src: string): string {
  return decode(
    src
      .replace(/<w:tab[^>]*\/>/g, ' ')
      .replace(/<w:br[^>]*\/>/g, ' ')
      .replace(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g, '$1')
      .replace(/<[^>]*>/g, ''),
  );
}

function paragraphBlock(src: string): Block | null {
  const text = paragraphText(src);
  if (!text.trim()) return null;
  const pPrEnd = src.indexOf('</w:pPr>');
  const pPr = pPrEnd >= 0 ? src.slice(0, pPrEnd) : '';
  const style = /<w:pStyle[^>]*w:val="([^"]*)"/.exec(pPr)?.[1] ?? '';
  const level = /^Heading([1-6])$/.exec(style)?.[1];
  if (level) return { kind: 'heading', level: Number(level), text };
  if (pPr.includes('<w:numPr')) {
    return { kind: 'list', marker: /w:numFmt[^>]*w:val="decimal"/.test(pPr) ? 'number' : 'bullet', text };
  }
  return { kind: 'para', text };
}

/** Blocks of a document.xml in reading order. */
export function docxBlocks(documentXml: string): Block[] {
  const bodyStart = documentXml.indexOf('<w:body');
  if (bodyStart < 0) return [];
  const bodyEnd = documentXml.indexOf('</w:body>', bodyStart);
  const body = documentXml.slice(documentXml.indexOf('>', bodyStart) + 1, bodyEnd < 0 ? documentXml.length : bodyEnd);
  const blocks: Block[] = [];
  for (let i = 0; i < body.length; ) {
    if (opens(body, i, 'w:tbl')) {
      const end = closer(body, i, 'w:tbl');
      if (end < 0) break;
      const table = body.slice(i, end);
      const rows: string[][] = [];
      for (let r = table.indexOf('<w:tr'); r >= 0 && r < end; ) {
        const rEnd = closer(table, r, 'w:tr');
        if (rEnd < 0) break;
        const cells: string[] = [];
        for (let c = table.indexOf('<w:tc', r); c >= 0 && c < rEnd; ) {
          const cEnd = closer(table, c, 'w:tc');
          if (cEnd < 0) break;
          cells.push(paragraphText(table.slice(c, cEnd)).trim());
          c = table.indexOf('<w:tc', cEnd);
        }
        if (cells.length) rows.push(cells);
        r = table.indexOf('<w:tr', rEnd);
      }
      if (rows.length) blocks.push({ kind: 'table', rows });
      i = end + '</w:tbl>'.length;
    } else if (opens(body, i, 'w:p')) {
      const end = body.indexOf('</w:p>', i);
      if (end < 0) break;
      const b = paragraphBlock(body.slice(i, end));
      if (b) blocks.push(b);
      i = end + '</w:p>'.length;
    } else {
      const next = body.indexOf('<', i + 1);
      i = next < 0 ? body.length : next;
    }
  }
  return blocks;
}

/** A .docx file's blocks as Markdown (via the shared pipeline input). */
export async function docxToMarkdown(bytes: Uint8Array): Promise<string> {
  const parts = await readZip(bytes);
  const xml = parts.get('word/document.xml');
  if (!xml) throw new Error('word/document.xml is missing');
  return blocksToMarkdown(docxBlocks(new TextDecoder().decode(xml)));
}
