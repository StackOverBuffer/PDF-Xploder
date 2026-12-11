/**
 * Form scripts in the built app: a form's totals, formatting and checks run as it is filled in,
 * in the sandbox (pdf.js's QuickJS in a worker), without any request leaving the app; and a
 * script that never ends is stopped without freezing the page.
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest';
import type { Browser, Page } from 'playwright';
import { PDFDocument, PDFHexString, PDFName, StandardFonts, type PDFTextField } from '@cantoo/pdf-lib';
import { launch, openApp, openFile, save, type App } from './app';

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await app?.close().catch(() => undefined);
  await browser?.close();
});

/** Two amounts, their total (calculated, formatted as euros) and a field whose check never ends. */
async function scriptedForm(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const js = (code: string) => doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(code) });
  const field = (name: string, y: number, aa: Record<string, string>): PDFTextField => {
    const f = form.createTextField(name);
    f.addToPage(page, { x: 20, y, width: 150, height: 20, font });
    f.acroField.dict.set(PDFName.of('AA'), doc.context.obj(Object.fromEntries(Object.entries(aa).map(([k, code]) => [k, js(code)]))));
    return f;
  };
  field('a', 350, { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);', F: 'AFNumber_Format(2, 0, 0, 0, "", true);' });
  field('b', 320, { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' });
  const total = field('total', 290, { C: 'AFSimple_Calculate("SUM", new Array("a", "b"));', F: 'AFNumber_Format(2, 2, 0, 0, " €", false);' });
  total.enableReadOnly();
  field('forever', 260, { V: 'while (true) {}' });
  form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj([total.ref]));
  return Buffer.from(await doc.save());
}

// The title is the field name, or for a read-only field "name: cannot be filled in because…".
const input = (page: Page, name: string) => page.locator(`.widget-layer input.widget:is([title="${name}"], [title^="${name}:"])`);

describe('a form with scripts', () => {
  it('calculates and formats as it is filled in, with no request leaving the app', async () => {
    app = await openApp(browser, inject('url'));
    const { page } = app;
    const origin = new URL(inject('url')).origin;
    const elsewhere: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(origin) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) elsewhere.push(r.url());
    });
    const wasm = page.waitForRequest((r) => r.url().endsWith('/pdfjs/wasm/quickjs-eval.wasm'), { timeout: 60_000 });
    await openFile(page, { name: 'scripted.pdf', buffer: await scriptedForm() });
    await wasm;

    await input(page, 'a').click();
    await page.keyboard.type('1234.5');
    await page.keyboard.press('Tab');
    await expect.poll(() => input(page, 'a').inputValue()).toBe('1,234.50');
    await input(page, 'b').click();
    // The letter is refused by the field's keystroke script.
    await page.keyboard.type('3x');
    await expect.poll(() => input(page, 'b').inputValue()).toBe('3');
    await page.keyboard.press('Tab');
    await expect.poll(() => input(page, 'total').inputValue()).toBe('1.237,50 €');

    const saved = await PDFDocument.load(await save(page));
    expect(saved.getForm().getTextField('total').getText()).toBe('1237.5');
    expect(saved.getForm().getTextField('a').getText()).toBe('1234.5');
    expect(elsewhere).toEqual([]);
  });

  it('stops a script that never ends, and the page keeps working', async () => {
    const { page } = app!;
    await input(page, 'forever').click();
    await page.keyboard.type('1');
    await page.keyboard.press('Tab');
    await expect.poll(() => page.locator('.toasts').innerText(), { timeout: 15_000 }).toMatch(/did not finish and was stopped/);
    // Still responsive: typing into a field works, without calculations now.
    await input(page, 'b').click();
    await page.keyboard.press('End');
    await page.keyboard.type('9');
    await expect.poll(() => input(page, 'b').inputValue()).toBe('39');
  });
});
