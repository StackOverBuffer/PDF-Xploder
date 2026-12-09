/**
 * Notices about parts that are missing while offline, kept apart from lib/offline/index.ts
 * so the start-up bundle (fonts.ts, App.tsx) does not load the OCR and spelling tables.
 */
import { tf, tr } from '../i18n';

const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

type Notice = (message: string) => void;
const listeners = new Set<Notice>();
const told = new Set<string>();

/** Hear about features that miss their files while offline (the app shows a notice). */
export function onOfflineNotice(fn: Notice): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * A Chinese/Japanese or Korean font could not be loaded (fonts.ts). Offline, say so
 * once per visit: the characters are drawn with a stand-in or as "?".
 */
export function fontUnavailable(family: 'cjk' | 'kr') {
  if (!isOffline() || told.has(family)) return;
  told.add(family);
  const lang = family === 'cjk' ? 'Chinese and Japanese' : 'Korean';
  const msg = tf('{lang} characters cannot be drawn properly: their font is not on this device and there is no internet connection. Download it in Preferences › Offline use while online.', { lang: tr(lang) });
  for (const l of listeners) l(msg);
}
