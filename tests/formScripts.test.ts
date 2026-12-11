/**
 * Form scripts: pdf.js's sandbox (QuickJS in WebAssembly) runs a form's calculations, formatting,
 * keystroke checks and validation, and the store applies what they change.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFStream, PDFTextField, StandardFonts, decodePDFRawStream, type PDFRawStream } from '@cantoo/pdf-lib';
import { nodePdfjs, openFresh, S } from './storeHarness';
import { useStore } from '../src/store/store';
import { setPrefs } from '../src/lib/prefs';
import { getFormFields } from '../src/lib/forms';
import { currentBytes } from '../src/store/commands';
import { commitText, fromSandbox, indexScripts, keystrokeOf, textKeystroke, toggled } from '../src/store/formScripts';
import { useFormScripts, watchFormScripts } from '../src/store/formScriptState';
import { startScriptEngine } from '../src/lib/formScripts/engine';
import type { FromWorker, ToWorker } from '../src/lib/formScripts/protocol';

// ---------------------------------------------------------------- the worker, in this thread

const WASM = pathToFileURL('node_modules/pdfjs-dist/wasm/').href;

/**
 * The form script worker run in this thread (Node has no web workers): messages go to its
 * onmessage and its replies come back to the engine. A script that never ends would hang the
 * test, so the time limit is tested with a worker that does not answer (below).
 */
