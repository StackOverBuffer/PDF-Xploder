/**
 * The everyday path through the app, as a user clicks it: open a form, comment on it, fill it
 * in, save, reopen the saved file, then sign it with a certificate. Each saved file is also
 * read back in Node.js (pdf-lib, the app's own signature check), so a save that only looks
 * right in the app still fails.
 */
import { describe, it, expect, beforeAll, afterAll, inject, onTestFailed } from 'vitest';
import type { Browser, Page } from 'playwright';
import { PDFCheckBox, PDFDocument, PDFName, PDFString, PDFTextField, PDFHexString, PDFArray, PDFDict } from '@cantoo/pdf-lib';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { downloaded, launch, openApp, openFile, ribbonTab, save, waitIdle, type App } from './app';
import { FIELD_AGREE, FIELD_NAME, formPdf } from './fixtures';
import { verifySignatures } from '../../src/lib/signature';

const NOTE = 'Please check the address';
const NAME = 'Jo Example';
/** The stored test identity of the fuzz tests (scripts/fuzz/README.md). */
const SIGNER_P12 = resolve('scripts/fuzz/signer.p12');
const SIGNER_PASSWORD = 'pw';
const FAILURES = resolve('.e2e/failures');

let browser: Browser;
let app: App | undefined;
beforeAll(async () => {
  browser = await launch();
});
afterAll(async () => {
  await browser?.close();
});

/** A fresh app (no saved session) for each test, closed afterwards even when the test fails. */
async function fresh(): Promise<Page> {
  await app?.close().catch(() => undefined);
  app = await openApp(browser, inject('url'));
  const page = app.page;
  // What the page showed when the test failed, for the CI job's "e2e-failures" artifact.
  onTestFailed(async ({ task }) => {
    await mkdir(FAILURES, { recursive: true });
    await page.screenshot({ path: resolve(FAILURES, `${task.name.replace(/[^\w-]+/g, '-')}.png`) }).catch(() => undefined);
  });
  return page;
}
async function done() {
  const a = app;
  app = undefined;
  await a?.close();
}

/** The comments of the first page of a saved file: [subtype, contents]. */
async function savedComments(bytes: Uint8Array): Promise<[string, string][]> {
  const doc = await PDFDocument.load(bytes);
  const annots = doc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  const out: [string, string][] = [];
  for (const ref of annots?.asArray() ?? []) {
    const a = doc.context.lookup(ref, PDFDict);
    const subtype = a.get(PDFName.of('Subtype'))?.toString().slice(1) ?? '';
    if (subtype === 'Widget' || subtype === 'Popup') continue;
    const c = a.lookup(PDFName.of('Contents'));
    out.push([subtype, c instanceof PDFString || c instanceof PDFHexString ? c.decodeText() : '']);
  }
  return out;
}

async function fieldValues(bytes: Uint8Array) {
  const form = (await PDFDocument.load(bytes)).getForm();
  return {
    name: form.getField(FIELD_NAME) instanceof PDFTextField ? form.getTextField(FIELD_NAME).getText() : undefined,
    agree: form.getField(FIELD_AGREE) instanceof PDFCheckBox ? form.getCheckBox(FIELD_AGREE).isChecked() : undefined,
  };
}

