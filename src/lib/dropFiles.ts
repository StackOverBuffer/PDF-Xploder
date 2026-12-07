/** What was dropped or is being dragged: images, PDFs, text files, or something else. */
import { isPdfFile, textKind } from './textImport';

type Named = { name: string; type: string };

const IMAGE_EXT = /\.(png|jpe?g|jfif|gif|webp|bmp|avif|svg|heic|heif|tiff?|ico|apng)$/i;

export const isImageFile = (f: Named) => f.type.startsWith('image/') || IMAGE_EXT.test(f.name);

/** Formats only some browsers decode (HEIC: Safari; TIFF: Safari). */
export const isHeicFile = (f: Named) => /image\/hei[cf]/.test(f.type) || /\.hei[cf]$/i.test(f.name);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Natural name order: "scan-2" before "scan-10". */
export function sortByName<T extends { name: string }>(files: T[]): T[] {
  return [...files].sort((a, b) => collator.compare(a.name, b.name));
}

export function classifyFiles<T extends Named>(files: T[]): { images: T[]; pdfs: T[]; texts: T[]; other: T[] } {
  const out = { images: [] as T[], pdfs: [] as T[], texts: [] as T[], other: [] as T[] };
  for (const f of files) {
    if (isPdfFile(f)) out.pdfs.push(f);
    else if (isImageFile(f)) out.images.push(f);
    else if (textKind(f)) out.texts.push(f);
    else out.other.push(f);
  }
  return out;
}

export interface DragSummary {
  /** Files are being dragged (not text or pages). */
  files: boolean;
  images: number;
  pdfs: number;
  texts: number;
  other: number;
  /** Every item's type was readable (some browsers hide them until the drop). */
  known: boolean;
}

/** What a drag carries, read during dragover (only types are available then, not names). */
export function dragSummary(dt: Pick<DataTransfer, 'items' | 'types'>): DragSummary {
  const s: DragSummary = { files: Array.from(dt.types ?? []).includes('Files'), images: 0, pdfs: 0, texts: 0, other: 0, known: true };
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== 'file') continue;
    const t = item.type;
    if (!t) s.known = false;
    else if (t === 'application/pdf') s.pdfs++;
    else if (t.startsWith('image/')) s.images++;
    else if (t === 'text/plain' || t === 'text/markdown' || t === 'text/x-markdown') s.texts++;
    else s.other++;
  }
  return s;
}

const A4: [number, number] = [595.28, 841.89];
const LETTER: [number, number] = [612, 792];

/** Paper for new documents: Letter in the US and Canada, A4 elsewhere. */
export function defaultPaperSize(locale = typeof navigator === 'undefined' ? 'en' : navigator.language): [number, number] {
  return /^[a-z]{2,3}-(US|CA)\b/i.test(locale) ? LETTER : A4;
}
