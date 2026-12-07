/**
 * The scanned picture of a page, and replacing it by a cleaned copy. A page
 * counts as scanned when one image covers at least half of it; only that
 * image's pixels change, so the page size, the way the image is placed and an
 * invisible OCR text layer drawn over it all stay as they were.
 */
import { PDFName, PDFNumber, PDFRawStream, PDFRef, type PDFDocument } from '@cantoo/pdf-lib';
import { isolatedImagePdf, pageImageUses, readImage, softMasks, type ImageCodec, type ImageSource } from '../optimize';
import { cleanScan, packBits, type CleanupOptions } from './cleanup';
import type { Raster } from './raster';

const N = (k: string) => PDFName.of(k);

export interface ScanImage {
  ref: PDFRef;
  stream: PDFRawStream;
  width: number;
  height: number;
  /** Pixels per inch as shown on the page. */
  dpi: number;
}

/** The image that covers most of a page, if it covers at least half of it. */
export function findScanImage(doc: PDFDocument, pageIndex: number, masks = softMasks(doc.context)): ScanImage | undefined {
  const page = doc.getPage(pageIndex);
  const { width: pw, height: ph } = page.getCropBox();
  let best: ScanImage | undefined;
  let bestArea = 0;
  for (const { ref, ctm } of pageImageUses(doc, page)) {
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream) || masks.has(ref.toString())) continue;
    if (stream.dict.lookup(N('ImageMask'))?.toString() === 'true') continue;
    const width = (stream.dict.lookup(N('Width')) as PDFNumber | undefined)?.asNumber?.() ?? 0;
    const height = (stream.dict.lookup(N('Height')) as PDFNumber | undefined)?.asNumber?.() ?? 0;
    const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
    if (!width || !height || area <= bestArea) continue;
    const shownW = Math.hypot(ctm[0], ctm[1]);
    const shownH = Math.hypot(ctm[2], ctm[3]);
    bestArea = area;
    best = { ref, stream, width, height, dpi: ((width / shownW + height / shownH) / 2) * 72 };
  }
  return best && bestArea >= pw * ph * 0.5 ? best : undefined;
}

/** Decode an image to RGBA with the codec, or undefined if it cannot be read. */
export async function decodeScan(img: ScanImage, codec: ImageCodec): Promise<Raster | undefined> {
  if (!codec.decodeRgb) return undefined;
  const src: ImageSource | undefined = readImage(img.stream)?.src ?? (await isolatedImagePdf(img.stream, { blackAndWhite: true }).catch(() => undefined));
  if (!src) return undefined;
  const rgb = await codec.decodeRgb(src, img.width, img.height);
  if (!rgb) return undefined;
  const data = new Uint8ClampedArray(img.width * img.height * 4);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    data[i] = rgb[j];
    data[i + 1] = rgb[j + 1];
    data[i + 2] = rgb[j + 2];
    data[i + 3] = 255;
  }
  return { width: img.width, height: img.height, data };
}

export interface CleanupReport {
  /** Pages whose image was cleaned. */
  cleaned: number;
  /** Pages without a scanned image (or with one that cannot be read). */
  skipped: number;
  /** Pages whose scan was straightened. */
  straightened: number;
}

/**
 * Clean the scanned images of the given pages (0-based). Images that pages
 * outside the list also show are left alone, so those pages do not change.
 * Pages in `keepAngle` are not straightened: their text layer (OCR) was placed
 * on the picture as it is and would no longer line up.
 */
export async function cleanPageImages(
  doc: PDFDocument,
  pages: number[],
  o: CleanupOptions,
  codec: ImageCodec,
  progress?: (done: number, total: number) => void,
  keepAngle: ReadonlySet<number> = new Set(),
): Promise<CleanupReport> {
  const ctx = doc.context;
  const masks = softMasks(ctx);
  const wanted = new Set(pages);
  const usedElsewhere = new Set<string>();
  doc.getPages().forEach((p, i) => {
    if (!wanted.has(i)) for (const u of pageImageUses(doc, p)) usedElsewhere.add(u.ref.toString());
  });
  const report: CleanupReport = { cleaned: 0, skipped: 0, straightened: 0 };
  const done = new Set<string>();
  for (const [k, index] of pages.entries()) {
    progress?.(k, pages.length);
    const img = findScanImage(doc, index, masks);
    const key = img?.ref.toString() ?? '';
    if (img && done.has(key)) {
      report.cleaned++;
      continue;
    }
    const pixels = img && !usedElsewhere.has(key) ? await decodeScan(img, codec) : undefined;
    if (!img || !pixels) {
      report.skipped++;
      continue;
    }
    const { image, ink, skew } = cleanScan(pixels, { ...o, deskew: o.deskew && !keepAngle.has(index) }, img.dpi);
    const dict = img.stream.dict.clone(ctx);
    for (const name of ['Filter', 'DecodeParms', 'Length', 'Decode', 'BitsPerComponent', 'ColorSpace', 'Width', 'Height']) dict.delete(N(name));
    dict.set(N('Width'), PDFNumber.of(img.width));
    dict.set(N('Height'), PDFNumber.of(img.height));
    let contents: Uint8Array | null;
    if (ink) {
      // Black and white: 1 bit per pixel, losslessly compressed.
      contents = ctx.flateStream(packBits(ink)).contents;
      dict.set(N('Filter'), N('FlateDecode'));
      dict.set(N('BitsPerComponent'), PDFNumber.of(1));
      dict.set(N('ColorSpace'), N('DeviceGray'));
    } else {
      const rgb = new Uint8Array(image.width * image.height * 3);
      for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) {
        rgb[j] = image.data[i];
        rgb[j + 1] = image.data[i + 1];
        rgb[j + 2] = image.data[i + 2];
      }
      contents = await codec.encodeJpeg({ rgb, width: image.width, height: image.height }, image.width, image.height, 0.85).catch(() => null);
      dict.set(N('Filter'), N('DCTDecode'));
      dict.set(N('BitsPerComponent'), PDFNumber.of(8));
      dict.set(N('ColorSpace'), N('DeviceRGB'));
    }
    if (!contents) {
      report.skipped++;
      continue;
    }
    ctx.assign(img.ref, PDFRawStream.of(dict, contents));
    done.add(key);
    report.cleaned++;
    if (skew) report.straightened++;
  }
  progress?.(pages.length, pages.length);
  return report;
}
