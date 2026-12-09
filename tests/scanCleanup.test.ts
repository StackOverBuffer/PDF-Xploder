import { describe, expect, it } from 'vitest';
import { decodePDFRawStream, PDFDocument, PDFName, PDFRawStream } from '@cantoo/pdf-lib';
import { draw, encodePng, hasCanvas } from './ocrHelpers';
import { createRaster, fillBox, rotateQuarter, rotateRaster, toGray, type Raster } from '../src/lib/ocr/raster';
import { adaptiveThreshold, adjustLevels, cleanScan, cleanupDoesSomething, DEFAULT_CLEANUP, dilate, components, edgeDarkness, findSpecks, levelsTable, packBits, paperBox, scanSkew } from '../src/lib/ocr/cleanup';
import { detectOrientation, turnsFromText } from '../src/lib/ocr/orientation';
import { analysePage } from '../src/lib/ocr/analyse';
import { cleanPageImages, findScanImage, imageBoxToPage } from '../src/lib/ocr/scanImages';
import type { ImageCodec } from '../src/lib/optimize';
import type { OcrPage } from '../src/lib/ocr/types';

const px = (r: Raster, x: number, y: number) => r.data[(y * r.width + x) * 4];

/** A grey page lit unevenly (dark at the right), with dark ink bars on it. */
function unevenPage(): Raster {
  const r = createRaster(300, 200);
  for (let y = 0; y < 200; y++)
    for (let x = 0; x < 300; x++) {
      const v = 230 - x * 0.4; // 230 at the left, 110 at the right
      const o = (y * 300 + x) * 4;
      r.data[o] = r.data[o + 1] = r.data[o + 2] = v;
    }
  // Each bar 90 levels darker than the paper around it (the right one lighter than the left paper).
  for (const x of [20, 140, 260]) {
    const v = Math.max(0, 230 - x * 0.4 - 90);
    fillBox(r, { x0: x, y0: 50, x1: x + 20, y1: 60 }, [v, v, v]);
  }
  return r;
}

