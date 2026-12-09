/**
 * Draws every page of a PDF in Node.js with pdf.js (the renderer the app uses) on
 * @napi-rs/canvas (pdf.js's own canvas for Node.js, already installed with pdfjs-dist), and
 * compares two drawings pixel by pixel. Used by renderSave.e2e.ts to catch a save that
 * changes how a document looks.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const require = createRequire(import.meta.url);
const pdfjsRoot = resolve(require.resolve('pdfjs-dist/package.json'), '..');
const canvas = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas');

export interface Picture {
  width: number;
  height: number;
  /** RGBA, row by row. */
  data: Uint8ClampedArray;
}

/** A page area in PDF points from the bottom left of the page as drawn (crop box, before /Rotate). */
export type PdfRect = [number, number, number, number];

export interface RenderedPage extends Picture {
  /** Turns a rectangle in the page's PDF coordinates into canvas pixels [x0, y0, x1, y1]. */
  toPixels(rect: PdfRect): [number, number, number, number];
}

/**
 * Every page at `scale` (1 = 72 pixels per inch): with `annotations` the comments' and fields'
 * appearances are drawn as a printout shows them, without it only the page itself.
 */
export async function renderPages(data: Uint8Array, annotations: boolean, scale = 1.25): Promise<RenderedPage[]> {
  const task = pdfjs.getDocument({
    // A copy as a plain Uint8Array: pdf.js refuses a Buffer and takes over the array it is given.
    data: new Uint8Array(data),
    cMapUrl: `${pdfjsRoot}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfjsRoot}/standard_fonts/`,
    wasmUrl: `${pdfjsRoot}/wasm/`,
    verbosity: 0,
  });
  const pdf = await task.promise;
  try {
    const out: RenderedPage[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const vp = page.getViewport({ scale });
      const width = Math.ceil(vp.width);
      const height = Math.ceil(vp.height);
      const c = canvas.createCanvas(width, height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      await page.render({ canvas: c as unknown as HTMLCanvasElement, viewport: vp, annotationMode: annotations ? pdfjs.AnnotationMode.ENABLE : pdfjs.AnnotationMode.DISABLE }).promise;
      const img = ctx.getImageData(0, 0, width, height);
      out.push({
        width,
        height,
        data: new Uint8ClampedArray(img.data),
        toPixels(rect) {
          const [ax, ay] = vp.convertToViewportPoint(rect[0], rect[1]) as number[];
          const [bx, by] = vp.convertToViewportPoint(rect[2], rect[3]) as number[];
          return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
        },
      });
      page.cleanup();
    }
    return out;
  } finally {
    await task.destroy();
  }
}

/** An area of a picture in pixels: [x0, y0, x1, y1], x1 and y1 excluded. */
export type Box = [number, number, number, number];

export interface Difference {
  /** Pixels compared (inside the area, outside the masks). */
  counted: number;
  /** Of those, pixels that are not white in either picture. */
  ink: number;
  /** Pixels whose colour differs by more than the tolerance in any channel. */
  pixels: number;
  /** The largest difference in one channel, 0 to 255. */
  maxDelta: number;
  /** The second picture, greyed out, with the differing pixels in red and the pixels left out in blue. */
  picture: Picture;
}

export interface CompareOptions {
  /** Compare only inside these areas (default: the whole picture). */
  inside?: Box[];
  /** Leave these areas out, e.g. where a test added a comment on purpose. */
  mask?: Box[];
  /** Colour difference per channel (0 to 255) that still counts as the same: absorbs rounding noise. */
  tolerance?: number;
}

const within = (boxes: Box[], x: number, y: number) => boxes.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1);

/** Compares two drawings of the same page pixel by pixel. */
export function compare(a: Picture, b: Picture, { inside, mask = [], tolerance = 8 }: CompareOptions = {}): Difference {
  if (a.width !== b.width || a.height !== b.height) throw new Error('compare() needs two pictures of the same size');
  const { width, height } = a;
  const out = new Uint8ClampedArray(a.data.length);
  let counted = 0;
  let ink = 0;
  let pixels = 0;
  let maxDelta = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const grey = 255 - (255 - (b.data[i] * 0.3 + b.data[i + 1] * 0.59 + b.data[i + 2] * 0.11)) * 0.25;
      out[i + 3] = 255;
      if ((inside && !within(inside, x, y)) || within(mask, x, y)) {
        out[i] = grey * 0.8;
        out[i + 1] = grey * 0.85;
        out[i + 2] = 255;
        continue;
      }
      counted++;
      if (Math.min(a.data[i], a.data[i + 1], a.data[i + 2], b.data[i], b.data[i + 1], b.data[i + 2]) < 250) ink++;
      const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
      if (d > maxDelta) maxDelta = d;
      if (d > tolerance) {
        pixels++;
        out[i] = 255;
        out[i + 1] = 0;
        out[i + 2] = 0;
      } else {
        out[i] = out[i + 1] = out[i + 2] = grey;
      }
    }
  }
  return { counted, ink, pixels, maxDelta, picture: { width, height, data: out } };
}

/** A PNG file of a picture (for the failure artifact). */
export function png(p: Picture): Buffer {
  const c = canvas.createCanvas(p.width, p.height);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(p.width, p.height);
  img.data.set(p.data);
  ctx.putImageData(img, 0, 0);
  return c.toBuffer('image/png');
}
