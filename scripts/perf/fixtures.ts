/**
 * Large test documents for large.ts, made once and kept in .perf/fixtures (CI caches them):
 *
 *   - long.pdf: 2,000 pages of text (a long report or a book), with a word to search for
 *     on every 50th page,
 *   - scan.pdf: about 300 MB of scanned pages (one colour JPEG per page at 300 dpi, as a
 *     scanner or a phone app makes them).
 *
 * The scanned pages are JPEGs drawn and encoded by Chromium (a page of text with paper
 * grain, so they compress like real scans), embedded with pdf-lib.
 *
 * large.ts makes them when a file is missing (delete .perf/fixtures to make them again).
 */
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { chromium } from 'playwright';
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const FIXTURES = resolve('.perf/fixtures');
export const LONG_PDF = resolve(FIXTURES, 'long.pdf');
export const SCAN_PDF = resolve(FIXTURES, 'scan.pdf');
export const LONG_PAGES = 2000;
/** On every 50th page of long.pdf (40 matches): the search is timed with it. */
export const SEARCH_WORD = 'xylophone';
const SCAN_TARGET_BYTES = 300 * 1024 * 1024;
/** Distinct scanned images; pages reuse them, each with its own copy in the file. */
const SCAN_IMAGES = 12;

// A deterministic pseudo-random sequence: the same files on every machine.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

const WORDS = (
  'the of and to in is that for it as was with be by on not he this are or his from at which but have an they you were her she ' +
  'there been one all we their has would when if so no will more can about out up them some could what into him than then only ' +
  'report section budget figure table analysis results method sample period review annual summary appendix contract supplier ' +
  'delivery invoice quarter revenue growth market customer service quality process project schedule estimate measure'
).split(' ');

async function makeLong(path: string) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const rand = rng(42);
  for (let p = 0; p < LONG_PAGES; p++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Chapter ${Math.floor(p / 20) + 1}, page ${p + 1}`, { x: 60, y: 780, size: 16, font: bold });
    for (let line = 0; line < 46; line++) {
      const words = Array.from({ length: 13 }, () => WORDS[Math.floor(rand() * WORDS.length)]);
      if (p % 50 === 7 && line === 20) words[5] = SEARCH_WORD;
      page.drawText(words.join(' '), { x: 60, y: 745 - line * 15, size: 11, font, color: rgb(0.1, 0.1, 0.1) });
    }
    page.drawText(String(p + 1), { x: 290, y: 30, size: 9, font });
  }
  writeAtomic(path, await doc.save());
}

/** JPEGs of scanned pages, encoded by Chromium's canvas. */
async function scanImages(): Promise<Uint8Array[]> {
  const browser = await chromium.launch(process.env.PERF_CHROMIUM ? { executablePath: process.env.PERF_CHROMIUM } : {});
  try {
    const page = await browser.newPage();
    const out: Uint8Array[] = [];
    for (let i = 0; i < SCAN_IMAGES; i++) {
      const b64: string = await page.evaluate(
        ({ i, words }) => {
          let seed = 1000 + i;
          const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0), seed / 2 ** 32);
          // A4 at 300 dpi.
          const c = document.createElement('canvas');
          c.width = 2480;
          c.height = 3508;
          const g = c.getContext('2d')!;
          g.fillStyle = 'rgb(246,243,236)';
          g.fillRect(0, 0, c.width, c.height);
          g.fillStyle = '#222';
          g.font = 'bold 64px serif';
          g.fillText(`Scanned page ${i + 1}`, 200, 300);
          g.font = '42px serif';
          for (let y = 420; y < 3300; y += 62) {
            let line = '';
            for (let k = 0; k < 11; k++) line += words[Math.floor(rand() * words.length)] + ' ';
            g.fillText(line, 200, y);
          }
          // Paper grain and scanner noise: what makes scans big.
          const img = g.getImageData(0, 0, c.width, c.height);
          const d = img.data;
          for (let p = 0; p < d.length; p += 4) {
            const n = (rand() - 0.5) * 34;
            d[p] += n;
            d[p + 1] += n;
            d[p + 2] += n * 1.2;
          }
          g.putImageData(img, 0, 0);
          return c.toDataURL('image/jpeg', 0.85).split(',')[1];
        },
        { i, words: WORDS },
      );
      out.push(Buffer.from(b64, 'base64'));
    }
    return out;
  } finally {
    await browser.close();
  }
}

async function makeScan(path: string) {
  const images = await scanImages();
  const avg = images.reduce((n, b) => n + b.length, 0) / images.length;
  const pages = Math.round(SCAN_TARGET_BYTES / avg);
  const doc = await PDFDocument.create();
  for (let p = 0; p < pages; p++) {
    // Each page its own image object: a scan has no two identical pages.
    const img = await doc.embedJpg(images[p % images.length]);
    const page = doc.addPage([595.28, 841.89]);
    page.drawImage(img, { x: 0, y: 0, width: 595.28, height: 841.89 });
  }
  writeAtomic(path, await doc.save({ useObjectStreams: false }));
}

function writeAtomic(path: string, bytes: Uint8Array) {
  writeFileSync(path + '.tmp', bytes);
  renameSync(path + '.tmp', path);
}

export async function ensureFixtures() {
  mkdirSync(FIXTURES, { recursive: true });
  for (const [path, make] of [[LONG_PDF, makeLong], [SCAN_PDF, makeScan]] as const) {
    if (existsSync(path)) continue;
    const t = Date.now();
    await make(path);
    console.log(`Made ${path} (${(statSync(path).size / 1024 / 1024).toFixed(1)} MB) in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
}

