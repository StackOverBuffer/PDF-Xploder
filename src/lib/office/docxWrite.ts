/**
 * Writes a minimal but valid .docx package from blocks: document.xml with heading styles,
 * real list numbering (numbering.xml), a small styles.xml, and a stored-entry ZIP (the
 * app's zip() writer; OOXML readers accept stored entries). Best effort by design: no
 * images, headers or footers.
 */
import { zip, type ZipEntry } from '../zip';
import type { Block } from './blocks';
import type { ArtShape } from './art';

export interface ArtPage {
  page: number;
  shapes: ArtShape[];
  images: { id: number; rect: { x: number; y: number; w: number; h: number }; name: string; data: Uint8Array; png: boolean }[];
}

const EMU = 12700;

const mediaName = (ext: string, index: number) => `image${index}.${ext}`;
function name(img: { png: boolean }, index: number): string {
  return mediaName(img.png ? 'png' : 'jpeg', index);
}

/** A page's art as one out-of-flow paragraph: VML shapes and anchored images, page-relative. */
function artParagraph(art: ArtPage, pageHeight: number): string {
  const runs: string[] = [];
  art.shapes.forEach((s, i) => {
    const yTop = pageHeight - s.rect.y - s.rect.h;
    const style = `position:absolute;margin-left:${Math.round(s.rect.x * 100) / 100}pt;margin-top:${Math.round(yTop * 100) / 100}pt;`
      + `width:${Math.round(s.rect.w * 100) / 100}pt;height:${Math.round(s.rect.h * 100) / 100}pt;z-index:${-1000000 - i};`
      + 'mso-position-horizontal-relative:page;mso-position-vertical-relative:page';
    const fill = s.fill ? ` fillcolor="${s.fill}" filled="t"` : ' filled="f"';
    const stroke = s.stroke
      ? ` strokecolor="${s.stroke}" stroked="t" strokeweight="${Math.max(0.1, s.lineWidth ?? 1)}pt"`
      : ' stroked="f"';
    const v = 'urn:schemas-microsoft-com:vml';
    if (s.kind === 'rect') runs.push(`<w:r><w:pict><v:rect xmlns:v="${v}" style="${style}"${fill}${stroke}/></w:pict></w:r>`);
    else if (s.kind === 'line') runs.push(`<w:r><w:pict><v:line xmlns:v="${v}" style="${style}" from="${Math.round(s.rect.x * 100) / 100}pt,${Math.round(s.rect.y * 100) / 100}pt" to="${Math.round((s.rect.x + s.rect.w) * 100) / 100}pt,${Math.round((s.rect.y + s.rect.h) * 100) / 100}pt"${stroke}/></w:pict></w:r>`);
    else if (s.vml && s.size) {
      const h = `xmlns:v="${v}"`;
      runs.push(`<w:r><w:pict><v:shape ${h} style="${style}" coordsize="${Math.round(s.size.w * 100) / 100},${Math.round(s.size.h * 100) / 100}" path="${s.vml}"${fill}${stroke}>${s.fill ? '' : '<v:fill on="false"/>'}</v:shape></w:pict></w:r>`);
    }
  });
  art.images.forEach((img, i) => {
    const anchor = `<w:drawing><wp:anchor behindDoc="1" distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="0" locked="0" layoutInCell="1" allowOverlap="1">`
      + `<wp:simplePos x="0" y="0"/>`
      + `<wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(img.rect.x * EMU)}</wp:posOffset></wp:positionH>`
      + `<wp:positionV relativeFrom="page"><wp:posOffset>${Math.round((pageHeight - img.rect.y - img.rect.h) * EMU)}</wp:posOffset></wp:positionV>`
      + `<wp:extent cx="${Math.round(img.rect.w * EMU)}" cy="${Math.round(img.rect.h * EMU)}"/>`
      + `<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>`
      + `<wp:docPr id="${img.id + 1}" name="image${img.id + 1}"/><wp:cNvGraphicFramePr/>`
      + `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">`
      + `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${img.id + 1}" name="image${img.id + 1}"/><pic:cNvPicPr/></pic:nvPicPr>`
      + `<pic:blipFill><a:blip r:embed="${img.name}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${Math.round(img.rect.w * EMU)}" cy="${Math.round(img.rect.h * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
      + `</pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing>`;
    void i;
    runs.push(`<w:r>${anchor}</w:r>`);
  });
  return runs.length ? `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>${runs.join('')}</w:p>` : '';
}

const XMLDECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
  + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
  + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"'
  + ' xmlns:v="urn:schemas-microsoft-com:vml"'
  + ' xmlns:o="urn:schemas-microsoft-com:office:office"';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const run = (b: Extract<Block, { kind: 'heading' | 'para' | 'list' }>, text: string) => {
  // Real font sizes keep the page's hierarchy; the family only when it is a real name
  // (pdf.js reports standard fonts as generic CSS families, which Word needs not hear).
  const GENERIC = /^(sans-serif|serif|monospace|cursive|fantasy|system-ui)$/i;
  const realFamily = b.family && !GENERIC.test(b.family) ? b.family : undefined;
  const rPr = b.size === undefined && !realFamily && !b.color && !b.bold && !b.italic ? ''
    : `<w:rPr>${realFamily ? `<w:rFonts w:ascii="${esc(realFamily)}" w:hAnsi="${esc(realFamily)}"/>` : ''}`
      + `${b.color ? `<w:color w:val="${esc(b.color.replace(/^#/, ''))}"/>` : ''}${b.bold ? '<w:b/>' : ''}${b.italic ? '<w:i/>' : ''}${b.noProof ? '<w:noProof/>' : ''}${b.vanish ? '<w:vanish/>' : ''}`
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
export function docxFromBlocks(blocks: Block[], o: { title?: string; pageSize?: [number, number]; pageSizes?: [number, number][]; art?: ArtPage[] } = {}): Uint8Array {
  const sectOf = (size: [number, number]) =>
    `<w:sectPr><w:pgSz w:w="${Math.round(size[0] * 20)}" w:h="${Math.round(size[1] * 20)}"/>`
    + '<w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>';
  // Art images become media parts; their relationship ids are what the anchors embed.
  const media: ZipEntry[] = [];
  const imageRels: string[] = [];
  const imageDefaults: string[] = [];
  const artParagraphs = new Map<number, string>();
  if (o.art) {
    let imageIndex = 0;
    for (const page of o.art) {
      for (const img of page.images) {
        imageIndex++;
        media.push({ name: `word/media/${name(img, imageIndex)}`, data: img.data });
        imageRels.push(`<Relationship Id="rIdImg${imageIndex}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name(img, imageIndex)}"/>`);
        if (!imageDefaults.length) imageDefaults.push(`<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>`);
        img.name = `rIdImg${imageIndex}`;
        img.id = imageIndex;
      }
      const p = artParagraph(page, (o.pageSizes ?? [])[page.page]?.[1] ?? 0);
      if (p) artParagraphs.set(page.page, p);
    }
  }
  let body: string;
  if (o.pageSizes) {
    // One section per page: the section break at a page's end carries that page's size,
    // and starts the next page — the flow-break paragraphs become unnecessary.
    // One section per page — including pages without text, so their art still shows.
    const byPage = new Map<number, Block[]>();
    for (const b of blocks) {
      const page = b.page ?? 0;
      if (!byPage.has(page)) byPage.set(page, []);
      byPage.get(page)!.push(b);
    }
    const parts: string[] = [];
    const last = o.pageSizes.length - 1;
    for (let p = 0; p <= last; p++) {
      if (p > 0) parts.push(`<w:p><w:pPr>${sectOf(o.pageSizes[p - 1])}</w:pPr></w:p>`);
      if (artParagraphs.has(p)) parts.push(artParagraphs.get(p)!);
      for (const b of byPage.get(p) ?? []) parts.push(b.kind === 'table' ? table(b) : paragraph(b));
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
  const contentTypes = `${core ? CONTENT_TYPES.slice(0, -8) + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' : CONTENT_TYPES.slice(0, -8)}${imageDefaults.join('')}</Types>`;
  const documentRels = `${DOCUMENT_RELS.slice(0, -16)}${imageRels.join('')}</Relationships>`;
  return zip([
    { name: '[Content_Types].xml', data: new TextEncoder().encode(contentTypes) },
    { name: '_rels/.rels', data: new TextEncoder().encode(ROOT_RELS) },
    { name: 'word/_rels/document.xml.rels', data: new TextEncoder().encode(documentRels) },
    { name: 'word/document.xml', data: new TextEncoder().encode(`${XMLDECL}<w:document ${W}><w:body>${body}${sect}</w:body></w:document>`) },
    { name: 'word/styles.xml', data: new TextEncoder().encode(STYLES) },
    { name: 'word/numbering.xml', data: new TextEncoder().encode(NUMBERING) },
    ...(core ? [{ name: 'docProps/core.xml', data: new TextEncoder().encode(core) }] : []),
    ...media,
  ]);
}
