/**
 * What the page and the panes need of form scripts at startup: their state (formatted values,
 * fields shown or hidden by scripts) and the calls the widgets make. The scripts' code
 * (formScripts.ts) loads once a document is open, and the engine only for a form with scripts.
 */
import { create } from 'zustand';
import { useStore } from './store';
import { usePrefs } from '../lib/prefs';
import type { FieldValue } from '../lib/forms';

export type ScriptStatus =
  /** Off in Preferences. */
  | 'off'
  /** No document, or its form has no scripts. */
  | 'none'
  | 'starting'
  | 'on'
  /** A script did not end and was stopped; scripts are off for this document until it is opened again. */
  | 'stopped'
  /** The engine could not be loaded (offline before it was ever downloaded, an old browser). */
  | 'failed';

export interface ScriptState {
  status: ScriptStatus;
  /** Field name → the text its format script shows, for the value it was made from. */
  display: Record<string, { value: string; text: string }>;
  /** Widget id → what scripts changed about it: shown or hidden, read-only. */
  widgets: Record<string, { hidden?: boolean; readOnly?: boolean }>;
  /** Fields that have a format script (they show their saved appearance's text until formatted here). */
  formatted: Record<string, true>;
}

export const useFormScripts = create<ScriptState>()(() => ({ status: 'none', display: {}, widgets: {}, formatted: {} }));

type Scripts = typeof import('./formScripts');
let mod: Scripts | null = null;
let loading: Promise<Scripts> | null = null;

/** Follow the document and the preference, loading the scripts' code once a document is open. Returns the unsubscribe. */
export function watchFormScripts(): () => void {
  let alive = true;
  let shownSession = -1;
  const check = () => {
    const s = useStore.getState();
    const on = usePrefs.getState().formScripts;
    if (s.docSession !== shownSession) {
      shownSession = s.docSession;
      useFormScripts.setState({ display: {}, widgets: {} });
    }
    if (mod) return mod.sync(s.pdf, on);
    if (!on) return useFormScripts.setState({ status: 'off' });
    if (!s.pdf || loading) return;
    loading = import('./formScripts').then((m) => {
      mod = m;
      if (alive) check();
      return m;
    });
  };
  const unStore = useStore.subscribe(check);
  const unPrefs = usePrefs.subscribe(check);
  check();
  return () => {
    alive = false;
    unStore();
    unPrefs();
    mod?.shutdown();
  };
}

const running = () => mod !== null && (useFormScripts.getState().status === 'on' || useFormScripts.getState().status === 'starting');

/** The user typed in a text field (see formScripts.textKeystroke). */
export function scriptKeystroke(name: string, id: string, prev: string, next: string, el?: HTMLInputElement | HTMLTextAreaElement | null) {
  if (running()) void mod!.textKeystroke(name, id, prev, next, el);
}

/** A text field was left (or Enter pressed) with a new value (see formScripts.commitText). */
export function scriptCommit(name: string, id: string, value: string, before: string, commitKey = 1) {
  if (running()) void mod!.commitText(name, id, value, before, commitKey);
}

/** A check box or radio button was turned on or off. */
export function scriptToggle(id: string, checked: boolean) {
  if (running()) void mod!.toggled(id, checked);
}

/** An item was chosen in a dropdown or list box. */
export function scriptChoose(id: string, value: string | string[]) {
  if (running()) void mod!.chosen(id, value);
}

/** A push button with scripts was clicked. */
export function scriptPress(id: string) {
  if (running()) void mod!.pressed(id);
}

/** A value changed in the Form fields pane. */
export function scriptPaneChange(name: string, value: FieldValue, before?: string) {
  if (running()) void mod!.changedInPane(name, value, before);
}

/** Whether a push button does something when clicked (scripts running). */
export const buttonActs = (id: string) => useFormScripts.getState().status === 'on' && !!mod?.buttonActs(id);

/** The formatted text of fields whose current value it was made from: for saving and printing. */
export function formDisplay(values: Record<string, FieldValue>): Record<string, string> | undefined {
  const d = useFormScripts.getState().display;
  const out: Record<string, string> = {};
  for (const [name, x] of Object.entries(d)) if (name in values && String(values[name]) === x.value) out[name] = x.text;
  return Object.keys(out).length ? out : undefined;
}
