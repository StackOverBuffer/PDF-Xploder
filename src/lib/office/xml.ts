/** Small XML-string helpers shared by the OOXML readers (no parser dependency). */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** XML character and numeric references to text. */
export function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, g: string) => {
    if (g[0] === '#') {
      const hex = g[1] === 'x' || g[1] === 'X';
      return String.fromCodePoint(parseInt(hex ? g.slice(2) : g.slice(1), hex ? 16 : 10));
    }
    return ENTITIES[g] ?? m;
  });
}

/** The element `tag` opens at i (w:p, not w:pgSz); self-closing tags do not count. */
export function opensAt(src: string, i: number, tag: string): boolean {
  return src.startsWith(`<${tag}`, i) && ['>', ' ', '\t', '\n', '/'].includes(src[i + tag.length + 1]);
}

/** The matching closer's index for the element opening at `start` (tables and rows nest). */
export function closerOf(src: string, start: number, tag: string): number {
  const close = `</${tag}>`;
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (opensAt(src, i, tag) && src[i + tag.length + 1] !== '/') depth++;
    else if (src.startsWith(close, i)) {
      if (--depth === 0) return i;
      i += close.length - 1;
    }
  }
  return -1;
}
