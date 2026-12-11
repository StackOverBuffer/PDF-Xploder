/**
 * Form scripts: the JavaScript in a PDF form that adds up totals (Calculate), shows numbers,
 * dates and currencies in a format (Format), refuses letters in a number field (Keystroke) and
 * checks ranges (Validate), in the order the form sets for its calculations.
 *
 * They run in a sandbox on this device (src/lib/formScripts): the document's scripts never
 * reach the page, the network or the user's files, only the form's fields. What they change
 * comes back here and goes into the form values (formValues) like the user's own entries, so
 * it is saved, printed and undone the same way.
 *
 * Loaded when a document is open (formScriptState.ts follows the document and the preference);
 * the engine itself only if the document's form has scripts. Preferences › Documents can turn
 * scripts off.
 */
import { useStore } from './store';
import { tf, tr, useLang } from '../lib/i18n';
import { useFormScripts } from './formScriptState';
import type { FieldValue } from '../lib/forms';
import type { PDFDocumentProxy } from '../lib/pdfjs';
import type { SandboxEvent, SandboxInit, SandboxUpdate } from '../lib/formScripts/protocol';
import type { ScriptEngine, ScriptResult, StopReason } from '../lib/formScripts/engine';

type Kind = 'text' | 'checkbox' | 'radiobutton' | 'combobox' | 'listbox' | 'button' | 'signature' | '';

/** What the app needs to know about a form's scripts, from pdf.js's field objects. */
export interface ScriptIndex {
  nameById: Map<string, string>;
  kindByName: Map<string, Kind>;
  /** Widget id → the events it has scripts for ("Keystroke", "Format", "Mouse Up"…). */
  actionsById: Map<string, Set<string>>;
  formatted: Record<string, true>;
  /** Field name → its widgets: [id, export value of a check box or radio button]. */
  widgetsByName: Map<string, [string, string | undefined][]>;
  /** Whether there is anything to run at all. */
  hasScripts: boolean;
}

interface FieldObject {
  id: string;
  type?: Kind;
  /** Event name → scripts (pdf.js gives a Map). */
  actions?: Map<string, string[]> | Record<string, string[]> | null;
  exportValues?: string;
  value?: unknown;
  /** pdf.js would show the field as a date input and send times in milliseconds. */
  hasDatetimeHTML?: boolean;
}

/** Events whose scripts this engine runs. */
const RUN = ['Keystroke', 'Validate', 'Calculate', 'Format', 'Action', 'Mouse Up'];

export function indexScripts(objects: Record<string, FieldObject[]> | null, calculationOrder: string[] | null, docActions: Record<string, string[]> | null): ScriptIndex {
  const index: ScriptIndex = { nameById: new Map(), kindByName: new Map(), actionsById: new Map(), formatted: {}, widgetsByName: new Map(), hasScripts: false };
  for (const [name, objs] of Object.entries(objects ?? {})) {
    for (const o of objs) {
      index.nameById.set(o.id, name);
      if (o.type) index.widgetsByName.set(name, [...(index.widgetsByName.get(name) ?? []), [o.id, o.exportValues]]);
      if (o.type && !index.kindByName.has(name)) index.kindByName.set(name, o.type);
      const actions = o.actions instanceof Map ? [...o.actions] : Object.entries(o.actions ?? {});
      const names = actions.filter(([, scripts]) => scripts?.length).map(([k]) => k);
      if (!names.length) continue;
      index.actionsById.set(o.id, new Set(names));
      if (names.includes('Format')) index.formatted[name] = true;
      if (names.some((n) => RUN.includes(n))) index.hasScripts = true;
    }
  }
  if (calculationOrder?.length) index.hasScripts = true;
  if (docActions && Object.values(docActions).some((a) => a?.length)) index.hasScripts = true;
  return index;
}

