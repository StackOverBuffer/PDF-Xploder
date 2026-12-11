/**
 * Moving an object of the page (Edit Objects) or a form field (Edit form) and letting go: it
 * must stay where it was dropped until the page shows it there, never jump back to where it
 * came from in between. The saved file must hold it at its new place.
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest';
import type { Browser } from 'playwright';
import { PDFDocument, rgb } from '@cantoo/pdf-lib';
import { FIELD_NAME, formPdf } from './fixtures';
import { launch, openApp, openFile, ribbonTab, save, waitIdle, type App } from './app';
import { objectsOnPage as readObjects } from '../../src/lib/content/ops';

/** A black square on a white page, 100 pt wide, its top left corner 100 pt from the page's. */
async function squarePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawRectangle({ x: 100, y: 642, width: 100, height: 100, color: rgb(0, 0, 0) });
  return doc.save({ useObjectStreams: false });
}

/** What one frame showed: the dragged picture's box (if any) and which page canvas. */
type Frame = { t: number; ghost: { x: number; y: number } | null; canvas: number };

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await app?.close().catch(() => undefined);
  await browser?.close();
});

describe('moving a page object', () => {
  it('stays where it is dropped until the page shows it there', async () => {
    app = await openApp(browser, inject('url'));
    const { page } = app;
    await openFile(page, { name: 'square.pdf', buffer: Buffer.from(await squarePdf()) });
    await ribbonTab(page, 'Home');
    await page.locator('button.rbtn[title^="Edit objects"]').click();
    await page.locator('.content-layer').waitFor();
    await page.locator('.content-loading').waitFor({ state: 'detached' });

    const box = (await page.locator('.page[data-index="0"]').boundingBox())!;
    const k = box.width / 595;
    const from = { x: box.x + 150 * k, y: box.y + 150 * k };
    const dx = 200 * k;

    // Every frame from here on: the ghost's position and the canvas shown (numbered as they come).
    await page.evaluate(() => {
      const w = window as unknown as { __frames: Frame[]; __up: number };
      w.__frames = [];
      w.__up = 0;
      const ids = new WeakMap<Element, number>();
      let n = 0;
      window.addEventListener('pointerup', () => (w.__up = performance.now()), true);
      const tick = () => {
        const c = document.querySelector('.page[data-index="0"] canvas.page-canvas');
        if (c && !ids.has(c)) ids.set(c, n++);
        const g = document.querySelector('.content-ghost')?.getBoundingClientRect();
        w.__frames.push({ t: performance.now(), ghost: g ? { x: g.x, y: g.y } : null, canvas: c ? ids.get(c)! : -1 });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    // Ctrl held once dragging (not on the click, which would add to the selection): placed
    // exactly, without snapping to the middle of the page on the way (View › Snap).
    await page.keyboard.down('Control');
    for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + (dx * i) / 10, from.y);
    await page.waitForFunction(() => !!document.querySelector('.content-ghost'));
    const ghostAtDrop = (await page.locator('.content-ghost').boundingBox())!;
    await page.mouse.up();
    await page.keyboard.up('Control');
    // The page drawn again with the moved square, and the ghost gone.
    await page.waitForFunction(() => {
      const f = (window as unknown as { __frames: Frame[] }).__frames;
      return f.length > 0 && f[f.length - 1].canvas > 0 && !f[f.length - 1].ghost;
    }, null, { timeout: 30_000 });
    await waitIdle(page);

    const { frames, up } = await page.evaluate(() => {
      const w = window as unknown as { __frames: Frame[]; __up: number };
      return { frames: w.__frames, up: w.__up };
    });
    const after = frames.filter((f) => f.t > up);
    const redrawn = after.findIndex((f) => f.canvas > 0);
    expect(redrawn).toBeGreaterThan(-1);
    console.log(`page drawn again ${Math.round(after[redrawn].t - up)} ms after letting go`);
    // Until the new canvas is shown, the ghost stays at the spot it was dropped on.
    for (const f of after.slice(0, redrawn)) {
      expect(f.ghost, `frame ${Math.round(f.t - up)} ms after letting go`).not.toBeNull();
      expect(Math.abs(f.ghost!.x - ghostAtDrop.x)).toBeLessThan(1);
      expect(Math.abs(f.ghost!.y - ghostAtDrop.y)).toBeLessThan(1);
    }

    // The new canvas shows the square at its new place, and not at the old one.
    const dark = await page.evaluate(({ fx, fy }) => {
      const c = document.querySelector<HTMLCanvasElement>('.page[data-index="0"] canvas.page-canvas')!;
      const px = (x: number, y: number) => c.getContext('2d')!.getImageData(Math.round(x * c.width), Math.round(y * c.height), 1, 1).data[0] < 128;
      return { old: px(fx, fy), moved: px(fx + 200 / 595, fy) };
    }, { fx: 150 / 595, fy: 150 / 842 });
    expect(dark).toEqual({ old: false, moved: true });

    // Saved: the square is 200 pt further right.
    const saved = await save(page);
    const objs = await readObjects(new Uint8Array(saved), 0);
    const square = objs.find((o) => o.kind === 'path');
    expect(square?.bbox.x).toBeCloseTo(300, 0);
    expect(square?.bbox.y).toBeCloseTo(642, 0);
    await app.close();
    app = undefined;
  });

  it('keeps a form field where it is dropped', async () => {
    app = await openApp(browser, inject('url'));
    const { page } = app;
    await openFile(page, { name: 'form.pdf', buffer: Buffer.from(await formPdf()) });
    await ribbonTab(page, 'Form');
    await page.locator('button.rbtn[title^="Select, move and change form fields"]').click();
    const field = page.locator(`.field-box[title^="${FIELD_NAME} "]`);
    const start = (await field.boundingBox())!;

    // Every frame from here on: where the field's box is.
    await page.evaluate((name) => {
      const w = window as unknown as { __boxes: { t: number; x: number }[]; __up: number };
      w.__boxes = [];
      w.__up = 0;
      window.addEventListener('pointerup', () => (w.__up = performance.now()), true);
      const tick = () => {
        const b = [...document.querySelectorAll<HTMLElement>('.field-box')].find((e) => e.title.startsWith(`${name} `));
        if (b) w.__boxes.push({ t: performance.now(), x: b.getBoundingClientRect().x });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, FIELD_NAME);

    const dx = 80;
    await page.mouse.move(start.x + 20, start.y + 10);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(start.x + 20 + (dx * i) / 8, start.y + 10);
    await page.mouse.up();
    await waitIdle(page);
    // The fields are read again from the changed file a moment after it is committed.
    await page.waitForTimeout(500);

    const { boxes, up } = await page.evaluate(() => {
      const w = window as unknown as { __boxes: { t: number; x: number }[]; __up: number };
      return { boxes: w.__boxes, up: w.__up };
    });
    const after = boxes.filter((b) => b.t > up);
    expect(after.length).toBeGreaterThan(5);
    for (const b of after) expect(Math.abs(b.x - (start.x + dx)), `frame ${Math.round(b.t - up)} ms after letting go`).toBeLessThan(1.5);

    // Saved: the field is further right by the same distance in points.
    const k = (await page.locator('.page[data-index="0"]').boundingBox())!.width / 595;
    const saved = await PDFDocument.load(await save(page));
    const r = saved.getForm().getTextField(FIELD_NAME).acroField.getWidgets()[0].getRectangle();
    expect(Math.abs(r.x - (120 + dx / k))).toBeLessThan(1);
    await app.close();
    app = undefined;
  });
});