describe('scan clean-up', () => {
  it('maps brightness and contrast through a lookup table', () => {
    expect(levelsTable(0, 0)[77]).toBe(77);
    expect(levelsTable(20, 0)[100]).toBe(151);
    const c = levelsTable(0, 50);
    expect(c[200]).toBeGreaterThan(200);
    expect(c[50]).toBeLessThan(50);
    const r = createRaster(1, 1, [100, 100, 100]);
    adjustLevels(r, -20, 0);
    expect(r.data[0]).toBe(49);
  });

  it('binarises unevenly lit pages with an adaptive threshold where a global one fails', () => {
    const page = unevenPage();
    const ink = adaptiveThreshold(toGray(page), 50);
    // Ink bars everywhere are found, the dark paper at the right is not ink.
    for (const x of [30, 150, 270]) expect(ink.data[55 * 300 + x]).toBe(1);
    expect(ink.data[150 * 300 + 280]).toBe(0);
    expect(ink.data[150 * 300 + 10]).toBe(0);
    let n = 0;
    for (const v of ink.data) n += v;
    expect(n).toBeGreaterThanOrEqual(3 * 200);
    expect(n).toBeLessThan(3 * 200 * 1.5);
  });

  it('finds connected components and removes isolated specks only', () => {
    const mask = { width: 60, height: 40, data: new Uint8Array(60 * 40) };
    const set = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) mask.data[y * 60 + x] = 1;
    };
    set(10, 10, 30, 14); // a stroke
    set(31, 8, 33, 10); // a dot next to it (like the dot of an i)
    set(50, 30, 52, 32); // an isolated speck
    set(5, 35, 6, 36); // a single-pixel speck
    const c = components(mask);
    expect(c.size.length - 1).toBe(4);
    const specks = findSpecks(mask, 3);
    expect(specks.data[30 * 60 + 50]).toBe(1);
    expect(specks.data[35 * 60 + 5]).toBe(1);
    expect(specks.data[8 * 60 + 31]).toBe(0);
    expect(specks.data[12 * 60 + 15]).toBe(0);
  });

  it('finds dark borders that run in from the edges, not dark ink inside', () => {
    const r = createRaster(100, 80, [240, 240, 240]);
    fillBox(r, { x0: 0, y0: 0, x1: 8, y1: 80 }, [20, 20, 20]); // left scanner edge
    fillBox(r, { x0: 0, y0: 72, x1: 100, y1: 80 }, [40, 40, 40]); // bottom shadow
    fillBox(r, { x0: 40, y0: 30, x1: 60, y1: 34 }, [0, 0, 0]); // text
    const b = edgeDarkness(toGray(r), 110);
    expect(b.data[40 * 100 + 3]).toBe(1);
    expect(b.data[76 * 100 + 50]).toBe(1);
    expect(b.data[32 * 100 + 50]).toBe(0);
    expect(b.data[20 * 100 + 50]).toBe(0);
  });

  it('cleans a noisy scan: white paper, black text, no specks, no border', () => {
    const r = createRaster(200, 150, [200, 195, 180]); // yellowish paper
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < r.data.length; i += 4) {
      const n = (rnd() - 0.5) * 30;
      r.data[i] += n;
      r.data[i + 1] += n;
      r.data[i + 2] += n;
    }
    fillBox(r, { x0: 0, y0: 0, x1: 200, y1: 6 }, [15, 15, 15]); // top border
    fillBox(r, { x0: 40, y0: 60, x1: 160, y1: 66 }, [40, 40, 40]); // a text line
    fillBox(r, { x0: 100, y0: 120, x1: 102, y1: 122 }, [30, 30, 30]); // a speck
    const { image, ink } = cleanScan(r, { ...DEFAULT_CLEANUP, deskew: false, speckSize: 0.8 }, 100);
    expect(ink).toBeDefined();
    expect(px(image, 100, 63)).toBe(0);
    expect(px(image, 100, 2)).toBe(255);
    expect(px(image, 101, 121)).toBe(255);
    let black = 0;
    for (const v of ink!.data) black += v;
    expect(black).toBeGreaterThanOrEqual(120 * 6 * 0.9);
    expect(black).toBeLessThan(120 * 6 * 1.3);
    // Without binarising, the border becomes paper colour and the text stays dark.
    const soft = cleanScan(r, { ...DEFAULT_CLEANUP, deskew: false, brightness: 10, contrast: 20, binarize: false, speckSize: 0 }, 100);
    expect(soft.ink).toBeUndefined();
    expect(px(soft.image, 100, 2)).toBeGreaterThan(200);
    expect(px(soft.image, 100, 63)).toBeLessThan(60);
  });

  it('packs an ink mask into 1-bit rows, black as 0', () => {
    const ink = { width: 10, height: 2, data: new Uint8Array(20) };
    ink.data[0] = 1;
    ink.data[9] = 1;
    ink.data[10 + 4] = 1;
    expect([...packBits(ink)]).toEqual([0x7f, 0xbf, 0xf7, 0xff]);
  });
});

/** A 150 dpi page of "words": dark blocks in lines, on slightly grey paper, without a canvas. */
function blockPage(): Raster {
  const r = createRaster(1000, 1300, [240, 238, 232]);
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 150; y < 1150; y += 34) {
    let x = 120;
    while (x < 860) {
      const w = 20 + Math.round(rnd() * 70);
      fillBox(r, { x0: x, y0: y, x1: Math.min(880, x + w), y1: y + 14 }, [30, 30, 30]);
      x += w + 12;
    }
  }
  return r;
}

