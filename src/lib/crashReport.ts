/**
 * The error report a crash screen offers to copy: what failed and where in the app, the
 * browser and the app's build. It never contains document content or file names, and
 * nothing sends it anywhere: the user pastes it into an issue if they want to.
 */

const MAX_STACK_LINES = 15;

/** The running build: the entry script's hashed file name, or "development". */
function buildId(): string {
  if (typeof document === 'undefined') return 'unknown';
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute('src');
  return src?.match(/assets\/([^/?#]+)/)?.[1] ?? 'development';
}

/** The first lines of a stack, without the query strings that dev servers add. */
function trimStack(stack: string | undefined, lines = MAX_STACK_LINES): string {
  return (stack ?? '').split('\n').map((l) => l.replace(/\?[^:\s)]*/g, '').trimEnd()).filter(Boolean).slice(0, lines).join('\n');
}

export interface CrashInfo {
  /** Which part of the app failed (e.g. "dialog: ocr", "pane: comments", "app"). */
  area: string;
  error: unknown;
  /** React's component stack, if known. */
  componentStack?: string | null;
  /** For tests. */
  now?: Date;
}

export function crashReport({ area, error, componentStack, now = new Date() }: CrashInfo): string {
  const err = error as { name?: unknown; message?: unknown; stack?: unknown } | null;
  const name = typeof err?.name === 'string' ? err.name : 'Error';
  const message = typeof err?.message === 'string' ? err.message : String(error);
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const lines = [
    'PDF-Xploder error report',
    `Part: ${area}`,
    `Time: ${now.toISOString()}`,
    `Build: ${(import.meta.env.VITE_APP_CHANNEL as string | undefined) || 'release'} ${buildId()}`,
    `Browser: ${nav?.userAgent ?? 'unknown'}`,
    `Language: ${nav?.language ?? 'unknown'}`,
    `Error: ${name}: ${message}`,
  ];
  const stack = trimStack(typeof err?.stack === 'string' ? err.stack : undefined);
  if (stack) lines.push('', 'Stack:', stack);
  const components = trimStack(componentStack ?? undefined, 10);
  if (components) lines.push('', 'Components:', components);
  return lines.join('\n');
}
