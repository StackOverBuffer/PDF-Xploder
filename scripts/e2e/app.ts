/**
 * Helpers for driving the built app in Chromium: a fresh browser context per test (no saved
 * session, no service worker), opening a file through Ctrl+O and saving through Ctrl+S.
 */
import { chromium, type Browser, type BrowserContext, type Download, type Page } from 'playwright';
import { readFile } from 'node:fs/promises';

type Store = {
  getState(): {
    busy: string | null;
    pageIds: string[];
    annotations: Record<string, { id: string; type: string; text?: string }[]>;
    fieldValues?: Record<string, unknown>;
  };
};
export type AppWindow = Window & { __store: Store };

export async function launch(): Promise<Browser> {
  // A preinstalled browser (cloud sandboxes) or Playwright's own (npx playwright install chromium).
  return chromium.launch(process.env.E2E_CHROMIUM ? { executablePath: process.env.E2E_CHROMIUM } : {});
}

export interface App {
  context: BrowserContext;
  page: Page;
  /** Errors the page threw; a test fails on any (checked in close()). */
  errors: string[];
  close(): Promise<void>;
}

export async function openApp(browser: Browser, url: string): Promise<App> {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1400, height: 900 }, acceptDownloads: true, locale: 'en-US' });
  // The file input and downloads instead of the File System Access API's dialogs, which a test cannot answer.
  await context.addInitScript(() => {
    (window as unknown as { showOpenFilePicker?: unknown }).showOpenFilePicker = undefined;
    (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined;
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('.welcome-actions button').first().waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForFunction(() => !!(window as unknown as { __store?: unknown }).__store, null, { timeout: 60_000 });
  await waitIdle(page);
  return {
    context,
    page,
    errors,
    async close() {
      await context.close();
      if (errors.length) throw new Error(`The page reported errors:\n${errors.join('\n')}`);
    },
  };
}

/** Until the app has no long action running (opening, saving, signing…). */
export async function waitIdle(page: Page, timeout = 60_000) {
  await page.waitForFunction(() => !(window as unknown as AppWindow).__store.getState().busy, null, { timeout });
}

/** Opens a file with Ctrl+O and waits for its first page to be drawn. */
export async function openFile(page: Page, file: string | { name: string; buffer: Buffer }) {
  let chooser = null;
  // The first press can come before the shortcuts are listening.
  for (let i = 0; i < 3 && !chooser; i++) {
    const next = page.waitForEvent('filechooser', { timeout: 10_000 }).catch(() => null);
    await page.keyboard.press('Control+o');
    chooser = await next;
  }
  if (!chooser) throw new Error('Ctrl+O did not show the open dialog');
  await chooser.setFiles(typeof file === 'string' ? file : { ...file, mimeType: 'application/pdf' });
  await page.locator('.page[data-index="0"] canvas.page-canvas').waitFor({ state: 'attached', timeout: 60_000 });
  await waitIdle(page);
}

/** Saves with Ctrl+S and returns the downloaded file's bytes. */
export async function save(page: Page): Promise<Buffer> {
  await waitIdle(page);
  const download = page.waitForEvent('download', { timeout: 60_000 });
  await page.keyboard.press('Control+s');
  return downloaded(await download);
}

export async function downloaded(d: Download): Promise<Buffer> {
  return readFile(await d.path());
}

export const ribbonTab = (page: Page, name: string) => page.locator(`[data-tab="${name}"]`).click();
