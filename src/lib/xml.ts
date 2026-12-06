/**
 * A small XML reader and writer helpers, enough for XFDF (lib/fdf.ts). DOMParser is not
 * available in the PDF worker or in the tests, so this parses by hand: elements,
 * attributes, text, CDATA and the standard and numeric entities. Comments, processing
 * instructions and the doctype are skipped. Namespace prefixes are dropped from names.
 */

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
export type XmlNode = XmlElement | string;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

/** Text for an element's content. */
export function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}

/** Text for an attribute value in double quotes (line breaks kept as character references). */
export function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');
}

const localName = (n: string) => n.slice(n.indexOf(':') + 1);

/** Parse a document and return its root element. Throws on malformed markup. */
export function parseXml(src: string): XmlElement {
  let i = 0;
  const fail = (what: string): never => {
    throw new Error(`Invalid XML: ${what} at ${i}`);
  };
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  const top = () => stack[stack.length - 1];
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? src.length : lt;
    if (textEnd > i) {
      const t = decodeEntities(src.slice(i, textEnd));
      if (stack.length > 1) top().children.push(t);
      else if (t.trim()) fail('text outside the root element');
      i = textEnd;
      continue;
    }
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end < 0) fail('unclosed comment');
      i = end + 3;
    } else if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      if (end < 0) fail('unclosed CDATA');
      top().children.push(src.slice(i + 9, end));
      i = end + 3;
    } else if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      if (end < 0) fail('unclosed processing instruction');
      i = end + 2;
    } else if (src.startsWith('<!', i)) {
      // A doctype, possibly with an internal subset in brackets.
      let depth = 0;
      let j = i + 2;
      for (; j < src.length; j++) {
        if (src[j] === '[') depth++;
        else if (src[j] === ']') depth--;
        else if (src[j] === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[i + 1] === '/') {
      const end = src.indexOf('>', i);
      if (end < 0) fail('unclosed end tag');
      const name = localName(src.slice(i + 2, end).trim());
      const open = stack.pop();
      if (!open || stack.length === 0 || open.name !== name) fail(`unexpected </${name}>`);
      i = end + 1;
    } else {
      const m = /^<([^\s/>]+)/.exec(src.slice(i, i + 256));
      if (!m) fail('bad tag');
      const el: XmlElement = { name: localName(m![1]), attrs: {}, children: [] };
      i += m![0].length;
      const attr = /\s*([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/y;
      for (;;) {
        attr.lastIndex = i;
        const a = attr.exec(src);
        if (!a) break;
        const key = a[1];
        // xmlns declarations are not data.
        if (key !== 'xmlns' && !key.startsWith('xmlns:')) el.attrs[localName(key)] = decodeEntities(a[3] ?? a[4] ?? '');
        i = attr.lastIndex;
      }
      while (/\s/.test(src[i] ?? '')) i++;
      if (stack.length === 1 && root.children.some((c) => typeof c !== 'string')) fail('a second root element');
      top().children.push(el);
      if (src.startsWith('/>', i)) i += 2;
      else if (src[i] === '>') {
        i++;
        stack.push(el);
      } else fail('bad attribute');
    }
  }
  if (stack.length !== 1) fail(`unclosed <${top().name}>`);
  const el = root.children.find((c): c is XmlElement => typeof c !== 'string');
  if (!el) fail('no root element');
  return el!;
}

export const childElements = (el: XmlElement, name?: string): XmlElement[] =>
  el.children.filter((c): c is XmlElement => typeof c !== 'string' && (name === undefined || c.name === name));

export const childElement = (el: XmlElement, name: string): XmlElement | undefined => childElements(el, name)[0];

/** All text inside an element, its descendants included. */
export function textContent(el: XmlNode): string {
  return typeof el === 'string' ? el : el.children.map(textContent).join('');
}
