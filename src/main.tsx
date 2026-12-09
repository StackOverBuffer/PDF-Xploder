import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { loadLanguage, useLang } from './lib/i18n';
import { warmUpWorker } from './lib/worker';
import { setupPwa } from './lib/pwa';
import { openFiles } from './store/commands';
import { useStore } from './store/store';
import { loadRecent, restoreSession, startAutosave } from './store/session';
import { markFilesMissing } from './store/appUpdate';
import { CrashGuard } from './components/CrashGuard';
import { installPenInput } from './lib/penInput';

// Before anything else listens: palm rejection keeps resting hands away from every control.
installPenInput();

// German strings come in their own chunk; render once the interface language is available.
// Everything that shows a message at startup waits for it too: a toast or busy label is
// translated when it is created, so made earlier it would stay in English.
const languageReady = loadLanguage(useLang.getState().lang).catch(() => undefined);
void languageReady.then(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <CrashGuard kind="app" area="app">
        <App />
      </CrashGuard>
    </StrictMode>,
  ),
);

// A part of the app that loads on first use could not be fetched (often: a newer version
// was published while this tab was open). Offer the reload instead of a button doing nothing;
// the command or dialog that needed it says so itself (userMessage, CrashGuard).
window.addEventListener('vite:preloadError', markFilesMissing);

// The command search matches German names too: fetch them when the browser is idle,
// so the first search does not wait for them.
const idle = (window as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 3000));
idle(() => {
  void loadLanguage('de');
  warmUpWorker();
}, { timeout: 10000 });

// Reopen the last session's tabs (files handed over by the system open after them).
loadRecent();
const sessionRestored = languageReady.then(() =>
  useStore.getState().run('Restoring the last session…', async () => {
    await restoreSession();
  }),
);
// Only after the restore: an autosave of the still empty start page must not replace the stored session.
void sessionRestored.then(startAutosave);

setupPwa({
  // Files the system hands over open after the restored tabs, so they end up active.
  openFiles: (files, handles) => void sessionRestored.then(() => openFiles(files, handles)),
  // Shared from another app (phones): images become a new document, PDFs open.
  sharedFiles: (files) => void sessionRestored.then(() => import('./store/dropCommands').then((m) => m.newDocumentFromFiles(files))),
  onReady: () => useStore.getState().notify('PDF-Xploder is ready to work offline.'),
});

if (import.meta.env.DEV || import.meta.env.VITE_EXPOSE_STORE === '1') {
  // Handy for debugging and end-to-end tests (also of production bundles, built with VITE_EXPOSE_STORE=1).
  import('./store/store').then(({ useStore }) => ((window as unknown as { __store: unknown }).__store = useStore));
  // The command modules, for test scripts that start commands directly (a production
  // bundle has no /src/… modules to import).
  void Promise.all([
    import('./store/commands'), import('./store/contentActions'), import('./store/bookmarkCommands'), import('./store/extras'),
    import('./store/content'), import('./store/organizeCommands'), import('./components/TextBoxSelect'), import('./lib/ask'),
    import('./lib/security'), import('./lib/pdfjs'), import('./lib/pdfOps'), import('./lib/organize'),
  ]).then(([commands, contentActions, bookmarkCommands, extras, content, organizeCommands, textBoxSelect, ask, security, pdfjs, pdfOps, organize]) => {
    (window as unknown as { __app: unknown }).__app = { commands, contentActions, bookmarkCommands, extras, content, organizeCommands, textBoxSelect, ask, security, pdfjs, pdfOps, organize };
  });
}
