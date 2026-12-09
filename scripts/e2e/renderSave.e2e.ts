/**
 * Saving must not change how a document looks. Each document of renderFixtures.ts is opened in
 * the built app, edited (once by changing its properties, once by adding a comment), saved with
 * Ctrl+S, and every page of the original and of the saved file is drawn with pdf.js in Node.js
 * and compared pixel by pixel. Only the area of an added comment may differ.
 *
 * A failing check writes the page before and after saving and a picture of the differences
 * (red: changed, blue: left out) to .e2e/failures/render/ (the "e2e-failures" artifact in CI).
 */
import { describe, it, expect, beforeAll, afterAll, inject, onTestFailed } from 'vitest';
import type { Browser, Page } from 'playwright';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { launch, openApp, openFile, ribbonTab, save, waitIdle, type App } from './app';
import { formPdf } from './fixtures';
import { drawingPdf, foreignCommentsPdf, samplePdf } from './renderFixtures';
import { compare, png, renderPages, type Box, type Difference, type PdfRect, type RenderedPage } from './render';
import { setFontSource } from '../../src/lib/fonts';
import { setSubsetWasmLoader } from '../../src/lib/subset';

const FAILURES = resolve('.e2e/failures/render');
/**
 * How much of a page may change before the check fails: a re-saved page draws the same
 * pixels, so this only absorbs anti-aliasing at the edges of shapes.
 */
const MAX_RATIO = 0.0005;
/** How much of what a comment or field draws may change when the app redraws it. */
const MAX_ANNOT_RATIO = 0.2;
/** Points around an added comment left out of the comparison (its border and shadow). */
const COMMENT_MARGIN = 3;

const require = createRequire(import.meta.url);
const fontFiles: Record<string, string> = {
  sans: 'public/fonts/NotoSans-Regular.ttf',
  sansBold: 'public/fonts/NotoSans-Bold.ttf',
  symbols: 'public/fonts/NotoSansSymbols2-Regular.ttf',
};
setFontSource(async (key) => (fontFiles[key] ? new Uint8Array(await readFile(fontFiles[key])) : null));
setSubsetWasmLoader(() => readFile(require.resolve('harfbuzzjs/dist/harfbuzz-subset.wasm')));

const DOCUMENTS: [string, () => Promise<Uint8Array>][] = [
  ['sample', samplePdf],
  ['drawing', drawingPdf],
  ['foreign-comments', foreignCommentsPdf],
  ['form', formPdf],
];

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await app?.close().catch(() => undefined);
  await browser?.close();
});

async function fresh(): Promise<Page> {
  await app?.close().catch(() => undefined);
  app = await openApp(browser, inject('url'));
  const page = app.page;
  onTestFailed(async ({ task }) => {
    await mkdir(FAILURES, { recursive: true });
    await page.screenshot({ path: resolve(FAILURES, `${`${task.suite?.name ?? ''} ${task.name}`.replace(/[^\w-]+/g, '-')}-app.png`) }).catch(() => undefined);
  });
  return page;
}
async function done() {
  const a = app;
  app = undefined;
  await a?.close();
}

/** Changes the title in Review › Document properties: the whole file is rewritten, nothing drawn changes. */
async function changeTitle(page: Page) {
  await ribbonTab(page, 'Review');
  await page.getByRole('button', { name: 'Document properties', exact: true }).click();
  const dialog = page.locator('.modal').filter({ hasText: 'Document properties' });
  const title = dialog.locator('label.row input').first();
  await expect.poll(() => title.isEditable()).toBe(true);
  await title.fill('Saved by the render check');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await waitIdle(page);
}

/** Drags a rectangle comment near the top right corner of the first page (in view after opening). */
async function addRectangle(page: Page) {
  await ribbonTab(page, 'Comment');
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  const box = (await page.locator('.page[data-index="0"]').boundingBox())!;
  const at = (fx: number, fy: number) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });
  const from = at(0.7, 0.04);
  const to = at(0.92, 0.09);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.press('Escape');
  await page.locator('.annot-layer.drawing').first().waitFor({ state: 'detached' });
  await waitIdle(page);
}

const key = (r: PdfRect) => r.map((n) => n.toFixed(1)).join(',');

interface Annot {
  subtype: string;
  rect: PdfRect;
}

/** The comments and fields of each page, without popups (pdf.js draws none: their parent shows them). */
async function annotsOf(bytes: Uint8Array): Promise<Annot[][]> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  return doc.getPages().map((p) => {
    const annots = p.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    return (annots?.asArray() ?? []).flatMap((ref) => {
      const a = doc.context.lookup(ref);
      if (!(a instanceof PDFDict)) return [];
      const subtype = a.get(PDFName.of('Subtype'))?.toString().slice(1) ?? '';
      const nums = a.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN)) ?? [];
      if (subtype === 'Popup' || nums.length !== 4 || !nums.every(Number.isFinite)) return [];
      const [x0, y0, x1, y1] = nums;
      return [{ subtype, rect: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)] as PdfRect }];
    });
  });
}

interface Problem {
  page: number;
  what: string;
}

/**
 * Draws both files and compares them, page by page, in three ways:
 *
 * 1. the page itself, without comments and fields: must be the same (MAX_RATIO);
 * 2. with comments and fields, everywhere outside them: must be the same too;
 * 3. each comment and field of the original, inside its rectangle: the app redraws the
 *    comments it can edit, so their outline may move by a pixel, but no more than
 *    MAX_ANNOT_RATIO of what it draws may change (a comment that disappears changes all of it).
 *
 * Comments the test added are left out of 2 and 3. Pictures of each failing page are written
 * to FAILURES.
 */
