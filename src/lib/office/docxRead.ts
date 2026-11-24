/**
 * Reads a .docx (WordprocessingML) into blocks: paragraphs with heading styles, list
 * paragraphs and tables. A best-effort single-pass string walker — no XML parser
 * dependency — good enough for the tags Word and LibreOffice actually write.
 */
import { blocksToMarkdown, type Block, type Presentation } from './blocks';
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

function paragraphBlock(src: string, numbering: Record<string, 'bullet' | 'number'>): Block | null {
  const text = paragraphText(src);
  if (!text.trim()) return null;
  const pPrEnd = src.indexOf('</w:pPr>');
  const pPr = pPrEnd >= 0 ? src.slice(0, pPrEnd) : '';
  const style = /<w:pStyle[^>]*w:val="([^"]*)"/.exec(pPr)?.[1] ?? '';
  const level = /^Heading([1-6])$/.exec(style)?.[1];
  // Presentation the writer emitted: size, family, alignment, spacing, page breaks, frames.
  const frame = pPr.includes('<w:framePr')
    ? {
        x: Number(/<w:framePr[^>]*w:x="(-?\d+)"/.exec(pPr)?.[1] ?? 0) / 20,
        y: Number(/<w:framePr[^>]*w:y="(-?\d+)"/.exec(pPr)?.[1] ?? 0) / 20,
        w: Number(/<w:framePr[^>]*w:w="(\d+)"/.exec(pPr)?.[1] ?? 0) / 20,
      }
    : undefined;
  const presentation = {
    ...(frame ? { frame } : {}),
    ...(/<w:sz w:val="(\d+)"/.test(src) ? { size: Number(/<w:sz w:val="(\d+)"/.exec(src)![1]) / 2 } : {}),
    ...(/<w:rFonts[^>]*w:ascii="([^"]*)"/.test(src) ? { family: /<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(src)![1] } : {}),
    ...(/<w:jc w:val="(center|right)"/.test(pPr) ? { align: /<w:jc w:val="(center|right)"/.exec(pPr)![1] as 'center' | 'right' } : {}),
    ...(/<w:spacing[^>]*w:after="(\d+)"/.test(pPr) ? { after: Number(/<w:spacing[^>]*w:after="(\d+)"/.exec(pPr)![1]) / 20 } : {}),
    ...(pPr.includes('<w:pageBreakBefore/>') ? { pageBreak: true } : {}),
  } as Presentation;
  if (level) return { kind: 'heading', level: Number(level), text, ...presentation };
  if (pPr.includes('<w:numPr')) {
    // Numbering lives in numbering.xml; a numFmt inline in the paragraph is the fallback.
    const numId = /<w:numId[^>]*w:val="(\d+)"/.exec(pPr)?.[1] ?? '';
    const marker = numbering[numId] ?? (/w:numFmt[^>]*w:val="decimal"/.test(pPr) ? 'number' : 'bullet');
    return { kind: 'list', marker, text, ...presentation };
  }
  return { kind: 'para', text, ...presentation };
}

/** numId → list marker, from a numbering.xml (the abstract numbering's first level). */
export function numberingMarkers(numberingXml: string): Record<string, 'bullet' | 'number'> {
  const out: Record<string, 'bullet' | 'number'> = {};
  const abstractFormat = (id: string) => {
    const start = numberingXml.indexOf(`<w:abstractNum w:abstractNumId="${id}"`);
    if (start < 0) return 'bullet';
    const end = numberingXml.indexOf('</w:abstractNum>', start);
    return /w:numFmt[^>]*w:val="decimal"/.test(numberingXml.slice(start, end < 0 ? undefined : end)) ? 'number' : 'bullet';
  };
  for (let i = numberingXml.indexOf('<w:num '); i >= 0; i = numberingXml.indexOf('<w:num ', i + 1)) {
    const tagEnd = numberingXml.indexOf('>', i);
    if (tagEnd < 0) break;
    const numId = /w:numId="([^"]*)"/.exec(numberingXml.slice(i, tagEnd))?.[1];
    if (!numId) continue;
    const abstractId = /w:abstractNumId[^>]*w:val="([^"]*)"/.exec(numberingXml.slice(i, numberingXml.indexOf('</w:num>', i) + 8))?.[1] ?? '';
    out[numId] = abstractFormat(abstractId);
  }
  return out;
}

/** Blocks of a document.xml in reading order; `numbering` resolves list markers. */
export function docxBlocks(documentXml: string, numbering: Record<string, 'bullet' | 'number'> = {}): Block[] {
  const bodyStart = documentXml.indexOf('<w:body');
  if (bodyStart < 0) return [];
  const bodyEnd = documentXml.indexOf('</w:body>', bodyStart);
  const body = documentXml.slice(documentXml.indexOf('>', bodyStart) + 1, bodyEnd < 0 ? documentXml.length : bodyEnd);
  const blocks: Block[] = [];
  // A flow page break (an empty paragraph with just a break) belongs to the next block.
  let pendingBreak = false;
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
      if (rows.length) {
        // A floating table carries its position in tblpPr.
        const tblPr = /<w:tblPr>[\s\S]*?<\/w:tblPr>/.exec(table)?.[0] ?? '';
        const frame = tblPr.includes('<w:tblpPr')
          ? {
              x: Number(/w:tblpX="(-?\d+)"/.exec(tblPr)?.[1] ?? 0) / 20,
              y: Number(/w:tblpY="(-?\d+)"/.exec(tblPr)?.[1] ?? 0) / 20,
              w: Number(/<w:tblW[^>]*w:w="(\d+)"/.exec(tblPr)?.[1] ?? 0) / 20,
            }
          : undefined;
        blocks.push({ kind: 'table', rows, ...(frame ? { frame } : {}), ...(pendingBreak ? { pageBreak: true } : {}) });
      }
      pendingBreak = false;
      i = end + '</w:tbl>'.length;
    } else if (opens(body, i, 'w:p')) {
      const end = body.indexOf('</w:p>', i);
      if (end < 0) break;
      const span = body.slice(i, end);
      // A bare page-break paragraph is flow plumbing for the framed blocks after it.
      if (/<w:br w:type="page"/.test(span) && !paragraphText(span).trim()) {
        pendingBreak = true;
        i = end + '</w:p>'.length;
        continue;
      }
      const b = paragraphBlock(span, numbering);
      if (b) blocks.push(pendingBreak ? { ...b, pageBreak: true } : b);
      pendingBreak = false;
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
  const numbering = parts.has('word/numbering.xml') ? numberingMarkers(new TextDecoder().decode(parts.get('word/numbering.xml')!)) : {};
  return blocksToMarkdown(docxBlocks(new TextDecoder().decode(xml), numbering));
}