describe('straightening skewed scans', () => {
  it('finds no skew on straight, blank and nearly straight pages', () => {
    expect(scanSkew(blockPage(), 150)).toBe(0);
    expect(scanSkew(createRaster(800, 1000), 150)).toBe(0);
    expect(scanSkew(rotateRaster(blockPage(), 0.1, [240, 238, 232]), 150)).toBe(0);
  });

  it('measures the skew both ways and with text lines running down the image', () => {
    for (const deg of [2.5, -4, 9]) {
      const skewed = rotateRaster(blockPage(), deg, [240, 238, 232]);
      expect(scanSkew(skewed, 150), `skew ${deg}`).toBeCloseTo(deg, 0);
      // The same scan stored turned a quarter: turning it back by the answer straightens it.
      for (const q of [1, 3]) {
        const turned = rotateQuarter(skewed, q);
        const a = scanSkew(turned, 150);
        expect(Math.abs(a), `skew ${deg}, quarter ${q}`).toBeCloseTo(Math.abs(deg), 0);
        expect(scanSkew(rotateRaster(turned, -a, [240, 238, 232]), 150)).toBe(0);
      }
    }
  });

  it('straightens the picture in clean-up, keeping its size, and only when asked', () => {
    const skewed = rotateRaster(blockPage(), 3, [240, 238, 232]);
    const done = cleanScan(skewed, DEFAULT_CLEANUP, 150);
    expect(done.skew).toBeCloseTo(3, 0);
    expect(done.image.width).toBe(1000);
    expect(done.image.height).toBe(1300);
    expect(scanSkew(done.image, 150)).toBe(0);
    // The corners turned in are paper (white once binarised), not black.
    expect(px(done.image, 2, 2)).toBe(255);
    expect(px(done.image, 997, 1297)).toBe(255);
    const kept = cleanScan(skewed, { ...DEFAULT_CLEANUP, deskew: false }, 150);
    expect(kept.skew).toBe(0);
    expect(scanSkew(kept.image, 150)).toBeCloseTo(3, 0);
  });

  it('counts straightening, turning and cutting as something to do', () => {
    const none = { ...DEFAULT_CLEANUP, binarize: false, removeBorders: false, speckSize: 0, deskew: false, rotate: false, cropToPaper: false };
    expect(cleanupDoesSomething(none)).toBe(false);
    expect(cleanupDoesSomething({ ...none, deskew: true })).toBe(true);
    expect(cleanupDoesSomething({ ...none, rotate: true })).toBe(true);
    expect(cleanupDoesSomething({ ...none, cropToPaper: true })).toBe(true);
  });
});

/** The block page shrunk onto a larger scanner background of the given grey, its top left corner at (100, 80). */
function onBackground(grey: number): Raster {
  const sheet = blockPage();
  const r = createRaster(1200, 1500, [grey, grey, grey]);
  for (let y = 0; y < sheet.height; y++) r.data.set(sheet.data.subarray(y * sheet.width * 4, (y + 1) * sheet.width * 4), ((y + 80) * r.width + 100) * 4);
  return r;
}

