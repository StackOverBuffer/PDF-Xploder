/**
 * The eraser and the callout text box (Comment tab), used as a user would: a pencil stroke
 * rubbed through in the middle falls into two, Ctrl+Z brings it back whole; a callout dragged
 * from where it points is typed into and saved as a FreeText callout other programs read.
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest';
import type { Browser, Page } from 'playwright';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { launch, openApp, openFile, ribbonTab, save, type App, type AppWindow } from './app';

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await app?.close().catch(() => undefined);
  await browser?.close();
});

async function blankPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  return doc.save();
}

/** A point on the first page, as fractions of its width and height (from the top left). */
async function at(page: Page, fx: number, fy: number) {
  const b = (await page.locator('.page[data-index="0"]').boundingBox())!;
  return { x: b.x + b.width * fx, y: b.y + b.height * fy };
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

/** The ink paths of the first page's pencil drawings. */
const inkPaths = (page: Page) => page.evaluate(() => {
  const s = (window as unknown as AppWindow).__store.getState();
  return (s.annotations[s.pageIds[0]] ?? []).filter((a) => a.type === 'ink').map((a) => (a as unknown as { paths: unknown[] }).paths.length);
});

describe('eraser and callout', () => {
  it('rubs out the middle of a stroke, places a callout and saves it', async () => {
    app = await openApp(browser, inject('url'));
    const { page } = app;
    await openFile(page, { name: 'blank.pdf', buffer: Buffer.from(await blankPdf()) });
    await ribbonTab(page, 'Comment');

    await page.getByRole('button', { name: 'Pencil', exact: true }).click();
    await drag(page, await at(page, 0.2, 0.3), await at(page, 0.8, 0.3));
    await expect.poll(() => inkPaths(page)).toEqual([1]);

    await page.getByRole('button', { name: 'Eraser', exact: true }).click();
    await drag(page, await at(page, 0.5, 0.25), await at(page, 0.5, 0.35));
    await expect.poll(() => inkPaths(page)).toEqual([2]);
    // One stroke of the eraser is one undo step.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+z');
    await expect.poll(() => inkPaths(page)).toEqual([1]);

    await page.getByRole('button', { name: 'Callout', exact: true }).click();
    await drag(page, await at(page, 0.3, 0.45), await at(page, 0.55, 0.38));
    await expect.poll(() => page.locator('textarea.textbox.editing').count()).toBe(1);
    await page.keyboard.type('Check this');
    await page.keyboard.press('Escape');

    const doc = await PDFDocument.load(await save(page));
    const dicts = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r) as PDFDict);
    const callout = dicts.find((d) => d.lookup(PDFName.of('Subtype')) === PDFName.of('FreeText'))!;
    expect(callout, 'no FreeText annotation saved').toBeDefined();
    expect(callout.lookup(PDFName.of('IT'))).toBe(PDFName.of('FreeTextCallout'));
    expect((callout.lookup(PDFName.of('Contents')) as PDFHexString).decodeText()).toBe('Check this');
    // The line starts where the drag began: 30 % across, 45 % down the page.
    const cl = (callout.lookup(PDFName.of('CL')) as PDFArray).asArray().map((x) => (x as PDFNumber).asNumber());
    expect(cl).toHaveLength(6);
    expect(cl[0]).toBeCloseTo(595 * 0.3, -1);
    expect(cl[1]).toBeCloseTo(842 * 0.55, -1);
    const ink = dicts.find((d) => d.lookup(PDFName.of('Subtype')) === PDFName.of('Ink'))!;
    expect((ink.lookup(PDFName.of('InkList')) as PDFArray).size()).toBe(1);
  });
});
