/**
 * Messages between the app and the form script worker (worker.ts).
 *
 * The worker runs a form's JavaScript (calculations, formatting, keystroke checks,
 * validation) in pdf.js's sandbox: the QuickJS interpreter compiled to WebAssembly, with its
 * own memory and only the form-related part of Acrobat's JavaScript API. Scripts there cannot
 * reach the page, the network, storage or the worker itself: what they do comes back as the
 * updates below, which the app applies to its own form state.
 */

/** The event a widget sends to the sandbox, as pdf.js's annotation layer sends it. */
export interface SandboxEvent {
  /** A widget id ("12R"), or "doc" for document events. */
  id: string;
  name: 'Keystroke' | 'Validate' | 'Action' | 'Mouse Up' | 'Focus' | 'Blur' | 'Open';
  value?: string | string[];
  change?: string;
  changeEx?: string | string[];
  selStart?: number;
  selEnd?: number;
  willCommit?: boolean;
  commitKey?: number;
  shift?: boolean;
  modifier?: boolean;
}

/** What a script changed for a widget, or a command (print, page number, an error…). */
export interface SandboxUpdate {
  id?: string;
  siblings?: string[];
  value?: unknown;
  formattedValue?: string | null;
  selRange?: [number, number];
  focus?: boolean;
  hidden?: boolean;
  display?: number;
  readonly?: boolean;
  required?: boolean;
  command?: string;
  [key: string]: unknown;
}

/** The data pdf.js's sandbox starts from (pdf.js's own names). */
export interface SandboxInit {
  objects: Record<string, object[]>;
  calculationOrder: string[] | null;
  appInfo: { platform: string; language: string };
  docInfo: { actions: Record<string, string[]> | null; numPages: number; title: string; filename: string; [key: string]: unknown };
}

export type ToWorker =
  | { type: 'init'; wasmUrl: string; data: SandboxInit }
  | { type: 'dispatch'; seq: number; event: SandboxEvent };

export type FromWorker =
  | { type: 'ready'; updates: SandboxUpdate[]; alerts: string[] }
  | { type: 'failed'; message: string }
  | { type: 'result'; seq: number; updates: SandboxUpdate[]; alerts: string[] }
  /** Updates from a script's timer (app.setTimeOut, app.setInterval). */
  | { type: 'updates'; updates: SandboxUpdate[]; alerts: string[] };