describe('cutting scans to the paper', () => {
  it('finds the sheet on a dark or grey scanner background', () => {
    for (const grey of [20, 120]) {
      const b = paperBox(onBackground(grey), 150)!;
      expect(b, `background ${grey}`).not.toBeNull();
      // The sheet spans x 100–1100 and y 80–1380; the box lies just inside, within a few small pixels.
      expect(b.x0).toBeGreaterThanOrEqual(100);
      expect(b.x0).toBeLessThan(115);
      expect(b.y0).toBeGreaterThanOrEqual(80);
      expect(b.y0).toBeLessThan(95);
      expect(b.x1).toBeLessThanOrEqual(1100);
      expect(b.x1).toBeGreaterThan(1085);
      expect(b.y1).toBeLessThanOrEqual(1380);
      expect(b.y1).toBeGreaterThan(1365);
    }
  });

  it('leaves pages alone that are paper to the edges or lie on a background like the paper', () => {
    expect(paperBox(blockPage(), 150)).toBeNull();
    expect(paperBox(onBackground(235), 150)).toBeNull();
    expect(paperBox(createRaster(800, 1000, [30, 30, 30]), 150)).toBeNull();
    // A dark picture at one edge of a page is not a scanner background.
    const page = blockPage();
    fillBox(page, { x0: 0, y0: 0, x1: 1000, y1: 300 }, [25, 25, 25]);
    expect(paperBox(page, 150)).toBeNull();
  });

  it('finds the sheet after straightening a skewed scan and reports it with the clean-up', () => {
    const skewed = rotateRaster(onBackground(30), 3, [30, 30, 30]);
    const r = cleanScan(skewed, DEFAULT_CLEANUP, 150);
    expect(r.skew).toBeCloseTo(3, 0);
    expect(r.paper).toBeDefined();
    expect(Math.abs(r.paper!.x0 - 100)).toBeLessThan(20);
    expect(Math.abs(r.paper!.y1 - 1380)).toBeLessThan(20);
    expect(cleanScan(skewed, { ...DEFAULT_CLEANUP, cropToPaper: false }, 150).paper).toBeUndefined();
  });

  it('maps a box in the picture to the page through the image placement', () => {
    // An image of 200 × 100 pixels drawn at (10, 20), 400 × 200 points.
    expect(imageBoxToPage({ x0: 50, y0: 25, x1: 150, y1: 75 }, { width: 200, height: 100, ctm: [400, 0, 0, 200, 10, 20] })).toEqual({ x: 110, y: 70, width: 200, height: 100 });
    // The same image turned a quarter (drawn 200 wide and 400 tall).
    const r = imageBoxToPage({ x0: 0, y0: 0, x1: 100, y1: 100 }, { width: 200, height: 100, ctm: [0, 400, -200, 0, 210, 20] });
    expect(r).toEqual({ x: 10, y: 20, width: 200, height: 200 });
  });
});

/**
 * An upright poster: a few short lines of small "words" at the bottom, a wide frame
 * of long vertical stripes (a textured border) and big solid display letters.
 */
function posterPage(): Raster {
  const r = createRaster(1000, 1400, [240, 238, 232]);
  for (let x = 0; x < 1000; x += 14) {
    fillBox(r, { x0: x, y0: 30, x1: x + 6, y1: 1370 }, [60, 60, 60]);
    if (x === 70) x = 916; // the stripes fill a band at the left and the right only
  }
  for (const [x0, x1] of [[100, 300], [380, 580], [660, 860]]) fillBox(r, { x0, y0: 150, x1, y1: 700 }, [20, 20, 20]);
  let seed = 5;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 1000; y < 1250; y += 34) {
    let x = 160;
    while (x < 780) {
      const w = 20 + Math.round(rnd() * 60);
      fillBox(r, { x0: x, y0: y, x1: Math.min(800, x + w), y1: y + 14 }, [30, 30, 30]);
      x += w + 12;
    }
  }
  return r;
}

describe('posters, frames and display lettering', () => {
  it('judges line direction and skew by the words, not by frames and big letters', async () => {
    const poster = posterPage();
    expect(scanSkew(poster, 150)).toBe(0);
    for (const q of [0, 1, 2, 3]) {
      const turned = rotateQuarter(poster, q);
      const o = await detectOrientation(turned, 150);
      // Upright or upside down may stay open (no ascenders in blocks), but never a quarter turn off.
      if (o.turns !== null) expect([(4 - q) % 4, (6 - q) % 4], `turned ${q}`).toContain(o.turns);
      const a = await analysePage(turned, { dpi: 150, detectSkew: true, detectRotation: true, styles: false, tables: false, pictures: false }, async (img) => ({ width: img.width, height: img.height, lines: [], confidence: 0 }));
      expect(a.quarterTurns % 2, `OCR, turned ${q}`).toBe(q % 2);
      expect(a.skew).toBe(0);
    }
  });
});

