/**
 * pdf.js on its own, none of the app's code: opens a file and reads its first pages as the
 * viewer does (check.ts, view). run.ts sends the files that timed out in the app here; one
 * that hangs here too hangs in pdf.js itself (for example on an image with an absurd
 * BitsPerComponent), so it is reported as pdf.js's, not counted as the app's failure.
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as pdfjs from 'pdfjs-dist';
import type { Checked } from '../corpus/pool';

const require = createRequire(import.meta.url);
const canvas = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas');
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
const MAX_PIXELS = 1_000_000;

process.on('unhandledRejection', () => {});
console.error = console.warn = console.log = () => {};

async function read(path: string, file: string): Promise<Checked> {
  const t0 = Date.now();
  const task = pdfjs.getDocument({ data: new Uint8Array(await readFile(path)), verbosity: 0 });
  try {
    const pdf = await task.promise;
    for (let n = 1; n <= Math.min(pdf.numPages, 3); n++) {
      try {
        const page = await pdf.getPage(n);
        if (n === 1) {
          const vp1 = page.getViewport({ scale: 1 });
          const vp = page.getViewport({ scale: Math.min(1, Math.sqrt(MAX_PIXELS / Math.max(1, vp1.width * vp1.height))) });
          const c = canvas.createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
          await page.render({ canvas: c as unknown as HTMLCanvasElement, viewport: vp, annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS }).promise;
        }
        await page.getTextContent();
        await page.getAnnotations();
      } catch {
        // pdf.js gave up on the page: that is not a hang.
      }
    }
  } catch {
    // Refused: not a hang either.
  } finally {
    await task.destroy().catch(() => {});
  }
  return { file, fail: [], ms: Date.now() - t0 };
}

if (process.send) {
  process.on('message', async (m: { path: string; file: string }) => process.send!(await read(m.path, m.file)));
  process.send({ ready: true });
  await new Promise((done) => process.on('disconnect', done));
}
