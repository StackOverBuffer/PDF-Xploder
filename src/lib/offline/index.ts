/**
 * Offline readiness of the parts that are downloaded on first use: the OCR engine and
 * its language data, the Chinese/Japanese and Korean fonts, and the spelling
 * dictionaries. The service worker keeps each of them once fetched (pwa/sw.js); this
 * module tells whether they are on this device, downloads them ahead of time
 * ("Make available offline", Preferences) and warns before a feature starts offline
 * without its files, instead of letting it fail half-way.
 */
import { tf, tr } from '../i18n';
import { coreFile, ocrPaths, OCR_LANGUAGES } from '../ocr/config';
import type { SpellLang } from '../spell/checker';
import { CDN, CDN_FONT_URLS, type Pin } from './pinned';
import { addPins, fetchPinned, IntegrityError, pinFor } from './verify';

export { IntegrityError } from './verify';

export type PackGroup = 'ocr' | 'fonts' | 'spelling';

export interface PackFile extends Pin {
  url: string;
}

export interface Pack {
  id: string;
  group: PackGroup;
  /** English key, translated when shown. */
  label: string;
  files: PackFile[];
}

/** The service worker's caches for these files (pwa/sw.js: CDN_CACHE, DICT_CACHE). */
const CDN_CACHE = 'pdf-xploder-cdn';
const APP_FILES_CACHE = 'pdf-xploder-dictionaries';
const cacheFor = (url: string) => (url.startsWith(CDN) ? CDN_CACHE : APP_FILES_CACHE);

const SPELL_LABELS: Record<SpellLang, string> = { 'en-US': 'English (US)', 'en-GB': 'English (UK)', de: 'German' };

/** Pinned files are listed with their pin; unpinned ones (self-hosted paths) with size 0. */
const file = (url: string): PackFile => ({ url, ...(pinFor(url) ?? { sha256: '', size: 0 }) });

let spellFiles: Promise<Partial<Record<SpellLang, PackFile[]>>> | null = null;

/**
 * The spelling files of this build (the spell checker's worker and each dictionary),
 * listed with their hashes in offline.json by the build (vite.config.ts). The dev
 * server has no such list: there spelling is not offered for offline use.
 */
function loadSpellFiles(): Promise<Partial<Record<SpellLang, PackFile[]>>> {
  spellFiles ??= (async () => {
    if (typeof location === 'undefined') return {};
    const base = new URL(import.meta.env.BASE_URL ?? '/', location.href);
    const res = await fetch(new URL('offline.json', base));
    if (!res.ok) return {};
    const list = (await res.json()) as { spelling?: Record<string, (Pin & { path: string })[]> };
    const out: Partial<Record<SpellLang, PackFile[]>> = {};
    for (const [lang, files] of Object.entries(list.spelling ?? {})) {
      const abs = files.map((f) => ({ url: new URL(f.path, base).href, sha256: f.sha256, size: f.size }));
      addPins(Object.fromEntries(abs.map((f) => [f.url, { sha256: f.sha256, size: f.size }])));
      out[lang as SpellLang] = abs;
    }
    return out;
  })().catch(() => ({}));
  return spellFiles;
}

/** Make sure the build's spelling pins are known before a spelling file is checked. */
export const loadPins = () => loadSpellFiles().then(() => undefined);

export const ocrEnginePack = (): Pack => ({ id: 'ocr-engine', group: 'ocr', label: 'OCR engine', files: [file(ocrPaths().workerUrl), file(coreFile())] });

export const ocrLangPack = (code: string): Pack => ({
  id: `ocr-${code}`,
  group: 'ocr',
  label: OCR_LANGUAGES.find((l) => l.code === code)?.label ?? code,
  files: [file(ocrPaths().langUrl(code))],
});

/** Everything OCR in `langs` needs. */
export const ocrPacks = (langs: string[]): Pack[] => [ocrEnginePack(), ...langs.map(ocrLangPack)];

export const FONT_PACKS: Pack[] = [
  { id: 'font-cjk', group: 'fonts', label: 'Chinese and Japanese', files: [file(CDN_FONT_URLS.cjk), file(CDN_FONT_URLS.cjkBold)] },
  { id: 'font-kr', group: 'fonts', label: 'Korean', files: [file(CDN_FONT_URLS.kr), file(CDN_FONT_URLS.krBold)] },
];

