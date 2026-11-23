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

const run = (text: string) => `<w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;

function paragraph(b: Extract<Block, { kind: 'heading' | 'para' | 'list' }>): string {
  if (b.kind === 'heading') {
    const level = Math.min(6, Math.max(1, Math.round(b.level)));
    return `<w:p><w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr>${run(b.text)}</w:p>`;
  }
  if (b.kind === 'list') {
    const numId = b.marker === 'number' ? 2 : 1;
    return `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>${run(b.text)}</w:p>`;
  }
  return `<w:p>${run(b.text)}</w:p>`;
}

const BORDERS = '<w:tblBorders>'
  + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="single" w:sz="4" w:color="auto"/>`).join('')
  + '</w:tblBorders>';

function table(b: Extract<Block, { kind: 'table' }>): string {
  const row = (cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc><w:p>${run(c)}</w:p></w:tc>`).join('')}</w:tr>`;
  return `<w:tbl><w:tblPr>${BORDERS}</w:tblPr>${b.rows.map(row).join('')}</w:tbl>`;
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

/** A .docx package for the blocks. */
export function docxFromBlocks(blocks: Block[], o: { title?: string } = {}): Uint8Array {
  const body = blocks.map((b) => (b.kind === 'table' ? table(b) : paragraph(b))).join('');
  const core = o.title
    ? `${XMLDECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(o.title)}</dc:title></cp:coreProperties>`
    : '';
  return zip([
    { name: '[Content_Types].xml', data: new TextEncoder().encode(core ? `${CONTENT_TYPES.slice(0, -8)}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>` : CONTENT_TYPES) },
    { name: '_rels/.rels', data: new TextEncoder().encode(ROOT_RELS) },
    { name: 'word/_rels/document.xml.rels', data: new TextEncoder().encode(DOCUMENT_RELS) },
    { name: 'word/document.xml', data: new TextEncoder().encode(`${XMLDECL}<w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`) },
    { name: 'word/styles.xml', data: new TextEncoder().encode(STYLES) },
    { name: 'word/numbering.xml', data: new TextEncoder().encode(NUMBERING) },
    ...(core ? [{ name: 'docProps/core.xml', data: new TextEncoder().encode(core) }] : []),
  ]);
}