/** A value from the sandbox as the app keeps it for a field of this kind. */
export function fromSandbox(kind: Kind | undefined, v: unknown): FieldValue | undefined {
  switch (kind) {
    case 'text':
      return v === null || v === undefined ? '' : String(v);
    case 'checkbox':
      return v !== 'Off' && v !== '' && v !== null && v !== undefined && v !== false;
    case 'radiobutton':
      return v === 'Off' || v === null || v === undefined ? '' : String(v);
    case 'combobox':
      return Array.isArray(v) ? String(v[0] ?? '') : v === null || v === undefined ? '' : String(v);
    case 'listbox':
      return Array.isArray(v) ? v.map(String) : v === null || v === undefined || v === '' ? [] : [String(v)];
    default:
      return undefined;
  }
}

/** The app's value of a field as the sandbox expects it (for each of its widget objects). */
function toSandbox(kind: Kind | undefined, v: FieldValue, o: FieldObject): unknown {
  if (kind === 'checkbox') return v ? (o.exportValues ?? 'Yes') : 'Off';
  if (kind === 'radiobutton') return v || 'Off';
  return v;
}

/** The pending form values written into pdf.js's field objects, so scripts start from what the user sees. */
export function withValues(objects: Record<string, FieldObject[]>, index: ScriptIndex, values: Record<string, FieldValue>): Record<string, FieldObject[]> {
  const out: Record<string, FieldObject[]> = {};
  for (const [name, objs] of Object.entries(objects)) {
    // Date fields are text boxes here: without hasDatetimeHTML (pdf.js's own date input) the
    // scripts send their text, not a time in milliseconds that would be saved as the value.
    const plain = objs.map((o) => (o.type && 'hasDatetimeHTML' in o ? { ...o, hasDatetimeHTML: false } : o));
    out[name] = name in values ? plain.map((o) => (o.type ? { ...o, value: toSandbox(index.kindByName.get(name), values[name], o) } : o)) : plain;
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The text change between two values of a field, as a keystroke event describes it. */
export function keystrokeOf(prev: string, next: string): { change: string; selStart: number; selEnd: number } {
  let p = 0;
  while (p < prev.length && p < next.length && prev[p] === next[p]) p++;
  let s = 0;
  while (s < prev.length - p && s < next.length - p && prev[prev.length - 1 - s] === next[next.length - 1 - s]) s++;
  return { change: next.slice(p, next.length - s), selStart: p, selEnd: prev.length - s };
}

// ---------------------------------------------------------------- the running engine

interface Running {
  pdf: PDFDocumentProxy;
  engine: ScriptEngine;
  index: ScriptIndex;
  /** What the scripts know of the form values: when these differ (undo, an import), the engine starts over. */
  mirror: Record<string, FieldValue>;
}

let current: Running | null = null;
/** The engine being started (a document can change meanwhile). */
let starting: Promise<Running | null> | null = null;
let startedFor: PDFDocumentProxy | null = null;

const S = () => useStore.getState();

function stopCurrent() {
  current?.engine.stop();
  current = null;
  starting = null;
  startedFor = null;
}

async function start(pdf: PDFDocumentProxy): Promise<Running | null> {
  // pdf.js answers with Maps (field objects, document actions); the sandbox takes plain objects.
  const plain = <T,>(x: unknown): T | null => (x instanceof Map ? Object.fromEntries(x) : (x ?? null)) as T | null;
  const [objects, calculationOrder, docActions] = await Promise.all([
    pdf.getFieldObjects().then((x) => plain<Record<string, FieldObject[]>>(x)).catch(() => null),
    pdf.getCalculationOrderIds().catch(() => null),
    pdf.getJSActions().then((x) => plain<Record<string, string[]>>(x)).catch(() => null),
  ]);
  if (startedFor !== pdf) return null;
  const index = indexScripts(objects, calculationOrder, docActions);
  if (!objects || !index.hasScripts) {
    useFormScripts.setState({ status: 'none', formatted: {} });
    return null;
  }
  useFormScripts.setState({ status: 'starting', formatted: index.formatted });
  const s = S();
  const values = { ...s.formValues };
  const data: SandboxInit = {
    objects: withValues(objects, index, values) as unknown as SandboxInit['objects'],
    calculationOrder,
    appInfo: { platform: globalThis.navigator?.platform ?? '', language: useLang.getState().lang },
    docInfo: { actions: docActions, numPages: pdf.numPages, title: '', filename: s.fileName },
  };
  try {
    const { startScriptEngine } = await import('../lib/formScripts/engine');
    const { engine, opened } = await startScriptEngine(data, (r) => current?.engine === engine && apply(r), (reason) => engineStopped(engine, reason));
    if (startedFor !== pdf) {
      engine.stop();
      return null;
    }
    current = { pdf, engine, index, mirror: values };
    useFormScripts.setState({ status: 'on' });
    apply(opened);
    return current;
  } catch (e) {
    if (startedFor !== pdf) return null;
    console.warn('Form scripts could not be started', e);
    useFormScripts.setState({ status: 'failed' });
    S().notify(tr('The calculations in this form could not be started, so totals and formatting will not update. Fields can still be filled in.'), 'error');
    return null;
  }
}

function engineStopped(engine: ScriptEngine, reason: StopReason) {
  if (current?.engine !== engine) return;
  current = null;
  starting = null;
  stoppedSession = S().docSession;
  useFormScripts.setState({ status: 'stopped' });
  S().notify(
    reason === 'timeout'
      ? tr('A script in this form did not finish and was stopped. Calculations in this form are off until you open it again.')
      : tr('The calculations in this form stopped working. Fields can still be filled in.'),
    'error',
  );
}

let lastPdf: PDFDocumentProxy | null | undefined;
let lastOn: boolean | undefined;
/** The document session whose scripts were stopped (they stay off until it is opened again). */
let stoppedSession = -1;

/** Stop and start the engine as the document or the preference changes (formScriptState.ts calls this). */
export function sync(pdf: PDFDocumentProxy | null, on: boolean) {
  if (pdf === lastPdf && on === lastOn) return;
  lastPdf = pdf;
  lastOn = on;
  stopCurrent();
  if (!on) {
    useFormScripts.setState({ status: 'off', display: {}, widgets: {}, formatted: {} });
    return;
  }
  // A form whose script hung stays off for this document (a change of its bytes keeps the
  // session); opening it again starts afresh.
  if (useFormScripts.getState().status === 'stopped' && stoppedSession === S().docSession) return;
  useFormScripts.setState({ status: 'none', formatted: {} });
  if (!pdf) return;
  startedFor = pdf;
  starting = start(pdf);
}

/** Stop the engine and forget the document (the app is closing, or in tests). */
export function shutdown() {
  stopCurrent();
  lastPdf = undefined;
  lastOn = undefined;
}

/** The engine, started over first if the form values changed behind its back (undo, redo, an import). */
async function engineFor(source?: string): Promise<Running | null> {
  let r = current ?? (await starting);
  if (!r || r !== current) return null;
  const values = S().formValues;
  const names = new Set([...Object.keys(values), ...Object.keys(r.mirror)]);
  for (const n of names) {
    if (n !== source && !same(values[n], r.mirror[n])) {
      stopCurrent();
      startedFor = r.pdf;
      starting = start(r.pdf);
      r = await starting;
      break;
    }
  }
  return r;
}

/** Apply what the scripts changed: values, formatted text, visibility; show their messages. */
function apply(result: ScriptResult, opts: { source?: string } = {}): SandboxUpdate | undefined {
  const r = current;
  if (!r) return;
  const s = S();
  const patch: Record<string, FieldValue> = {};
  const display = { ...useFormScripts.getState().display };
  const widgets = { ...useFormScripts.getState().widgets };
  let sourceUpdate: SandboxUpdate | undefined;
  let displayChanged = false;
  let widgetsChanged = false;
  for (const u of result.updates) {
    if (u.command) {
      command(u);
      continue;
    }
    if (!u.id) continue;
    if (u.id === opts.source) sourceUpdate = { ...sourceUpdate, ...u };
    const name = r.index.nameById.get(u.id);
    if (name !== undefined && 'value' in u) {
      const v = fromSandbox(r.index.kindByName.get(name), u.value);
      if (v !== undefined) {
        patch[name] = v;
        if ('formattedValue' in u) {
          if (typeof u.formattedValue === 'string' && u.formattedValue !== String(v)) display[name] = { value: String(v), text: u.formattedValue };
          else delete display[name];
          displayChanged = true;
        }
      }
    }
    const ids = [u.id, ...(u.siblings ?? [])];
    const hidden = typeof u.hidden === 'boolean' ? u.hidden : typeof u.display === 'number' ? u.display === 1 || u.display === 3 : undefined;
    if (hidden !== undefined || typeof u.readonly === 'boolean') {
      for (const id of ids) widgets[id] = { ...widgets[id], ...(hidden !== undefined && { hidden }), ...(typeof u.readonly === 'boolean' && { readOnly: u.readonly }) };
      widgetsChanged = true;
    }
  }
  // Values the user is typing are the widget's to set (see textKeystroke).
  if (opts.source && sourceUpdate && 'selRange' in sourceUpdate && !('formattedValue' in sourceUpdate)) {
    const name = r.index.nameById.get(opts.source);
    if (name !== undefined) delete patch[name];
  }
  const changed = Object.entries(patch).filter(([n, v]) => !same(currentValue(n), v));
  if (changed.length) {
    useStore.setState({ formValues: { ...s.formValues, ...Object.fromEntries(changed) }, dirty: true });
  }
  for (const [n] of Object.entries(patch)) if (n in S().formValues) r.mirror[n] = S().formValues[n];
  if (displayChanged || widgetsChanged) useFormScripts.setState({ ...(displayChanged && { display }), ...(widgetsChanged && { widgets }) });
  if (result.alerts.length) {
    const text = result.alerts.join('\n').slice(0, 500);
    S().notify(tf('Message from the form: {message}', { message: text }));
  }
  return sourceUpdate;
}

/** A field's value as shown: the pending edit, or the value in the file. */
function currentValue(name: string): FieldValue | undefined {
  const s = S();
  if (name in s.formValues) return s.formValues[name];
  const f = s.fields.find((x) => x.name === name);
  return f && 'value' in f ? f.value : undefined;
}

/** Commands scripts may give: go to a page, print (only right after the user clicked or typed). */
function command(u: SandboxUpdate) {
  const s = S();
  const last = s.pageIds.length - 1;
  switch (u.command) {
    case 'error':
      console.warn('[form script]', u.value);
      return;
    case 'page-num':
      if (typeof u.value === 'number' && u.value >= 0 && u.value <= last) s.goToPage(u.value);
      return;
    case 'FirstPage':
      return s.goToPage(0);
    case 'LastPage':
      return s.goToPage(last);
    case 'NextPage':
      return s.goToPage(Math.min(last, s.currentPage + 1));
    case 'PrevPage':
      return s.goToPage(Math.max(0, s.currentPage - 1));
    case 'print':
      void import('./commands').then((m) => m.print());
      return;
    default:
    // zoom, layout, save as, console output: not for a document to decide here.
  }
}

// ---------------------------------------------------------------- events from the widgets

/** Whether a widget has scripts for an event (only then is the engine asked). */
export function widgetHas(id: string, event: string): boolean {
  return !!current?.index.actionsById.get(id)?.has(event);
}

/** Whether scripts run for the current document. */
export const scriptsRunning = () => current !== null || (starting !== null && useFormScripts.getState().status === 'starting');

async function send(source: string, event: SandboxEvent): Promise<SandboxUpdate | undefined | null> {
  const name = current?.index.nameById.get(source);
  const r = await engineFor(name);
  if (!r) return null;
  if (name !== undefined && name in S().formValues) r.mirror[name] = S().formValues[name];
  const result = await r.engine.dispatch(event);
  if (!result || current !== r) return null;
  return apply(result, { source });
}

/**
 * The user typed in a text field (the store already has `next`): its keystroke script may
 * refuse the change (a letter in a number field), which puts the value back.
 */
export async function textKeystroke(name: string, id: string, prev: string, next: string, el?: HTMLInputElement | HTMLTextAreaElement | null) {
  if (!widgetHas(id, 'Keystroke') || prev === next) return;
  const k = keystrokeOf(prev, next);
  const u = await send(id, { id, name: 'Keystroke', value: prev, ...k, willCommit: false });
  if (!u || typeof u.value !== 'string' || u.value === next) return;
  // Only if nothing was typed meanwhile.
  if (S().formValues[name] !== next) return;
  useStore.getState().setFormValue(name, u.value, { history: false });
  if (current) current.mirror[name] = u.value;
  const range = u.selRange;
  if (el && range && document.activeElement === el) requestAnimationFrame(() => el.setSelectionRange(range[0], range[1]));
}

/**
 * The user left a text field, or pressed Enter (commitKey 2), with a new value: keystroke and
 * validation scripts check it, the form's calculations run and format scripts format it.
 * A refused value is put back to `before`, the value when the field was entered.
 */
export async function commitText(name: string, id: string, value: string, before: string, commitKey = 1) {
  if (!scriptsRunning()) return;
  const u = await send(id, { id, name: 'Keystroke', value, willCommit: true, commitKey });
  const refused = u && value !== '' && u.value === '' && (u.focus === true || 'selRange' in u);
  if (!refused) return;
  useStore.getState().setFormValue(name, before, { history: false });
  // The scripts saw the refused value while it was typed: tell them the value is the old one again.
  await send(id, { id, name: 'Keystroke', value: before, willCommit: true, commitKey });
}

/** A check box or radio button was turned on or off. */
export async function toggled(id: string, checked: boolean) {
  if (!scriptsRunning()) return;
  await send(id, { id, name: 'Validate', value: checked as unknown as string });
  if (widgetHas(id, 'Mouse Up')) await send(id, { id, name: 'Mouse Up', value: checked as unknown as string });
  if (widgetHas(id, 'Action')) await send(id, { id, name: 'Action', value: checked as unknown as string });
}

/** An item was chosen in a dropdown or list box. */
export async function chosen(id: string, value: string | string[]) {
  if (!scriptsRunning()) return;
  await send(id, { id, name: 'Keystroke', value, changeEx: value, willCommit: true, commitKey: 1 });
}

/** A push button was clicked: its scripts run (show or hide fields, reset, calculate, print…). */
export async function pressed(id: string) {
  if (widgetHas(id, 'Mouse Up')) await send(id, { id, name: 'Mouse Up' });
  if (widgetHas(id, 'Action')) await send(id, { id, name: 'Action' });
}

/**
 * A value changed outside the page (the Form fields pane): the same scripts run as for the
 * field on the page. `before` is a text field's value when it was entered.
 */
export async function changedInPane(name: string, value: FieldValue, before?: string) {
  const ws = current?.index.widgetsByName.get(name);
  const kind = current?.index.kindByName.get(name);
  if (!ws?.length) return;
  if (kind === 'text') return commitText(name, ws[0][0], String(value), before ?? '');
  if (kind === 'checkbox') return toggled(ws[0][0], value === true);
  if (kind === 'radiobutton') {
    const w = ws.find(([, ev]) => ev === value);
    return w ? toggled(w[0], true) : undefined;
  }
  if (kind === 'combobox' || kind === 'listbox') return chosen(ws[0][0], value as string | string[]);
}

/** Whether a push button does something when clicked (with scripts running). */
export const buttonActs = (id: string) => widgetHas(id, 'Mouse Up') || widgetHas(id, 'Action');