let live: InProcessWorker | null = null;
class InProcessWorker {
  onmessage: ((e: { data: FromWorker }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  dead = false;
  constructor() {
    live = this;
  }
  postMessage(m: ToWorker) {
    const msg = m.type === 'init' ? { ...m, wasmUrl: WASM } : m;
    setTimeout(() => !this.dead && workerScope.onmessage?.({ data: msg }));
  }
  terminate() {
    this.dead = true;
  }
}
const workerScope: { onmessage: ((e: { data: ToWorker }) => void) | null; postMessage: (m: FromWorker) => void } = {
  onmessage: null,
  postMessage: (m) => !live?.dead && live?.onmessage?.({ data: m }),
};

const realFetch = globalThis.fetch;
beforeAll(async () => {
  await nodePdfjs();
  // The interpreter's WebAssembly, read from disk.
  globalThis.fetch = (async (u: RequestInfo | URL, o?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u);
    if (url.startsWith('file:')) return new Response(readFileSync(new URL(url)), { headers: { 'content-type': 'application/wasm' } });
    return realFetch(u, o);
  }) as typeof fetch;
  Object.assign(globalThis, { self: workerScope, Worker: InProcessWorker, location: { href: 'http://localhost/' } });
  await import('../src/lib/formScripts/worker');
  // Only the worker module may see it: pdf.js would take a global `self` for its own worker's port.
  delete (globalThis as { self?: unknown }).self;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- a form with scripts

const js = (doc: PDFDocument, code: string) => doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(code) });

/**
 * Two amounts and their total (calculated, read-only, formatted as euros), a quantity that
 * must be 0 to 10, and a check box that shows a hidden note field.
 */
async function scriptedForm(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const field = (name: string, y: number) => {
    const f = form.createTextField(name);
    f.addToPage(page, { x: 20, y, width: 150, height: 20, font });
    return f;
  };
  const aa = (f: { acroField: { dict: PDFDict } }, entries: Record<string, string>) =>
    f.acroField.dict.set(PDFName.of('AA'), doc.context.obj(Object.fromEntries(Object.entries(entries).map(([k, code]) => [k, js(doc, code)]))));
  const a = field('a', 350);
  aa(a, { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);', F: 'AFNumber_Format(2, 0, 0, 0, "", true);' });
  const b = field('b', 320);
  aa(b, { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' });
  const total = field('total', 290);
  total.enableReadOnly();
  aa(total, { C: 'AFSimple_Calculate("SUM", new Array("a", "b"));', F: 'AFNumber_Format(2, 2, 0, 0, " €", false);' });
  const qty = field('qty', 260);
  aa(qty, { V: 'AFRange_Validate(true, 0, true, 10);' });
  const note = field('note', 230);
  // Hidden until the box is ticked (annotation flag Hidden).
  note.acroField.getWidgets()[0].setFlags(1 << 1);
  const box = form.createCheckBox('extra');
  box.addToPage(page, { x: 200, y: 230, width: 15, height: 15 });
  box.acroField.getWidgets()[0].dict.set(PDFName.of('AA'), doc.context.obj({ U: js(doc, 'this.getField("note").display = event.target.value == "Off" ? display.hidden : display.visible;') }));
  form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj([total.ref]));
  return doc.save();
}

const widgetId = (name: string) => S().fields.find((f) => f.name === name)!.widgets[0].id;
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!ok()) throw new Error(`timed out waiting for ${what}`);
};

/** Type `value` into a text field and leave it, as the widget does. */
async function fill(name: string, value: string) {
  const before = String(S().formValues[name] ?? '');
  S().armCheckpoint();
  S().setFormValue(name, value, { history: false });
  await textKeystroke(name, widgetId(name), before, value);
  await commitText(name, widgetId(name), String(S().formValues[name]), before);
}

// ---------------------------------------------------------------- tests

describe('helpers', () => {
  it('describes a text change as a keystroke: the inserted text and the replaced range', () => {
    expect(keystrokeOf('12', '123')).toEqual({ change: '3', selStart: 2, selEnd: 2 });
    expect(keystrokeOf('1234', '14')).toEqual({ change: '', selStart: 1, selEnd: 3 });
    expect(keystrokeOf('abc', 'aXc')).toEqual({ change: 'X', selStart: 1, selEnd: 2 });
    expect(keystrokeOf('', 'hello')).toEqual({ change: 'hello', selStart: 0, selEnd: 0 });
  });

  it('turns sandbox values into the app’s values for each kind of field', () => {
    expect(fromSandbox('text', 1237.5)).toBe('1237.5');
    expect(fromSandbox('checkbox', 'Off')).toBe(false);
    expect(fromSandbox('checkbox', 'Yes')).toBe(true);
    expect(fromSandbox('radiobutton', 'Off')).toBe('');
    expect(fromSandbox('listbox', 'x')).toEqual(['x']);
    expect(fromSandbox('button', 'x')).toBeUndefined();
  });

  it('finds whether a form has anything to run', () => {
    const plain = indexScripts({ a: [{ id: '1R', type: 'text', actions: null }] }, null, null);
    expect(plain.hasScripts).toBe(false);
    const calc = indexScripts({ t: [{ id: '2R', type: 'text', actions: { Calculate: ['x'], Format: ['y'] } }] }, ['2R'], null);
    expect(calc.hasScripts).toBe(true);
    expect(calc.formatted).toEqual({ t: true });
    expect(calc.nameById.get('2R')).toBe('t');
  });
});

describe('a script that never ends', () => {
  it('is stopped after the time limit', async () => {
    // A worker that starts but never answers an event, like one stuck in a loop.
    const hung = {
      onmessage: null as ((e: { data: FromWorker }) => void) | null,
      onerror: null,
      terminated: false,
      postMessage(m: ToWorker) {
        if (m.type === 'init') setTimeout(() => hung.onmessage?.({ data: { type: 'ready', updates: [], alerts: [] } }));
      },
      terminate() {
        hung.terminated = true;
      },
    };
    const stopped: string[] = [];
    const { engine } = await startScriptEngine({ objects: {}, calculationOrder: null, appInfo: { platform: '', language: 'en' }, docInfo: { actions: null, numPages: 1, title: '', filename: '' } }, () => {}, (r) => stopped.push(r), () => hung as unknown as Worker, WASM, 50);
    expect(await engine.dispatch({ id: '1R', name: 'Keystroke', value: 'x', willCommit: true })).toBeNull();
    expect(stopped).toEqual(['timeout']);
    expect(hung.terminated).toBe(true);
    expect(await engine.dispatch({ id: '1R', name: 'Keystroke', value: 'y', willCommit: true })).toBeNull();
  });
});

describe('filling in a form with scripts', () => {
  let unwatch: () => void;
  beforeAll(async () => {
    setPrefs({ formScripts: true });
    unwatch = watchFormScripts();
    const bytes = await scriptedForm();
    await openFresh(bytes, 'scripted.pdf');
    useStore.setState({ fields: await getFormFields(bytes) });
    await until(() => useFormScripts.getState().status === 'on', 'the engine');
  });
  afterAll(() => unwatch());

  it('formats an entry and calculates the total in the form’s order', async () => {
    await fill('a', '1234.5');
    expect(S().formValues.a).toBe('1234.5');
    expect(useFormScripts.getState().display.a).toEqual({ value: '1234.5', text: '1,234.50' });
    await fill('b', '3');
    expect(S().formValues.total).toBe('1237.5');
    expect(useFormScripts.getState().display.total).toEqual({ value: '1237.5', text: '1.237,50 €' });
    expect(S().dirty).toBe(true);
  });

  it('refuses a letter in a number field', async () => {
    S().setFormValue('b', '3x', { history: false });
    await textKeystroke('b', widgetId('b'), '3', '3x');
    expect(S().formValues.b).toBe('3');
  });

  it('puts back a value outside the allowed range and shows the form’s message', async () => {
    await fill('qty', '5');
    expect(S().formValues.qty).toBe('5');
    await fill('qty', '20');
    expect(S().formValues.qty).toBe('5');
    expect(S().toasts.map((t) => t.msg).join('\n')).toMatch(/Message from the form: Invalid value: must be greater than or equal to 0 and less than or equal to 10/);
  });

  it('shows a hidden field when a check box’s script says so', async () => {
    const note = widgetId('note');
    expect(useFormScripts.getState().widgets[note]?.hidden).toBeUndefined();
    S().setFormValue('extra', true);
    await toggled(widgetId('extra'), true);
    expect(useFormScripts.getState().widgets[note]).toEqual({ hidden: false });
    S().setFormValue('extra', false);
    await toggled(widgetId('extra'), false);
    expect(useFormScripts.getState().widgets[note]).toEqual({ hidden: true });
  });

  it('saves the plain values with the formatted text in the fields’ appearances', async () => {
    const doc = await PDFDocument.load(await currentBytes());
    const total = doc.getForm().getTextField('total');
    expect(total.getText()).toBe('1237.5');
    const ap = (total.acroField.getWidgets()[0].dict.lookup(PDFName.of('AP')) as PDFDict).lookup(PDFName.of('N')) as PDFStream;
    const content = new TextDecoder('latin1').decode(decodePDFRawStream(ap as PDFRawStream).decode());
    // "1.237,50 €" in WinAnsi (€ is 0x80) as a hex string or a literal.
    expect(content).toMatch(/1\.237,50 \x80|312E3233372C35302080/i);
    expect(doc.getForm().getField('a')).toBeInstanceOf(PDFTextField);
  });

  it('starts over from the form values after an undo, so totals stay right', async () => {
    await fill('a', '10');
    expect(S().formValues.total).toBe('13');
    await S().undo();
    expect(S().formValues.a).toBe('1234.5');
    // The engine still has a = 10: the next entry makes it start again from the values shown.
    await fill('b', '5');
    expect(S().formValues.total).toBe('1239.5');
  });

  it('stops when turned off in Preferences, and leaves the values alone', async () => {
    setPrefs({ formScripts: false });
    expect(useFormScripts.getState().status).toBe('off');
    await fill('b', '1');
    expect(S().formValues.total).toBe('1239.5');
    setPrefs({ formScripts: true });
    await until(() => useFormScripts.getState().status === 'on', 'the engine again');
  });
});

describe('a form without scripts', () => {
  it('does not load the engine', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    doc.getForm().createTextField('plain').addToPage(page, { x: 10, y: 10, width: 100, height: 20 });
    await openFresh(await doc.save(), 'plain.pdf');
    live = null;
    const unwatch = watchFormScripts();
    await new Promise((r) => setTimeout(r, 50));
    expect(useFormScripts.getState().status).toBe('none');
    expect(live).toBeNull();
    unwatch();
  });
});


