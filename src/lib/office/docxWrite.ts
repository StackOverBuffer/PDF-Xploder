/**
 * Writes a minimal but valid .docx package from blocks: document.xml with heading styles,
 * real list numbering (numbering.xml), a small styles.xml, and a stored-entry ZIP (the
 * app's zip() writer; OOXML readers accept stored entries). Best effort by design: no
 * images, headers or footers.
 */
import { zip } from '../zip';
import type { Block } from './blocks';

const XMLDECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const run = (b: Extract<Block, { kind: 'heading' | 'para' | 'list' }>, text: string) => {
  // Real font sizes keep the page's hierarchy; the family only when it is a real name
  // (pdf.js reports standard fonts as generic CSS families, which Word needs not hear).
  const GENERIC = /^(sans-serif|serif|monospace|cursive|fantasy|system-ui)$/i;
  const realFamily = b.family && !GENERIC.test(b.family) ? b.family : undefined;
  const rPr = b.size === undefined && !realFamily ? ''
    : `<w:rPr>${realFamily ? `<w:rFonts w:ascii="${esc(realFamily)}" w:hAnsi="${esc(realFamily)}"/>` : ''}`
      + `${b.size === undefined ? '' : `<w:sz w:val="${Math.round(b.size * 2)}"/><w:szCs w:val="${Math.round(b.size * 2)}"/>`}</w:rPr>`;
  return `<w:r>${rPr}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
};

function paragraph(b: Extract<Block, { kind: 'heading' | 'para' | 'list' }>): string {
  // Schema order inside pPr: pStyle, pageBreakBefore, framePr, numPr, spacing, jc.
  let pPr = '';
  if (b.kind === 'heading') pPr += `<w:pStyle w:val="Heading${Math.min(6, Math.max(1, Math.round(b.level)))}"/>`;
  if (b.pageBreak && !b.frame) pPr += '<w:pageBreakBefore/>';
  if (b.frame) {
    // Page-anchored frame: the block sits where the page had it; Word wraps inside the width.
    pPr += `<w:framePr w:wrap="none" w:vAnchor="page" w:hAnchor="page"`
      + ` w:x="${Math.round(b.frame.x * 20)}" w:y="${Math.round(b.frame.y * 20)}" w:w="${Math.round(b.frame.w * 20)}"/>`;
  }
  if (b.kind === 'list') pPr += `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${b.marker === 'number' ? 2 : 1}"/></w:numPr>`;
  if (b.after !== undefined) pPr += `<w:spacing w:before="0" w:after="${Math.max(0, Math.round(b.after * 20))}" w:line="240" w:lineRule="auto"/>`;
  if (b.align) pPr += `<w:jc w:val="${b.align}"/>`;
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${run(b, b.text)}</w:p>`;
}

const BORDERS = '<w:tblBorders>'
  + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="single" w:sz="4" w:color="auto"/>`).join('')
  + '</w:tblBorders>';

function table(b: Extract<Block, { kind: 'table' }>): string {
  const row = (cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc><w:p>${run({ kind: 'para', text: c }, c)}</w:p></w:tc>`).join('')}</w:tr>`;
  // A framed table floats at its page position (like the text frames).
  const tblPr = b.frame
    ? `<w:tblpPr w:leftFromText="0" w:rightFromText="0" w:horzAnchor="page" w:vertAnchor="page"`
      + ` w:tblpX="${Math.round(b.frame.x * 20)}" w:tblpY="${Math.round(b.frame.y * 20)}"/><w:tblW w:w="${Math.round(b.frame.w * 20)}" w:type="dxa"/>`
    : '';
  return `<w:tbl><w:tblPr>${tblPr}${BORDERS}</w:tblPr>${b.rows.map(row).join('')}</w:tbl>`;
}

const CONTENT_TYPES = `${XMLDECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
  + '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
  + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
  + '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
  + '</Types>';

const ROOT_RELS = `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
  + '</Relationships>';

const DOCUMENT_RELS = `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
  + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
  + '</Relationships>';

const headingStyle = (n: number, size: number) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/>`
  + `<w:pPr><w:keepNext/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;

const STYLES = `${XMLDECL}<w:styles ${W}>`
  + headingStyle(1, 32) + headingStyle(2, 28) + headingStyle(3, 24)
  + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>'
  + '</w:styles>';

const NUMBERING = `${XMLDECL}<w:numbering ${W}>`
  + '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>'
  + '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>'
  + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
  + '</w:numbering>';

/** A .docx package for the blocks; `pageSize` keeps one page size for all, `pageSizes`
 * (per page, positioned export) gives every page its own section — mixed portrait/landscape
 * documents keep each page's size. */
export function docxFromBlocks(blocks: Block[], o: { title?: string; pageSize?: [number, number]; pageSizes?: [number, number][] } = {}): Uint8Array {
  const sectOf = (size: [number, number]) =>
    `<w:sectPr><w:pgSz w:w="${Math.round(size[0] * 20)}" w:h="${Math.round(size[1] * 20)}"/>`
    + '<w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>';
  let body: string;
  if (o.pageSizes) {
    // One section per page: the section break at a page's end carries that page's size,
    // and starts the next page — the flow-break paragraphs become unnecessary.
    const parts: string[] = [];
    let currentPage = 0;
    for (const b of blocks) {
      const page = b.page ?? currentPage;
      while (currentPage < page) {
        parts.push(`<w:p><w:pPr>${sectOf(o.pageSizes[Math.min(currentPage, o.pageSizes.length - 1)])}</w:pPr></w:p>`);
        currentPage++;
      }
      parts.push(b.kind === 'table' ? table(b) : paragraph(b));
    }
    while (currentPage < o.pageSizes.length - 1) {
      parts.push(`<w:p><w:pPr>${sectOf(o.pageSizes[currentPage])}</w:pPr></w:p>`);
      currentPage++;
    }
    body = parts.join('');
  } else {
    body = blocks.map((b) => `${b.pageBreak && b.frame ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : ''}${b.kind === 'table' ? table(b) : paragraph(b)}`).join('');
  }
  const lastSize = o.pageSizes?.[o.pageSizes.length - 1] ?? o.pageSize;
  const sect = lastSize ? sectOf(lastSize) : '<w:sectPr/>';
  const core = o.title
    ? `${XMLDECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(o.title)}</dc:title></cp:coreProperties>`
    : '';
  return zip([
    { name: '[Content_Types].xml', data: new TextEncoder().encode(core ? `${CONTENT_TYPES.slice(0, -8)}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>` : CONTENT_TYPES) },
    { name: '_rels/.rels', data: new TextEncoder().encode(ROOT_RELS) },
    { name: 'word/_rels/document.xml.rels', data: new TextEncoder().encode(DOCUMENT_RELS) },
    { name: 'word/document.xml', data: new TextEncoder().encode(`${XMLDECL}<w:document ${W}><w:body>${body}${sect}</w:body></w:document>`) },
    { name: 'word/styles.xml', data: new TextEncoder().encode(STYLES) },
    { name: 'word/numbering.xml', data: new TextEncoder().encode(NUMBERING) },
    ...(core ? [{ name: 'docProps/core.xml', data: new TextEncoder().encode(core) }] : []),
  ]);
}
