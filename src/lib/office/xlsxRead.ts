/**
 * Reads an .xlsx (SpreadsheetML) workbook: sheet names in workbook order, each sheet's
 * rows as strings. Supports inline strings, shared strings and plain values; cells are
 * placed by their r-reference. A best-effort reader for the files Excel, LibreOffice and
 * this app's own writer produce.
 */
import { closerOf, decodeEntities } from './xml';
import { readZip } from './zipRead';

export interface Sheet {
  name: string;
  rows: string[][];
}

/** "BC12" → the zero-based column index (B=1, C=2). */
function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    if (ch < 'A' || ch > 'Z') break;
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n - 1;
}

/** Attribute value out of one tag's source. */
const attr = (tag: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1] ?? '';

function sharedStrings(src: string): string[] {
  const out: string[] = [];
  for (let i = src.indexOf('<si>'); i >= 0; ) {
    const end = src.indexOf('</si>', i);
    if (end < 0) break;
    // A shared string is one <t> or rich-text runs: every tag out, the text stays.
    out.push(decodeEntities(src.slice(i + 4, end).replace(/<[^>]*>/g, '')));
    i = src.indexOf('<si>', end);
  }
  return out;
}

function sheetRows(src: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (let r = src.indexOf('<row'); r >= 0; ) {
    const rowTagEnd = src.indexOf('>', r);
    if (rowTagEnd < 0) break;
    if (src[rowTagEnd - 1] === '/') {
      // An empty self-closing row.
      r = src.indexOf('<row', rowTagEnd);
      continue;
    }
    const rowEnd = closerOf(src, r, 'row');
    if (rowEnd < 0) break;
    const cells: string[] = [];
    for (let c = src.indexOf('<c', r); c >= 0 && c < rowEnd; ) {
      const tagEnd = src.indexOf('>', c);
      if (tagEnd < 0) break;
      const cellEnd = src[tagEnd - 1] === '/' ? tagEnd : closerOf(src, c, 'c');
      if (cellEnd < 0) break;
      const tag = src.slice(c, tagEnd + 1);
      const body = src.slice(Math.min(tagEnd + 1, cellEnd), cellEnd);
      const column = colIndex(attr(tag, 'r') || '');
      const type = attr(tag, 't');
      let text = '';
      if (type === 'inlineStr') text = decodeEntities(body.replace(/<[^>]*>/g, ''));
      else {
        const v = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '';
        text = decodeEntities(type === 's' ? (shared[Number(v)] ?? '') : v);
      }
      if (column >= 0) {
        while (cells.length < column) cells.push('');
        cells[column] = text;
      }
      c = src.indexOf('<c', cellEnd);
    }
    const row = cells.map((v) => v.trim());
    if (row.some((v) => v !== '')) rows.push(row);
    r = src.indexOf('<row', rowEnd);
  }
  return rows;
}

/** The workbook's sheets in stored order, empty sheets included (with no rows). */
export async function xlsxSheets(bytes: Uint8Array): Promise<Sheet[]> {
  const parts = await readZip(bytes);
  const decoder = new TextDecoder();
  const text = (name: string) => {
    const part = parts.get(name);
    if (!part) throw new Error(`${name} is missing`);
    return decoder.decode(part);
  };
  const shared = parts.has('xl/sharedStrings.xml') ? sharedStrings(text('xl/sharedStrings.xml')) : [];
  // r:id → part path, from the workbook's relationships (targets are relative to xl/).
  const rels = text('xl/_rels/workbook.xml.rels');
  const targets = new Map<string, string>();
  for (let i = rels.indexOf('<Relationship'); i >= 0; i = rels.indexOf('<Relationship', i + 1)) {
    const tag = rels.slice(i, rels.indexOf('>', i) + 1);
    const id = attr(tag, 'Id');
    const target = attr(tag, 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  }
  const workbook = text('xl/workbook.xml');
  const sheets: Sheet[] = [];
  for (let i = workbook.indexOf('<sheet'); i >= 0; i = workbook.indexOf('<sheet', i + 1)) {
    const tag = workbook.slice(i, workbook.indexOf('>', i) + 1);
    const name = decodeEntities(attr(tag, 'name'));
    const part = targets.get(attr(tag, 'r:id') || attr(tag, 'id'));
    if (!part) continue;
    sheets.push({ name, rows: sheetRows(text(part), shared) });
  }
  return sheets;
}

/** The sheets as Markdown: one heading and one table per non-empty sheet. */
export function sheetsToMarkdown(sheets: Sheet[]): string {
  const lines: string[] = [];
  for (const s of sheets) {
    if (!s.rows.length) continue;
    lines.push(`# ${s.name}`);
    lines.push('');
    const [head = [], ...rows] = s.rows;
    lines.push(`| ${head.join(' | ')} |`);
    lines.push(`| ${head.map(() => '---').join(' | ')} |`);
    for (const r of rows) lines.push(`| ${r.join(' | ')} |`);
    lines.push('');
  }
  return lines.join('\n').trim();
}