async function comparePdfs(name: string, before: Uint8Array, after: Uint8Array): Promise<Problem[]> {
  const [pageA, pageB, fullA, fullB, annotsA, annotsB] = await Promise.all([
    renderPages(before, false),
    renderPages(after, false),
    renderPages(before, true),
    renderPages(after, true),
    annotsOf(before),
    annotsOf(after),
  ]);
  expect(pageB.length, 'page count after saving').toBe(pageA.length);
  const problems: Problem[] = [];
  const pct = (n: number) => `${(n * 100).toFixed(2)} %`;
  for (let i = 0; i < pageA.length; i++) {
    const page = i + 1;
    const old = new Set(annotsA[i].map((a) => key(a.rect)));
    const added = annotsB[i].filter((a) => !old.has(key(a.rect))).map((a) => box(fullB[i], a.rect, COMMENT_MARGIN));
    const failing: Difference[] = [];
    if (pageA[i].width !== pageB[i].width || pageA[i].height !== pageB[i].height) {
      problems.push({ page, what: `its size changed from ${pageA[i].width}×${pageA[i].height} px to ${pageB[i].width}×${pageB[i].height} px` });
      await mkdir(FAILURES, { recursive: true });
      await writeFile(resolve(FAILURES, `${name}-page${page}-before.png`), png(fullA[i]));
      await writeFile(resolve(FAILURES, `${name}-page${page}-after.png`), png(fullB[i]));
      continue;
    }

    const content = compare(pageA[i], pageB[i]);
    if (content.pixels / content.counted > MAX_RATIO) {
      problems.push({ page, what: `the page itself: ${content.pixels} px changed (${pct(content.pixels / content.counted)})` });
      failing.push(content);
    }

    const all = [...annotsA[i], ...annotsB[i]].map((a) => box(fullA[i], a.rect, COMMENT_MARGIN));
    const around = compare(fullA[i], fullB[i], { mask: all });
    if (around.pixels / around.counted > MAX_RATIO) {
      problems.push({ page, what: `outside the comments and fields: ${around.pixels} px changed (${pct(around.pixels / around.counted)})` });
      failing.push(around);
    }

    for (const a of annotsA[i]) {
      const d = compare(fullA[i], fullB[i], { inside: [box(fullA[i], a.rect, 0)], mask: added });
      if (d.ink && d.pixels / d.ink > MAX_ANNOT_RATIO) {
        problems.push({ page, what: `${a.subtype} at [${a.rect.map(Math.round).join(' ')}]: ${pct(d.pixels / d.ink)} of it changed` });
        failing.push(d);
      }
    }

    if (failing.length) {
      await mkdir(FAILURES, { recursive: true });
      const base = resolve(FAILURES, `${name}-page${page}`);
      await writeFile(`${base}-before.png`, png(fullA[i]));
      await writeFile(`${base}-after.png`, png(fullB[i]));
      for (const [n, d] of failing.entries()) await writeFile(`${base}-diff${n + 1}.png`, png(d.picture));
    }
  }
  console.log(`${name}: ${pageA.length} page(s), ${annotsA.flat().length} comment(s) and field(s) compared, ${problems.length ? `${problems.length} problem(s)` : 'no change'}`);
  return problems;
}

/** A rectangle in PDF points as canvas pixels, `margin` points larger on each side. */
function box(page: RenderedPage, [x0, y0, x1, y1]: PdfRect, margin: number): Box {
  const [px0, py0, px1, py1] = page.toPixels([x0 - margin, y0 - margin, x1 + margin, y1 + margin]);
  return [Math.floor(px0), Math.floor(py0), Math.ceil(px1), Math.ceil(py1)];
}

function expectSame(problems: Problem[]) {
  expect(problems.map((p) => `page ${p.page}, ${p.what}`), `the saved file looks different (pictures in ${FAILURES})`).toEqual([]);
}

describe.each(DOCUMENTS)('saving %s keeps every page looking the same', (name, make) => {
  let original: Uint8Array;
  beforeAll(async () => {
    original = await make();
  });

  it('after changing the document properties', async () => {
    const page = await fresh();
    await openFile(page, { name: `${name}.pdf`, buffer: Buffer.from(original) });
    await changeTitle(page);
    await expect.poll(() => page.locator('.doctab-dirty').count()).toBe(1);
    const saved = await save(page);
    expect((await PDFDocument.load(saved)).getTitle()).toBe('Saved by the render check');
    const [before, after] = await Promise.all([annotsOf(original), annotsOf(saved)]);
    expect(after.map((a) => a.length), 'comments and fields per page').toEqual(before.map((a) => a.length));
    expectSame(await comparePdfs(`${name}-properties`, original, saved));
    await done();
  });

  it('after adding a comment', async () => {
    const page = await fresh();
    await openFile(page, { name: `${name}.pdf`, buffer: Buffer.from(original) });
    await addRectangle(page);
    await expect.poll(() => page.locator('.doctab-dirty').count()).toBe(1);
    const saved = await save(page);
    const [before, after] = await Promise.all([annotsOf(original), annotsOf(saved)]);
    expect(after.map((a) => a.length), 'comments and fields per page, one added on the first').toEqual(before.map((a, i) => a.length + (i === 0 ? 1 : 0)));
    expectSame(await comparePdfs(`${name}-comment`, original, saved));
    await done();
  });
});
