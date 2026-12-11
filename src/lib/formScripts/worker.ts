/**
 * Background thread that runs a form's scripts (see protocol.ts for what it can and cannot do).
 *
 * A thread of its own, so that a script that never ends (a loop, by mistake or on purpose)
 * cannot freeze the app: the app stops this thread when a script takes too long (engine.ts).
 */
import type { FromWorker, SandboxUpdate, ToWorker } from './protocol';

interface Sandbox {
  create(data: unknown): void;
  dispatchEvent(event: unknown): void;
  nukeSandbox(): void;
}

let sandbox: Sandbox | null = null;
let updates: SandboxUpdate[] = [];
let alerts: string[] = [];

/** This thread's side of the messages (taken once, when the worker starts). */
const scope = self as unknown as Worker;
const post = (m: FromWorker) => scope.postMessage(m);
const take = () => {
  const out = { updates, alerts };
  updates = [];
  alerts = [];
  return out;
};
/** Updates from a script's timer go out on their own. */
const flush = () => {
  if (updates.length || alerts.length) post({ type: 'updates', ...take() });
};

/** Scripts' timers no faster than this (a 0 ms interval would keep the thread busy). */
const MIN_INTERVAL_MS = 50;

/**
 * Everything pdf.js's sandbox asks of its "window": timers, messages (alert, confirm, prompt),
 * URL parsing and the event it sends its updates with. Messages are passed to the app to show
 * in its own way; questions are answered "No" and prompts with nothing, without asking.
 */
const host = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(() => (fn(), flush()), ms),
  clearTimeout: (id: number) => clearTimeout(id),
  setInterval: (fn: () => void, ms: number) => setInterval(() => (fn(), flush()), Math.max(MIN_INTERVAL_MS, ms)),
  clearInterval: (id: number) => clearInterval(id),
  alert: (msg: unknown) => void alerts.push(String(msg)),
  confirm: (msg: unknown) => (alerts.push(String(msg)), false),
  prompt: () => null,
  URL,
  console: { error: (...a: unknown[]) => console.warn('[form script]', ...a), log: () => {}, warn: () => {} },
  CustomEvent: class {
    detail: unknown;
    constructor(_type: string, init?: { detail?: unknown }) {
      this.detail = init?.detail;
    }
  },
  dispatchEvent: (e: { detail: SandboxUpdate }) => void updates.push(e.detail),
};

async function init(wasmUrl: string, data: unknown) {
  // pdf.js's sandbox takes its host from `window`, which a worker does not have (only while it starts).
  const g = globalThis as unknown as { window?: unknown };
  const own = !('window' in g);
  if (own) g.window = host;
  try {
    const { QuickJSSandbox } = (await import('pdfjs-dist/build/pdf.sandbox.mjs')) as { QuickJSSandbox: (url: string) => Promise<Sandbox> };
    sandbox = await QuickJSSandbox(wasmUrl);
  } finally {
    if (own) delete g.window;
  }
  sandbox.create(data);
  // The interpreter is loaded: nothing here needs the network any more (in a real worker only).
  if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined') for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'WebTransport', 'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'SharedWorker']) {
    try {
      Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
    } catch {
      /* not there */
    }
  }
  // The document's own scripts (its /Names JavaScript), and the formatting of every field.
  sandbox.dispatchEvent({ id: 'doc', name: 'Open' });
}

scope.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.type === 'init') {
    try {
      await init(m.wasmUrl, m.data);
      post({ type: 'ready', ...take() });
    } catch (err) {
      post({ type: 'failed', message: String((err as Error)?.message ?? err) });
    }
  } else if (m.type === 'dispatch') {
    // The sandbox runs the scripts at once: every update is in by the time this returns.
    sandbox?.dispatchEvent(m.event);
    post({ type: 'result', seq: m.seq, ...take() });
  }
};
