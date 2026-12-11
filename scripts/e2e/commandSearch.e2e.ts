/**
 * Command search (Ctrl+K) lists the commands of every ribbon tab, including the tabs whose
 * code loads when they are first opened (Organize, Bookmarks), before they have been opened.
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest';
import type { Browser } from 'playwright';
import { PDFDocument } from '@cantoo/pdf-lib';
import { launch, openApp, openFile, type App } from './app';

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await app?.close().catch(() => undefined);
  await browser?.close();
});

describe('command search', () => {
  it('finds Organize and Bookmarks commands before those tabs were opened', async () => {
    app = await openApp(browser, inject('url'));
    const { page } = app;
    const doc = await PDFDocument.create();
    doc.addPage();
    await openFile(page, { name: 'one.pdf', buffer: Buffer.from(await doc.save()) });
    const list = page.locator('#cmdsearch-list');
    for (const [query, label] of [['Merge files', 'Merge files'], ['Next bookmark', 'Next bookmark']]) {
      await page.keyboard.press('Control+k');
      await page.keyboard.type(query);
      await expect.poll(() => list.innerText().catch(() => ''), { timeout: 15_000 }).toContain(label);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
    }
  });
});