describe('orientation from the text layer', () => {
  const item = (str: string, a: number, b: number) => ({ str, transform: [a, b, -b, a, 0, 0] });
  it('turns pages so that their text reads left to right', () => {
    const text = 'Some text on the page';
    expect(turnsFromText([item(text, 12, 0)], 0)).toBe(0);
    // Text drawn upwards (90° counter-clockwise) is upright on a page shown turned 90° clockwise.
    expect(turnsFromText([item(text, 0, 12)], 0)).toBe(1);
    expect(turnsFromText([item(text, -12, 0)], 0)).toBe(2);
    expect(turnsFromText([item(text, 0, -12)], 0)).toBe(3);
    // A page already shown turned: only the difference is added.
    expect(turnsFromText([item(text, 0, 12)], 90)).toBe(0);
    expect(turnsFromText([item(text, 12, 0)], 270)).toBe(1);
  });
  it('needs enough text and a clear majority', () => {
    expect(turnsFromText([item('ab', 0, 12)], 0)).toBeNull();
    expect(turnsFromText([item('a long line of text', 12, 0), item('another long line ok', 0, 12)], 0)).toBeNull();
    expect(turnsFromText([], 0)).toBeNull();
  });
});

const SAMPLE = [
  'Sehr geehrte Damen und Herren, wir bedanken uns für Ihre Anfrage',
  'und bieten Ihnen hiermit die folgenden Leistungen an. Bitte prüfen',
  'Sie unser Angebot; bei Fragen stehen wir Ihnen gerne zur Verfügung.',
  'The quick brown fox jumps over the lazy dog while the band plays.',
  'Mit freundlichen Grüßen aus Köln, Ihre Buchhaltung und das Team.',
];

/** A portrait page of text at 150 dpi. */
function textPage(deg = 0): Raster {
  const w = 1240;
  const h = 1754;
  return draw(w, h, (g) => {
    g.translate(w / 2, h / 2);
    g.rotate((deg * Math.PI) / 180);
    g.translate(-w / 2, -h / 2);
    g.font = '28px "DejaVu Sans"';
    for (let k = 0; k < 4; k++) SAMPLE.forEach((t, i) => g.fillText(k % 2 ? t.toLowerCase() : t, 90, 200 + k * 330 + i * 50));
  });
}

describe.skipIf(!hasCanvas)('orientation of scanned pages', () => {
  it('finds the quarter turns that make a page upright, also when slightly skewed', async () => {
    for (const deg of [0, 1.5]) {
      const page = textPage(deg);
      for (const q of [0, 1, 2, 3]) {
        const r = await detectOrientation(rotateQuarter(page, q), 150);
        expect(r.turns, `turned ${q}, skew ${deg}`).toBe((4 - q) % 4);
        expect(r.method).toBe('layout');
      }
    }
  });

  it('leaves blank pages and pictures alone', async () => {
    expect((await detectOrientation(createRaster(600, 800), 100)).turns).toBeNull();
    const photo = createRaster(600, 800);
    for (let y = 0; y < 800; y++)
      for (let x = 0; x < 600; x++) {
        const o = (y * 600 + x) * 4;
        photo.data[o] = photo.data[o + 1] = photo.data[o + 2] = 128 + 120 * Math.sin(Math.hypot(x - 300, y - 400) / 40);
      }
    expect((await detectOrientation(photo, 100)).turns).toBeNull();
  });

  it('asks the recogniser when the picture leaves upright and upside down open', async () => {
    // Capitals and digits only: as many strokes above as below, so the layout cannot tell.
    const page = draw(1240, 900, (g) => {
      g.font = '40px "DejaVu Sans"';
      for (let i = 0; i < 10; i++) g.fillText('HOXIHONOXIH OXOHIXO NOXHIO', 90, 120 + i * 70);
    });
    const down = rotateQuarter(page, 2);
    let calls = 0;
    // A fake recogniser that reads the strip as it is badly and the strip turned 180° well.
    const probe = async (img: Raster): Promise<OcrPage> => {
      calls++;
      const conf = calls % 2 ? 30 : 90; // the second reading (turned 180°) is better
      return { width: img.width, height: img.height, confidence: conf, lines: [{ box: { x0: 0, y0: 0, x1: 1, y1: 1 }, baseline: { x0: 0, y0: 0, x1: 1, y1: 0 }, rowHeight: 1, words: [{ text: 'word', conf, box: { x0: 0, y0: 0, x1: 1, y1: 1 }, symbols: [] }] }] };
    };
    const r = await detectOrientation(down, 150, probe);
    expect(r).toEqual({ turns: 2, method: 'ocr' });
    expect(calls).toBe(2);
  });
});


