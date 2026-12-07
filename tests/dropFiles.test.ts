import { describe, expect, it } from 'vitest';
import { classifyFiles, defaultPaperSize, dragSummary, isImageFile, sortByName } from '../src/lib/dropFiles';

const f = (name: string, type = '') => ({ name, type });

describe('dropped files', () => {
  it('sorts by name the way people number scans', () => {
    expect(sortByName([f('scan-10.jpg'), f('scan-2.jpg'), f('Scan-1.jpg')]).map((x) => x.name)).toEqual(['Scan-1.jpg', 'scan-2.jpg', 'scan-10.jpg']);
  });

  it('recognises images by type or by extension', () => {
    expect(isImageFile(f('a.png', 'image/png'))).toBe(true);
    expect(isImageFile(f('photo.HEIC'))).toBe(true);
    expect(isImageFile(f('drawing.svg'))).toBe(true);
    expect(isImageFile(f('doc.pdf', 'application/pdf'))).toBe(false);
  });

  it('sorts files into images, PDFs, text and the rest', () => {
    const c = classifyFiles([f('b.pdf'), f('a.jpg', 'image/jpeg'), f('n.md'), f('x.zip', 'application/zip')]);
    expect(c.images.map((x) => x.name)).toEqual(['a.jpg']);
    expect(c.pdfs.map((x) => x.name)).toEqual(['b.pdf']);
    expect(c.texts.map((x) => x.name)).toEqual(['n.md']);
    expect(c.other.map((x) => x.name)).toEqual(['x.zip']);
  });

  it('counts what is dragged from the item types', () => {
    const items = [
      { kind: 'file', type: 'image/png' },
      { kind: 'file', type: 'image/jpeg' },
      { kind: 'file', type: 'application/pdf' },
    ] as unknown as DataTransferItemList;
    expect(dragSummary({ items, types: ['Files'] })).toEqual({ files: true, images: 2, pdfs: 1, texts: 0, other: 0, known: true });
  });

  it('marks the summary unknown when the browser hides the types', () => {
    const items = [{ kind: 'file', type: '' }] as unknown as DataTransferItemList;
    const s = dragSummary({ items, types: ['Files'] });
    expect(s.known).toBe(false);
    expect(s.files).toBe(true);
    expect(dragSummary({ items: [] as unknown as DataTransferItemList, types: ['text/plain'] }).files).toBe(false);
  });

  it('uses Letter in the US and A4 elsewhere', () => {
    expect(defaultPaperSize('en-US')).toEqual([612, 792]);
    expect(defaultPaperSize('de-DE')).toEqual([595.28, 841.89]);
    expect(defaultPaperSize('en-GB')).toEqual([595.28, 841.89]);
  });
});
