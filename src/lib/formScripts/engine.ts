/**
 * The app's side of the form script worker (worker.ts): starts it for one document, sends it
 * the events of the form's fields and passes on what the scripts changed.
 *
 * Loaded on first use (a document whose form has scripts), with the interpreter itself
 * (pdf.js's QuickJS build, about 0.5 MB of WebAssembly), so it adds nothing to startup.
 */
import type { FromWorker, SandboxEvent, SandboxInit, SandboxUpdate } from './protocol';

export interface ScriptResult {
  updates: SandboxUpdate[];
  alerts: string[];
}

export interface ScriptEngine {
  /** Run the scripts of one event; null when the engine has stopped. */
  dispatch(event: SandboxEvent): Promise<ScriptResult | null>;
  stop(): void;
}

/** A script that runs longer than this is taken to never end, and the engine is stopped. */
export const SCRIPT_TIME_LIMIT_MS = 3000;
/** Loading the interpreter (compiling the WebAssembly) on a slow device. */
const START_TIME_LIMIT_MS = 30_000;

export type StopReason = 'timeout' | 'failed';

/** Where the build serves pdf.js's WebAssembly (see the pdfjs-assets plugin in vite.config.ts). */
export function sandboxWasmUrl(): string {
  return new URL(`${import.meta.env.BASE_URL}pdfjs/wasm/`, location.href).href;
}

/**
 * Start the scripts of a form. Resolves with the engine and what the document's own scripts
 * did on opening, or rejects (the interpreter could not be loaded, or took too long).
 * `onTimer` gets updates that scripts' timers make later; `onStop` is called once if the
 * engine stops by itself (a script that does not end).
 */
export function startScriptEngine(
  data: SandboxInit,
  onTimer: (r: ScriptResult) => void,
  onStop: (reason: StopReason) => void,
  makeWorker: () => Worker = () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }),
  wasmUrl: string = sandboxWasmUrl(),
  timeLimit = SCRIPT_TIME_LIMIT_MS,
): Promise<{ engine: ScriptEngine; opened: ScriptResult }> {
  const worker = makeWorker();
  let stopped = false;
  let seq = 0;
  const waiting = new Map<number, { resolve: (r: ScriptResult | null) => void; timer: ReturnType<typeof setTimeout> }>();

  const stop = (reason?: StopReason) => {
    if (stopped) return;
    stopped = true;
    worker.terminate();
    for (const w of waiting.values()) {
      clearTimeout(w.timer);
      w.resolve(null);
    }
    waiting.clear();
    if (reason) onStop(reason);
  };

  return new Promise((resolve, reject) => {
    const startTimer = setTimeout(() => {
      stop();
      reject(new Error('The form script engine took too long to start'));
    }, START_TIME_LIMIT_MS);

    const engine: ScriptEngine = {
      dispatch(event) {
        if (stopped) return Promise.resolve(null);
        const id = ++seq;
        return new Promise((done) => {
          const timer = setTimeout(() => stop('timeout'), timeLimit);
          waiting.set(id, { resolve: done, timer });
          worker.postMessage({ type: 'dispatch', seq: id, event });
        });
      },
      stop: () => stop(),
    };

    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === 'ready') {
        clearTimeout(startTimer);
        resolve({ engine, opened: { updates: m.updates, alerts: m.alerts } });
      } else if (m.type === 'failed') {
        clearTimeout(startTimer);
        stop();
        reject(new Error(m.message));
      } else if (m.type === 'result') {
        const w = waiting.get(m.seq);
        if (!w) return;
        clearTimeout(w.timer);
        waiting.delete(m.seq);
        w.resolve({ updates: m.updates, alerts: m.alerts });
      } else if (m.type === 'updates') {
        onTimer({ updates: m.updates, alerts: m.alerts });
      }
    };
    worker.onerror = (e) => {
      e.preventDefault?.();
      clearTimeout(startTimer);
      const wasStarted = waiting.size > 0 || seq > 0;
      stop(wasStarted ? 'failed' : undefined);
      reject(new Error(e.message || 'The form script engine failed'));
    };
    worker.postMessage({ type: 'init', wasmUrl, data });
  });
}