/** A point on page `index`, in CSS pixels from its top left corner, as a fraction of its size. */
async function onPage(page: Page, index: number, fx: number, fy: number) {
  const box = (await page.locator(`.page[data-index="${index}"]`).boundingBox())!;
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

describe('open, comment, fill, save, reopen, sign', () => {
  let filled: Buffer;

  it('opens a form, adds comments, fills it in and saves it', async () => {
    const page = await fresh();
    await openFile(page, { name: 'form.pdf', buffer: Buffer.from(await formPdf()) });
    await expect.poll(() => page.locator('.page').count()).toBe(2);

    // A note, typed into its popup.
    await ribbonTab(page, 'Comment');
    await page.getByRole('button', { name: 'Note', exact: true }).click();
    const at = await onPage(page, 0, 0.75, 0.2);
    await page.mouse.click(at.x, at.y);
    const popup = page.locator('textarea.popup-text');
    await expect.poll(() => popup.evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.type(NOTE);
    await page.locator('.annot-popup .popup-close').click();
    await expect.poll(() => popup.count()).toBe(0);

    // A rectangle, dragged on the page.
    await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
    const from = await onPage(page, 0, 0.55, 0.45);
    const to = await onPage(page, 0, 0.85, 0.6);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.mouse.up();
    // The drawing tool stays on for the next shape; Esc goes back to selecting.
    await page.keyboard.press('Escape');
    await page.locator('.annot-layer.drawing').first().waitFor({ state: 'detached' });

    // Both are listed in the comments panel.
    await page.getByRole('button', { name: 'Comments', exact: true }).first().click();
    const list = page.locator('.comment-list .comment');
    await expect.poll(() => list.count()).toBe(2);
    await expect.poll(() => list.allInnerTexts().then((t) => t.join('\n'))).toContain(NOTE);

    // The form: type the name, tick the box.
    await page.locator(`input.widget[title="${FIELD_NAME}"]`).click();
    await page.keyboard.type(NAME);
    await page.locator(`label.widget-check[title="${FIELD_AGREE}"] input`).check();

    await expect.poll(() => page.locator('.doctab-dirty').count()).toBe(1);
    filled = await save(page);
    await expect.poll(() => page.locator('.doctab-dirty').count()).toBe(0);
    expect(await fieldValues(filled)).toEqual({ name: NAME, agree: true });
    const comments = await savedComments(filled);
    expect(comments.map(([s]) => s).sort()).toEqual(['Square', 'Text']);
    expect(comments).toContainEqual(['Text', NOTE]);
    await done();
  });

  it('reopens the saved file with its comments and form data', async () => {
    expect(filled, 'the save test failed').toBeDefined();
    const page = await fresh();
    await openFile(page, { name: 'form-filled.pdf', buffer: filled });
    await expect.poll(() => page.locator(`input.widget[title="${FIELD_NAME}"]`).inputValue()).toBe(NAME);
    await expect.poll(() => page.locator(`label.widget-check[title="${FIELD_AGREE}"] input`).isChecked()).toBe(true);
    await ribbonTab(page, 'Comment');
    await page.getByRole('button', { name: 'Comments', exact: true }).first().click();
    const list = page.locator('.comment-list .comment');
    await expect.poll(() => list.count()).toBe(2);
    await expect.poll(() => list.allInnerTexts().then((t) => t.join('\n'))).toContain(NOTE);
    // Opening changed nothing: the tab has no unsaved changes.
    expect(await page.locator('.doctab-dirty').count()).toBe(0);
    await done();
  });

  it('signs the saved file with a certificate, and the signature checks out', async () => {
    expect(filled, 'the save test failed').toBeDefined();
    const page = await fresh();
    await openFile(page, { name: 'form-filled.pdf', buffer: filled });

    await ribbonTab(page, 'Protect');
    await page.getByRole('button', { name: 'Sign invisibly', exact: true }).click();
    const dialog = page.locator('.modal').filter({ hasText: 'Sign with a certificate' });
    const chooser = page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: 'Choose file…', exact: true }).click();
    await (await chooser).setFiles(SIGNER_P12);
    await dialog.getByText('signer.p12').waitFor();
    await dialog.locator('input[type="password"]').fill(SIGNER_PASSWORD);
    await dialog.getByRole('button', { name: 'Open', exact: true }).click();
    await dialog.locator('.identity').waitFor();

    const download = page.waitForEvent('download', { timeout: 60_000 });
    await dialog.getByRole('button', { name: 'Sign and save' }).click();
    const signed = await downloaded(await download);

    // Checked in Node.js with the app's own validator, independent of the browser.
    const sigs = await verifySignatures(new Uint8Array(signed));
    expect(sigs.map((s) => s.status)).toEqual(['valid']);
    // Signing keeps the form data and the comments.
    expect(await fieldValues(signed)).toEqual({ name: NAME, agree: true });
    expect((await savedComments(signed)).map(([s]) => s).sort()).toEqual(['Square', 'Text']);

    // The app reopens the signed file and says the signature is intact.
    await waitIdle(page);
    await page.locator('.doc-banner').filter({ hasText: 'signatures are intact' }).waitFor({ timeout: 30_000 });
    await done();
  });
});