describe('commands from scripts', () => {
  // pdf.js's sandbox lets a script turn pages, print or show a message only right after the user
  // did something (once per action): a document cannot do these by itself or on a timer.
  it('turn pages and show messages only when the user did something', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    doc.addPage([300, 300]);
    doc.addPage([300, 300]);
    const go = doc.getForm().createTextField('go');
    go.addToPage(page, { x: 10, y: 10, width: 100, height: 20 });
    go.acroField.dict.set(PDFName.of('AA'), doc.context.obj({ V: js(doc, 'this.pageNum = 2;') }));
    // On opening: a message (allowed once), then turning the page and printing, and messages on a timer.
    doc.addJavaScript('onOpen', 'app.alert("Welcome"); this.pageNum = 1; this.print(); app.setTimeOut("app.alert(\\"Tick 1\\")", 10); app.setTimeOut("app.alert(\\"Tick 2\\")", 30);');
    setPrefs({ formScripts: true });
    const unwatch = watchFormScripts();
    const bytes = await doc.save();
    await openFresh(bytes, 'commands.pdf');
    useStore.setState({ fields: await getFormFields(bytes) });
    await until(() => useFormScripts.getState().status === 'on', 'the engine');
    expect(S().toasts.map((t) => t.msg).join('\n')).toMatch(/Message from the form: Welcome/);
    expect(S().currentPage).toBe(0);
    await new Promise((r) => setTimeout(r, 80));
    const messages = S().toasts.map((t) => t.msg).join('\n');
    expect(messages).not.toMatch(/Tick/);
    await fill('go', 'x');
    expect(S().currentPage).toBe(2);
    unwatch();
  });
});

describe('a date field', () => {
  it('keeps the date as text, not as a time in milliseconds', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    const f = doc.getForm().createTextField('when');
    f.addToPage(page, { x: 10, y: 10, width: 100, height: 20 });
    // As Form › Date field writes it (and Acrobat): format and keystroke scripts with AFDate.
    f.acroField.dict.set(PDFName.of('AA'), doc.context.obj({ F: js(doc, 'AFDate_FormatEx("dd/mm/yyyy");'), K: js(doc, 'AFDate_KeystrokeEx("dd/mm/yyyy");') }));
    setPrefs({ formScripts: true });
    const unwatch = watchFormScripts();
    const bytes = await doc.save();
    await openFresh(bytes, 'date.pdf');
    useStore.setState({ fields: await getFormFields(bytes) });
    await until(() => useFormScripts.getState().status === 'on', 'the engine');
    await fill('when', '3/4/2026');
    expect(String(S().formValues.when)).not.toMatch(/^\d{10,}$/);
    expect(['3/4/2026', '03/04/2026']).toContain(S().formValues.when);
    unwatch();
  });
});
