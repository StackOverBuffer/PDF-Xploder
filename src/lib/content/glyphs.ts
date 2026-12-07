/**
 * Where each character of a text line sits: per-character advances of a run, and
 * character boxes in user space (find and replace, paragraph editing).
 */
import { mul, apply, type M } from './matrix';
import { isStr, type Operand } from './syntax';
import type { ContentObject, TextRun } from './objects';
import type { FontInfo } from './fonts';
import type { Rect } from '../types';

export /** Characters of a run with their start/end in text space, consistent with measureShow's text. */
function runChars(r: TextRun, font: FontInfo | undefined): { x0: number; x1: number }[] {
  const th = r.Tz / 100;
  const out: { x0: number; x1: number }[] = [];
  let adv = 0;
  let text = '';
  const glyphs = (s: Operand) => {
    if (!isStr(s)) return;
    const codes = font ? font.codes(s.bytes) : Array.from(s.bytes, (code) => ({ code, len: 1 }));
    for (const { code, len } of codes) {
      const w0 = font ? font.width(code) : 0.5;
      const start = adv;
      adv += (w0 * r.size + r.Tc + (len === 1 && code === 32 ? r.Tw : 0)) * th;
      const u = font ? font.unicode(code) : String.fromCharCode(code);
      // A ligature's characters share the glyph's width.
      const n = Math.max(1, u.length);
      for (let k = 0; k < u.length; k++) out.push({ x0: start + ((adv - start) * k) / n, x1: start + ((adv - start) * (k + 1)) / n });
      text += u;
    }
  };
  if (r.show.op === 'TJ') {
    for (const item of (r.show.args[0] as Operand[]) ?? []) {
      if (typeof item === 'number') {
        adv -= (item / 1000) * r.size * th;
        if (item < -180 && text && !text.endsWith(' ')) {
          text += ' ';
          out.push({ x0: adv, x1: adv });
        }
      } else glyphs(item);
    }
  } else glyphs(r.show.args[0]);
  return out;
}

export function boxOf(m: M, x0: number, y0: number, x1: number, y1: number): Rect {
  const pts = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x1, y1), apply(m, x0, y1)];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Each character of a text line (in the order of its text) with its box in user space. */
export function charBoxes(obj: ContentObject, fonts: Map<string, FontInfo>): { ch: string; box: Rect }[] {
  const out: { ch: string; box: Rect }[] = [];
  if (obj.kind !== 'text') return out;
  for (const run of obj.runs) {
    const font = fonts.get(run.font);
    const chars = runChars(run, font);
    const text = run.text; // UTF-16 units, as runChars counts them
    const mt = mul(mul(run.tm, obj.state.ctm), obj.user);
    const y0 = run.Ts + (font?.descent ?? -0.25) * run.size;
    const y1 = run.Ts + (font?.ascent ?? 0.75) * run.size;
    for (let i = 0; i < Math.min(text.length, chars.length); i++) out.push({ ch: text[i], box: boxOf(mt, chars[i].x0, y0, chars[i].x1, y1) });
  }
  return out;
}
