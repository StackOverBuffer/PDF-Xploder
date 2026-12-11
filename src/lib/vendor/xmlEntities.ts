/**
 * Stand-in for the `html-entities` package as @cantoo/pdf-lib and node-html-better-parser use it
 * (aliased in vite.config.ts).
 *
 * pdf-lib only escapes text for XML (XMP metadata, XFA templates, Factur-X) with `encode()`'s
 * defaults, and parses XML (XFA forms, SVG) whose entities are the five XML ones and numeric
 * references. The package carries every HTML entity name, twice (its CommonJS and ES builds both
 * end up in the bundle): about 25 KB gzipped of startup code for names XML never uses.
 */

const ESCAPE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** `encode(text)` with the package's defaults: the five special characters as named references. */
export function encode(text: string | undefined | null): string {
  return text ? String(text).replace(/[<>'"&]/g, (c) => ESCAPE[c]) : '';
}

/** Decodes the XML entities and numeric references; any other name is left as written. */
export function decode(text: string | undefined | null): string {
  if (!text) return '';
  return String(text).replace(/&(?:#(\d+)|#[xX]([\da-fA-F]+)|([a-zA-Z]+));/g, (all, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name] ?? all;
    const code = dec ? parseInt(dec, 10) : parseInt(hex!, 16);
    return code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code);
  });
}
