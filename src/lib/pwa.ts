/**
 * Installable app: offline service worker, the browser's install prompt and
 * PDFs opened from the operating system ("Open with…" → PDF-Xploder).
 */
import { create } from 'zustand';

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface LaunchParams {
  files?: FileSystemFileHandle[];
}

interface PwaState {
  /** The deferred install prompt, when the browser offers installation. */
  prompt: InstallPromptEvent | null;
  /** Running as the installed app (own window). */
  installed: boolean;
  /** A newer version's service worker, installed and waiting for this tab to let it take over. */
  update: ServiceWorker | null;
}

const standalone = () => typeof window !== 'undefined' && !!window.matchMedia?.('(display-mode: standalone), (display-mode: window-controls-overlay)').matches;

export const usePwa = create<PwaState>(() => ({ prompt: null, installed: standalone(), update: null }));

/** Show the browser's install dialog. Returns whether the app was installed. */
export async function installApp(): Promise<boolean> {
  const p = usePwa.getState().prompt;
  if (!p) return false;
  usePwa.setState({ prompt: null });
  await p.prompt();
  return (await p.userChoice).outcome === 'accepted';
}

/** The service worker's cache for files shared to the app (pwa/sw.js, SHARE_CACHE). */
const shareCache = () => `pdf-xploder-${import.meta.env.VITE_APP_CHANNEL ? `${import.meta.env.VITE_APP_CHANNEL}-` : ''}shared`;

/** Files shared to the installed app (share_target in the manifest), taken out of the cache the service worker put them in. */
async function takeSharedFiles(): Promise<File[]> {
  history.replaceState(null, '', location.pathname);
  if (!('caches' in window)) return [];
  const cache = await caches.open(shareCache());
  const files: File[] = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    if (res) files.push(new File([await res.blob()], decodeURIComponent(res.headers.get('x-file-name') ?? 'shared'), { type: res.headers.get('content-type') ?? '' }));
    await cache.delete(req);
  }
  return files;
}

/** How often an open tab asks whether a new version was published. */
const UPDATE_CHECK_MS = 30 * 60 * 1000;

/**
 * A new version (a new sw.js) that finished installing while an older one runs this tab
 * is offered to the user (store/appUpdate.ts) instead of taking over by itself. A tab that
 * stays open for days checks now and then, and when it is shown again.
 */
function watchForUpdates(reg: ServiceWorkerRegistration) {
  const offer = (w: ServiceWorker | null) => {
    // Without a controller this is the first install, not an update.
    if (w && navigator.serviceWorker.controller) usePwa.setState({ update: w });
  };
  const track = (w: ServiceWorker | null) => {
    if (!w) return;
    if (w.state === 'installed') return offer(w);
    w.addEventListener('statechange', () => w.state === 'installed' && offer(w));
  };
  offer(reg.waiting);
  track(reg.installing);
  reg.addEventListener('updatefound', () => track(reg.installing));
  let last = Date.now();
  const check = () => {
    if (Date.now() - last < UPDATE_CHECK_MS / 3) return;
    last = Date.now();
    reg.update().catch(() => {});
  };
  setInterval(check, UPDATE_CHECK_MS);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check());
}

/** Let the waiting new version take over (it then controls every open tab of the app). */
export function activateUpdate(w: ServiceWorker) {
  w.postMessage('skip-waiting');
}

/**
 * Hook up install prompt, service worker and file launches.
 * `onReady` fires once when the app was first cached for offline use;
 * `openFiles` receives files the operating system asked us to open.
 */
export function setupPwa(o: { onReady?: () => void; openFiles: (files: File[], handles: FileSystemFileHandle[]) => void; sharedFiles?: (files: File[]) => void }) {
  if (o.sharedFiles && new URLSearchParams(location.search).has('shared')) void takeSharedFiles().then((files) => files.length && o.sharedFiles!(files));

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    usePwa.setState({ prompt: e as InstallPromptEvent });
  });
  window.addEventListener('appinstalled', () => usePwa.setState({ prompt: null }));

  const queue = (window as unknown as { launchQueue?: { setConsumer(fn: (p: LaunchParams) => void): void } }).launchQueue;
  queue?.setConsumer(async ({ files }) => {
    if (!files?.length) return;
    const opened = await Promise.all(files.map((h) => h.getFile()));
    o.openFiles(opened, files);
  });

  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const firstInstall = !navigator.serviceWorker.controller;
  // After the page has loaded: on a first visit the service worker downloads the whole
  // app for offline use, which must not compete with the files the start page needs.
  const register = () =>
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .then((reg) => {
        watchForUpdates(reg);
        if (!firstInstall) return;
        // Tell the user once the app is fully cached and works without a connection.
        const worker = reg.installing ?? reg.waiting;
        worker?.addEventListener('statechange', () => worker.state === 'activated' && o.onReady?.());
      })
      .catch((e) => console.warn('Service worker registration failed', e));
  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', () => void register(), { once: true });
}