describe('cleaning the scanned images of pages', () => {
  /** Decodes RGB sources as they are; encodes "JPEGs" as a marker. */
  const codec: ImageCodec = {
    encodeJpeg: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    decodeRgb: async (src) => ('rgb' in src ? src.rgb : null),
  };

  async function scanDoc(): Promise<PDFDocument> {
    const doc = await PDFDocument.create();
    const r = createRaster(170, 220, [235, 230, 220]);
    fillBox(r, { x0: 0, y0: 0, x1: 170, y1: 10 }, [10, 10, 10]);
    fillBox(r, { x0: 20, y0: 50, x1: 150, y1: 56 }, [30, 30, 30]);
    fillBox(r, { x0: 80, y0: 150, x1: 81, y1: 151 }, [20, 20, 20]);
    const png = await doc.embedPng(encodePng(r));
    for (let i = 0; i < 2; i++) {
      const page = doc.addPage([612, 792]);
      page.drawImage(png, { x: 0, y: 0, width: 612, height: 792 });
      // An invisible OCR text layer.
      page.drawText('Invisible OCR text', { x: 72, y: 600, size: 12, renderMode: 3 } as Parameters<typeof page.drawText>[1]);
    }
    const logo = doc.addPage([612, 792]);
    logo.drawImage(png, { x: 10, y: 10, width: 50, height: 60 });
    // As read from a file: images are embedded when saving.
    return PDFDocument.load(await doc.save());
  }

  it('finds the image that covers a page and its resolution', async () => {
    const doc = await scanDoc();
    const s = findScanImage(doc, 0)!;
    expect(s.width).toBe(170);
    expect(s.dpi).toBeCloseTo(20, 0);
    expect(findScanImage(doc, 2)).toBeUndefined();
  });

  it('replaces the image by a 1-bit cleaned copy and keeps the page and its text', async () => {
    const doc = await scanDoc();
    const s = findScanImage(doc, 0)!;
    const contentBefore = doc.getPage(0).node.Contents()!.toString();
    // The image is also shown on page 3 (not in the list): it must stay.
    expect(await cleanPageImages(doc, [0, 1], { ...DEFAULT_CLEANUP, speckSize: 2 }, codec)).toEqual({ cleaned: 0, skipped: 2, straightened: 0, cropped: 0 });
    const report = await cleanPageImages(doc, [0, 1, 2], { ...DEFAULT_CLEANUP, speckSize: 2 }, codec);
    expect(report).toEqual({ cleaned: 2, skipped: 1, straightened: 0, cropped: 0 });
    const img = doc.context.lookup(s.ref) as PDFRawStream;
    expect(img.dict.lookup(PDFName.of('BitsPerComponent'))?.toString()).toBe('1');
    expect(img.dict.lookup(PDFName.of('ColorSpace'))?.toString()).toBe('/DeviceGray');
    expect(img.dict.lookup(PDFName.of('Width'))?.toString()).toBe('170');
    const bits = decodePDFRawStream(img).decode();
    const row = Math.ceil(170 / 8);
    const black = (x: number, y: number) => !(bits[y * row + (x >> 3)] & (0x80 >> (x & 7)));
    expect(black(85, 53)).toBe(true); // the text line
    expect(black(85, 5)).toBe(false); // the border
    expect(black(80, 150)).toBe(false); // the speck
    expect(black(5, 100)).toBe(false); // the paper
    expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(doc.getPage(0).node.Contents()!.toString()).toBe(contentBefore);
    const saved = await PDFDocument.load(await doc.save());
    expect(saved.getPageCount()).toBe(3);
  });

  it('straightens skewed scans, except on pages whose text layer must keep lining up', async () => {
    // A skewed scan on one page of its own, as read from a file.
    const skewedPage = async () => {
      const d = await PDFDocument.create();
      d.addPage([480, 624]).drawImage(await d.embedPng(encodePng(rotateRaster(blockPage(), 3, [240, 238, 232]))), { x: 0, y: 0, width: 480, height: 624 });
      return PDFDocument.load(await d.save());
    };
    // Each page shows its own copy, so both are judged on their own.
    const two = await PDFDocument.create();
    for (const src of [await skewedPage(), await skewedPage()]) two.addPage((await two.copyPages(src, [0]))[0]);
    const report = await cleanPageImages(two, [0, 1], DEFAULT_CLEANUP, codec, undefined, new Set([1]));
    expect(report).toEqual({ cleaned: 2, skipped: 0, straightened: 1, cropped: 0 });
  });

  it('cuts a page to its paper with the crop box, keeping the picture and its placement', async () => {
    const d = await PDFDocument.create();
    d.addPage([576, 720]).drawImage(await d.embedPng(encodePng(onBackground(25))), { x: 0, y: 0, width: 576, height: 720 });
    const doc = await PDFDocument.load(await d.save());
    const contentBefore = doc.getPage(0).node.Contents()!.toString();
    const report = await cleanPageImages(doc, [0], DEFAULT_CLEANUP, codec);
    expect(report.cropped).toBe(1);
    const cb = doc.getPage(0).getCropBox();
    // 0.48 pt per pixel: the sheet spans x 48–528 and y 720 − 1380·0.48 = 57.6 … 720 − 80·0.48 = 681.6.
    expect(cb.x).toBeGreaterThanOrEqual(48);
    expect(cb.x).toBeLessThan(56);
    expect(cb.x + cb.width).toBeLessThanOrEqual(528);
    expect(cb.x + cb.width).toBeGreaterThan(520);
    expect(cb.y).toBeGreaterThanOrEqual(57.6);
    expect(cb.y + cb.height).toBeLessThanOrEqual(681.6);
    expect(doc.getPage(0).getMediaBox()).toEqual({ x: 0, y: 0, width: 576, height: 720 });
    expect(doc.getPage(0).node.Contents()!.toString()).toBe(contentBefore);
  });

  it('keeps colour images as JPEG when not binarising', async () => {
    const doc = await scanDoc();
    const s = findScanImage(doc, 0)!;
    await cleanPageImages(doc, [0, 1, 2], { ...DEFAULT_CLEANUP, binarize: false, contrast: 20 }, codec);
    const img = doc.context.lookup(s.ref) as PDFRawStream;
    expect(img.dict.lookup(PDFName.of('Filter'))?.toString()).toBe('/DCTDecode');
    expect([...img.contents]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
  });
});

describe('mask dilation', () => {
  it('grows a mask by a square neighbourhood', () => {
    const m = { width: 9, height: 7, data: new Uint8Array(63) };
    m.data[3 * 9 + 4] = 1;
    const d = dilate(m, 2);
    let n = 0;
    for (const v of d.data) n += v;
    expect(n).toBe(25);
    expect(d.data[1 * 9 + 2]).toBe(1);
    expect(d.data[0 * 9 + 4]).toBe(0);
    expect(dilate(m, 0)).toBe(m);
  });
});