/** The spelling dictionary for `lang` (with the checker itself), or null where the build lists none. */
export async function spellPack(lang: SpellLang): Promise<Pack | null> {
  const files = (await loadSpellFiles())[lang];
  return files?.length ? { id: `spell-${lang}`, group: 'spelling', label: SPELL_LABELS[lang], files } : null;
}

/** Every part that can be made available offline, in the order Preferences lists them. */
export async function allPacks(): Promise<Pack[]> {
  const spell = await Promise.all((Object.keys(SPELL_LABELS) as SpellLang[]).map(spellPack));
  return [...ocrPacks(OCR_LANGUAGES.map((l) => l.code)), ...FONT_PACKS, ...spell.filter((p): p is Pack => !!p)];
}

export const packSize = (p: Pack) => p.files.reduce((s, f) => s + f.size, 0);

/** "850 KB", "12.3 MB". */
export const sizeLabel = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

const hasCaches = () => typeof caches !== 'undefined';

/** Whether the browser is known to have no connection (navigator.onLine is only reliable when false). */
export const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/**
 * Whether files kept here are used when offline: the service worker serves them, so it
 * must control this page (not the case in the dev server or before the first install).
 */
export const offlineSupported = () => hasCaches() && typeof navigator !== 'undefined' && !!navigator.serviceWorker?.controller;

/** The files of `pack` that are not on this device. */
export async function missingFiles(pack: Pack): Promise<PackFile[]> {
  if (!hasCaches()) return pack.files;
  const found = await Promise.all(pack.files.map((f) => caches.match(f.url).then((r) => !!r, () => false)));
  return pack.files.filter((_, i) => !found[i]);
}

export const isAvailable = async (pack: Pack) => (await missingFiles(pack)).length === 0;

/**
 * Download what `packs` still lack, check each file against its pinned hash and keep
 * it for offline use. `onProgress` gets the bytes done and the total.
 */
export async function makeAvailable(packs: Pack[], onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  const todo = (await Promise.all(packs.map(missingFiles))).flat().filter((f, i, all) => all.findIndex((g) => g.url === f.url) === i);
  const total = todo.reduce((s, f) => s + f.size, 0);
  let done = 0;
  onProgress?.(0, total);
  for (const f of todo) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let response: Response;
    try {
      ({ response } = await fetchPinned(f.url, f.sha256 ? f : undefined, signal));
    } catch (e) {
      if (e instanceof IntegrityError) throw new Error(tf('A download did not match its expected checksum and was discarded: {file}', { file: f.url.split('/').pop() ?? f.url }));
      throw e;
    }
    // The service worker keeps it too when it controls the page; putting it here also covers the first visit.
    await (await caches.open(cacheFor(f.url))).put(f.url, response);
    done += f.size;
    onProgress?.(done, total);
  }
}

/**
 * When the device is offline: the packs of `packs` that are not on it (the feature
 * would fail once it gets to them). Online, or where this cannot be told, nothing.
 */
export async function blockedOffline(packs: (Pack | null)[]): Promise<Pack[]> {
  if (!isOffline() || !hasCaches()) return [];
  const list = packs.filter((p): p is Pack => !!p);
  const missing = await Promise.all(list.map(missingFiles));
  return list.filter((_, i) => missing[i].length > 0);
}

const names = (packs: Pack[]) => packs.map((p) => tr(p.label)).join(', ');
const missingSize = (packs: Pack[]) => sizeLabel(packs.reduce((s, p) => s + packSize(p), 0));

/** Why OCR cannot start offline, or null when it can. */
export async function ocrOfflineProblem(langs: string[]): Promise<string | null> {
  const blocked = await blockedOffline(ocrPacks(langs));
  if (!blocked.length) return null;
  return tf('Text recognition needs files that are not on this device yet ({files}, {size}), and there is no internet connection to download them. Connect to the internet and try again. To use OCR without a connection, download them beforehand in Preferences › Offline use.', { files: names(blocked), size: missingSize(blocked) });
}

/** Why the spell check cannot start offline, or null when it can. */
export async function spellOfflineProblem(lang: SpellLang): Promise<string | null> {
  const blocked = await blockedOffline([await spellPack(lang)]);
  if (!blocked.length) return null;
  return tf('The {lang} dictionary is not on this device yet, and there is no internet connection to download it. Connect to the internet and try again, or download it beforehand in Preferences › Offline use.', { lang: tr(SPELL_LABELS[lang]) });
}

export { fontUnavailable, onOfflineNotice } from './notice';
