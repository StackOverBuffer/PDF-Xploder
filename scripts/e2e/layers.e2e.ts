/**
 * The Layers pane: hiding a layer takes its content off the page at once, and the saved
 * file opens with the layer hidden (its /OCProperties default configuration).
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest';
import type { Browser, Page } from 'playwright';
import { PDFDocument, PDFHexString, PDFName, PDFOperator, PDFOperatorNames, rgb } from '@cantoo/pdf-lib';
import { launch, openApp, openFile, save, waitIdle, type App } from './app';
import { layerVisibility, readLayers } from '../../src/lib/layers';

/** A red square on layer "Red" and a blue one on layer "Blue". */
async function layeredPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const ctx = doc.context;
  const red = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText('Red') }));
  const blue = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText('Blue') }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [red, blue], D: { Order: [red, blue] } }));
  const bdc = (tag: string) => PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('OC'), PDFName.of(tag)]);
  const emc = PDFOperator.of(PDFOperatorNames.EndMarkedContent);
  page.pushOperators(bdc('R'));
  page.drawRectangle({ x: 100, y: 642, width: 100, height: 100, color: rgb(1, 0, 0) });
  page.pushOperators(emc, bdc('B'));
  page.drawRectangle({ x: 300, y: 642, width: 100, height: 100, color: rgb(0, 0, 1) });
  page.pushOperators(emc);
  page.node.Resources()!.set(PDFName.of('Properties'), ctx.obj({ R: red, B: blue }));
  return doc.save({ useObjectStreams: false });
}

/** The colour drawn at a point of the first page, in PDF points from its top left corner. */
async function pixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(
    ([x, y]) => {
      const c = document.querySelector('.page[data-index="0"] canvas.page-canvas') as HTMLCanvasElement;
      const k = c.width / 595;
      const probe = document.createElement('canvas');
      probe.width = probe.height = 1;
      const g = probe.getContext('2d')!;
      g.drawImage(c, x * k, y * k, 1, 1, 0, 0, 1, 1);
      return Array.from(g.getImageData(0, 0, 1, 1).data.slice(0, 3));
    },
    [x, y],
  );
}

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await app?.close().catch(() => undefined);
  await browser?.close();
});

describe('Layers pane', () => {
  it('hides a layer on the page and saves it hidden', async () => {
    app = await openApp(browser, inject('url'));
    const { page } = app;
    await openFile(page, { name: 'layers.pdf', buffer: Buffer.from(await layeredPdf()) });
    await page.locator('.sidebar-rail button[title="Layers"]').click();
    await page.locator('.layers .layer-row').first().waitFor();
    expect(await page.locator('.layers .outline-title').allTextContents()).toEqual(['Red', 'Blue']);
    expect((await pixel(page, 150, 150))[0]).toBeGreaterThan(200);

    await page.locator('.layers .layer-row').first().locator('button.layer-eye').click();
    await waitIdle(page);
    await page.waitForFunction(() => document.querySelector('.layers .layer-row.layer-off'));
    await page.waitForTimeout(500);
    expect(await pixel(page, 150, 150)).toEqual([255, 255, 255]);
    // The blue square stays.
    expect((await pixel(page, 350, 150))[2]).toBeGreaterThan(200);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/layers-pane.png` });

    const saved = await PDFDocument.load(await save(page));
    const [red] = readLayers(saved);
    expect(red.name).toBe('Red');
    expect(layerVisibility(saved).get(red.ref!)).toBe(false);
  });
});
