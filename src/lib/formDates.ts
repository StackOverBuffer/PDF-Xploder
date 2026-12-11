/**
 * Date fields. A PDF date field is a text field whose Format and Keystroke actions call
 * Acrobat's AFDate_FormatEx("dd.mm.yyyy") / AFDate_KeystrokeEx(...) (the standard way:
 * Acrobat, Foxit, PDF-XChange and pdf.js all read it). The value stays text in that format.
 * This module reads and writes those format strings; it does not load pdf-lib.
 */

/** Formats offered when designing a date field (any AFDate format is read and kept). */
export const DATE_FORMATS = ['dd.mm.yyyy', 'dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd', 'd. mmmm yyyy', 'mmmm d, yyyy'] as const;

/** The default for a new date field, by interface language. */
export function defaultDateFormat(lang: string): string {
  return lang === 'de' ? 'dd.mm.yyyy' : 'dd/mm/yyyy';
}

/** AFDate_Format(n): Acrobat's older numbered formats. */
const NUMBERED = ['m/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd', 'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM'];

/** The date format a field's Format (or Keystroke) script sets, or '' when it is not a date field. */
export function dateFormatOfScript(js: string): string {
  const ex = js.match(/AFDate_(?:Format|Keystroke)Ex\s*\(\s*(["'])((?:\\.|(?!\1).)*)\1\s*\)/);
  if (ex) return ex[2].replace(/\\(.)/g, '$1');
  const n = js.match(/AFDate_(?:Format|Keystroke)\s*\(\s*(\d+)\s*\)/);
  return n ? NUMBERED[Number(n[1])] ?? '' : '';
}

/** A JavaScript string literal for a script (format strings are user text). */
const jsString = (s: string) => JSON.stringify(s);
export const formatScript = (fmt: string) => `AFDate_FormatEx(${jsString(fmt)});`;
export const keystrokeScript = (fmt: string) => `AFDate_KeystrokeEx(${jsString(fmt)});`;

/** Whether a date picker fits the format: it has a day, a month and a year, and no time. */
export function pickerFits(fmt: string): boolean {
  const toks = tokens(fmt).filter((t) => t.type === 'tok').map((t) => t.v[0]);
  return toks.includes('d') && toks.includes('m') && toks.includes('y') && !toks.some((c) => 'hHMtsS'.includes(c));
}

/** Month names as AFDate writes them (English, as in Acrobat). */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** German month names, also understood when reading a typed date. */
const MONTHS_DE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

type Tok = { type: 'tok' | 'lit'; v: string };
function tokens(fmt: string): Tok[] {
  const out: Tok[] = [];
  const re = /(yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|HH|H|hh|h|MM|M|ss|s|tt|t)|\\(.)|(.)/g;
  for (const m of fmt.matchAll(re)) {
    if (m[1]) out.push({ type: 'tok', v: m[1] });
    else out.push({ type: 'lit', v: m[2] ?? m[3] });
  }
  return out;
}

export interface Ymd { y: number; m: number; d: number }

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Write a date in an AFDate format. */
export function formatDate(date: Ymd, fmt: string): string {
  return tokens(fmt)
    .map((t) => {
      if (t.type === 'lit') return t.v;
      switch (t.v) {
        case 'yyyy': return pad(date.y, 4);
        case 'yy': return pad(date.y % 100);
        case 'mmmm': return MONTHS[date.m - 1];
        case 'mmm': return MONTHS[date.m - 1].slice(0, 3);
        case 'mm': return pad(date.m);
        case 'm': return String(date.m);
        case 'dddd': return new Date(Date.UTC(date.y, date.m - 1, date.d)).toLocaleDateString('en', { weekday: 'long', timeZone: 'UTC' });
        case 'ddd': return new Date(Date.UTC(date.y, date.m - 1, date.d)).toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' });
        case 'dd': return pad(date.d);
        case 'd': return String(date.d);
        default: return '';
      }
    })
    .join('');
}

const valid = ({ y, m, d }: Ymd) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate() && y >= 1 && y <= 9999;

function monthByName(s: string): number {
  const l = s.toLowerCase().replace(/\.$/, '');
  if (l.length < 3) return 0;
  for (const names of [MONTHS, MONTHS_DE]) {
    const i = names.findIndex((n) => n.toLowerCase().startsWith(l));
    if (i >= 0) return i + 1;
  }
  return 0;
}

/**
 * Read a date written in `fmt`, leniently, as AFDate does: the numbers in the order the
 * format gives day, month and year, with any separators; two-digit years are 1950–2049.
 * An ISO date (2026-12-10) is understood whatever the format. Null when it is no date.
 */
export function parseDate(text: string, fmt: string): Ymd | null {
  const s = text.trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const r = { y: +iso[1], m: +iso[2], d: +iso[3] };
    return valid(r) ? r : null;
  }
  const order = tokens(fmt).filter((t) => t.type === 'tok' && 'ymd'.includes(t.v[0]) && !t.v.startsWith('ddd')).map((t) => t.v[0]);
  const parts = s.match(/\d+|[A-Za-zÄÖÜäöüß]+\.?/g) ?? [];
  let y: number | undefined, m: number | undefined, d: number | undefined;
  const nums: number[] = [];
  const numLen: number[] = [];
  for (const p of parts) {
    if (/^\d/.test(p)) {
      nums.push(Number(p));
      numLen.push(p.length);
    } else {
      const mm = monthByName(p);
      if (mm) m = mm;
    }
  }
  const want = order.filter((c) => !(c === 'm' && m !== undefined));
  if (nums.length < want.length) return null;
  want.forEach((c, i) => {
    let n = nums[i];
    if (c === 'y' && numLen[i] <= 2) n += n < 50 ? 2000 : 1900;
    if (c === 'y') y = n;
    else if (c === 'm') m = n;
    else d = n;
  });
  if (y === undefined || m === undefined || d === undefined) return null;
  const r = { y, m, d };
  return valid(r) ? r : null;
}

/** yyyy-mm-dd, for <input type="date">. */
export const toIso = (d: Ymd) => `${pad(d.y, 4)}-${pad(d.m)}-${pad(d.d)}`;
export function fromIso(s: string): Ymd | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
}

/** A typed date rewritten in the field's format (unchanged when it is not a date). */
export function normaliseDate(text: string, fmt: string): string {
  const d = parseDate(text, fmt);
  return d ? formatDate(d, fmt) : text;
}

/** Today in the user's time zone. */
export function today(): Ymd {
  const n = new Date();
  return { y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate() };
}
