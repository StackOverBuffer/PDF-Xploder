/**
 * Questions in the app's own dialogs instead of the browser's confirm() and prompt(),
 * which look foreign, block the page and cannot be styled or translated. The dialogs
 * are shown by AskHost; callers await the answer.
 */
import { create } from 'zustand';

export interface Question {
  /** Dialog title (English key, translated when shown). */
  title?: string;
  /** The question itself, already translated. */
  message: string;
  /** Label of the confirming button (English key). */
  ok?: string;
  /** The confirming button does something destructive. */
  danger?: boolean;
  /** Ask for a line of text: its initial value. */
  value?: string;
  /** The text is a password (hidden while typing). */
  password?: boolean;
  /** Only a message: one button that closes it (no Cancel). */
  info?: boolean;
  /** Label of the button that closes the dialog without confirming (English key; default Cancel). */
  cancel?: string;
  /**
   * A button that does something without closing the dialog (such as copying an error report).
   * `run` answers whether it worked; the button then shows `done` (English keys).
   */
  extra?: { label: string; done: string; run(): Promise<boolean> };
}

/** A question with a third button (English key): choose() answers 'ok', 'alt' or null. */
export interface Choice extends Omit<Question, 'value' | 'password' | 'info'> {
  alt: string;
}

interface Pending extends Question {
  id: number;
  text: boolean;
  alt?: string;
  resolve(answer: string | boolean | null): void;
}

export const useAsk = create<{ queue: Pending[] }>()(() => ({ queue: [] }));
let nextId = 1;

function enqueue(q: Question & { alt?: string }, text: boolean): Promise<string | boolean | null> {
  return new Promise((resolve) => {
    const id = nextId++;
    const done = (answer: string | boolean | null) => {
      useAsk.setState((s) => ({ queue: s.queue.filter((p) => p.id !== id) }));
      resolve(answer);
    };
    useAsk.setState((s) => ({ queue: [...s.queue, { ...q, id, text, resolve: done }] }));
  });
}

/** A yes/no question: true when confirmed. */
export const ask = (q: Question | string) => enqueue(typeof q === 'string' ? { message: q } : q, false) as Promise<boolean>;

/** Two ways forward and Cancel: 'ok', 'alt' or null when cancelled. */
export const choose = (q: Choice) => enqueue(q, false).then((a) => (a === 'alt' ? 'alt' : a ? 'ok' : null));

/** A message with one button to close it. */
export const tell = (q: Omit<Question, 'value' | 'password' | 'danger' | 'info'>) => enqueue({ ...q, info: true }, false).then(() => undefined);

/** A line of text, or null when cancelled. */
export const askText = (q: Question) => enqueue(q, true) as Promise<string | null>;

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:', 'ftp:']);

/**
 * The link as an address that is safe to open, or undefined. Links in PDFs can hold any
 * URL: `javascript:` would run in a window of the app's own origin (with access to the
 * saved sessions and initials), `data:` and `file:` can show anything as if from here.
 * Only web, mail, phone and FTP addresses are opened; "www.…" without a scheme as https.
 */
export function safeLinkUrl(raw: string | undefined): string | undefined {
  const url = raw?.trim();
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(/^www\./i.test(url) ? `https://${url}` : url);
  } catch {
    return undefined;
  }
  return SAFE_PROTOCOLS.has(parsed.protocol) ? parsed.href : undefined;
}

/** Open a web link from the document after asking (links in PDFs can point anywhere). */
export async function openLinkAfterAsking(raw: string): Promise<void> {
  const { tr } = await import('./i18n');
  const url = safeLinkUrl(raw);
  if (!url) {
    await ask({ title: 'Open link', message: `${tr('This link is not opened: only web, e-mail and phone addresses are.')}\n\n${raw.slice(0, 300)}`, ok: 'OK' });
    return;
  }
  if (await ask({ title: 'Open link', message: `${tr('Open this link in a new tab?')}\n\n${url}`, ok: 'Open' })) window.open(url, '_blank', 'noopener,noreferrer');
}
