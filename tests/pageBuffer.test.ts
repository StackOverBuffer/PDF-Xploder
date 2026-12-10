import { describe, expect, it } from 'vitest';
import { pageBuffer } from '../src/lib/render/pageBuffer';
import type { PDFPageProxy } from 'pdfjs-dist';

const page = (n: number, cleaned: number[]) => ({ pageNumber: n, cleanup: () => (cleaned.push(n), true) }) as unknown as PDFPageProxy;

describe('decoded pages kept after drawing', () => {
  it('cleans up the pages drawn longest ago, beyond the ones it keeps', () => {
    const cleaned: number[] = [];
    const buf = pageBuffer(3);
    const pages = [1, 2, 3, 4, 5].map((n) => page(n, cleaned));
    for (const p of pages) buf.drawn(p);
    expect(cleaned).toEqual([1, 2]);
    expect(buf.size).toBe(3);
  });

  it('keeps a page drawn again (another zoom, its thumbnail) as one of the latest', () => {
    const cleaned: number[] = [];
    const buf = pageBuffer(2);
    const [a, b, c] = [1, 2, 3].map((n) => page(n, cleaned));
    buf.drawn(a);
    buf.drawn(b);
    buf.drawn(a);
    buf.drawn(c);
    expect(cleaned).toEqual([2]);
  });

  it('goes on when a page of a closed document cannot be cleaned up', () => {
    const buf = pageBuffer(1);
    buf.drawn({ cleanup: () => { throw new Error('closed'); } } as unknown as PDFPageProxy);
    expect(() => buf.drawn(page(2, []))).not.toThrow();
  });
});
