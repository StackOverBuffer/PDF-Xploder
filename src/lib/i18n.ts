/**
 * Interface language. English strings are the keys; other languages map them
 * to translations and fall back to English for anything missing.
 */
import { create } from 'zustand';
export type Lang = 'en' | 'de';

/** Translations, loaded on demand: English users never download the German tables. */
const TABLES: Record<Lang, Record<string, string>> = { en: {}, de: {} };
let germanLoad: Promise<void> | null = null;

/** Make a language's strings available (resolves at once for English). */
export function loadLanguage(lang: Lang): Promise<void> {
  if (lang === 'en') return Promise.resolve();
  germanLoad ??= import('../locales/de').then((m) => {
    TABLES.de = m.default;
  });
  return germanLoad;
}

function initialLang(): Lang {
  // A link can ask for a language (?lang=de): search engines index each language that way.
  const asked = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('lang') : null;
  if (asked === 'en' || asked === 'de') return asked;
  try {
    const saved = localStorage.getItem('awesome-pdf.lang');
    if (saved === 'en' || saved === 'de') return saved;
  } catch {
    /* storage unavailable */
  }
  return typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('de') ? 'de' : 'en';
}

export const useLang = create<{ lang: Lang; setLang(l: Lang): void }>()((set) => ({
  lang: initialLang(),
  setLang: (lang) => {
    try {
      localStorage.setItem('awesome-pdf.lang', lang);
    } catch {
      /* storage unavailable */
    }
    loadLanguage(lang).then(() => set({ lang }));
  },
}));

// The page's language follows the interface (screen readers, hyphenation of long German labels).
if (typeof document !== 'undefined') {
  document.documentElement.lang = useLang.getState().lang;
  useLang.subscribe((l) => (document.documentElement.lang = l.lang));
}

export function translate(lang: Lang, s: string): string {
  return TABLES[lang][s] ?? s;
}

/** Translate outside React (store messages, prompts); components should prefer useT(). */
export function tr(s: string): string {
  return translate(useLang.getState().lang, s);
}

/** Translate (outside React, like tr) and fill `{name}` placeholders: tf('Page {n}', { n: 3 }). */
export function tf(s: string, vars: Record<string, string | number>): string {
  return fill(tr(s), vars);
}

/**
 * Fill `{name}` placeholders, and settle "page(s)", "Seite(n)", "Datei(en)" by the number
 * placed before them: "1 page", "3 pages". A "(s)" with no number before it stays as it is.
 * Wording that changes more than an ending is written "[singular|plural]": "[was|were]".
 */
export function fill(s: string, vars: Record<string, string | number>): string {
  let count: number | null = null;
  return s.replace(/\{(\w+)\}|(\p{L})\((\p{Ll}{1,3})\)|\[([^|\]]*)\|([^\]]*)\]/gu, (m, k?: string, last?: string, ending?: string, one?: string, more?: string) => {
    if (k !== undefined) {
      if (!(k in vars)) return m;
      const v = vars[k];
      count = typeof v === 'number' ? v : count;
      return String(v);
    }
    // "[was|were]": singular or plural wording, by the number before it.
    if (one !== undefined) return count === 1 ? one : (more ?? '');
    if (count === null) return m;
    return count === 1 ? last! : last! + ending!;
  });
}

/** Translation function for the current interface language. */
export function useT(): (s: string) => string {
  const lang = useLang((l) => l.lang);
  return (s) => translate(lang, s);
}

/**
 * A button's tooltip: its name, its shortcut, and on a second line why it is greyed out
 * (all already translated).
 */
export function tooltip(text: string, keys?: string, why?: string | null | false): string {
  return `${text}${keys ? ` (${keyLabel(keys)})` : ''}${why ? `\n${why}` : ''}`;
}

/** German keyboards label the keys differently (Strg, Umschalt, Entf…). */
const DE_KEYS: [RegExp, string][] = [[/Ctrl/g, 'Strg'], [/Shift/g, 'Umschalt'], [/^Delete$/, 'Entf'], [/PageUp/g, 'Bild↑'], [/PageDown/g, 'Bild↓'], [/^Space$/, 'Leertaste'], [/Home \/ End/, 'Pos1 / Ende']];

/** A shortcut as written on the user's keyboard: "Ctrl+Shift+B" is "Strg+Umschalt+B" in German. */
export function keyLabel(keys: string, lang: Lang = useLang.getState().lang): string {
  return lang === 'de' ? DE_KEYS.reduce((s, [re, to]) => s.replace(re, to), keys) : keys;
}

/**
 * The locale for dates and numbers: the interface language, in the browser's regional
 * variant when it has one (en-GB, de-AT), so a German interface in an English browser
 * still shows German dates.
 */
export function uiLocale(lang: Lang = useLang.getState().lang): string {
  const nav = typeof navigator !== 'undefined' ? navigator.language : '';
  if (nav && nav.toLowerCase().startsWith(lang)) return nav;
  return lang === 'de' ? 'de-DE' : 'en-US';
}

/** A date and time as shown in lists (comments, signatures), in the interface language. */
export function formatDateTime(d: Date | string | number): string {
  return new Date(d).toLocaleString(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

/** A date as shown in lists, in the interface language. */
export function formatDate(d: Date | string | number): string {
  return new Date(d).toLocaleDateString(uiLocale());
}

/** A zoom level as shown: whole percents (one decimal below 10%), e.g. "138%". */
export function formatPercent(lang: Lang, scale: number): string {
  const v = scale * 100;
  return `${v.toLocaleString(lang === 'de' ? 'de-DE' : 'en-US', { maximumFractionDigits: v < 10 ? 1 : 0 })}%`;
}

/** Parse a typed zoom level ("150", "158,14 %", "75.5%") into a scale; null if invalid. */
export function parsePercent(text: string): number | null {
  const n = Number(text.replace('%', '').trim().replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n / 100 : null;
}
