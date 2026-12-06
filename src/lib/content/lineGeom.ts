/**
 * Baselines of text objects: where a line of text starts and ends on the page,
 * for finding and laying out paragraphs.
 */
import { apply, mul, type M } from './matrix';
import type { ContentObject, TextRun } from './objects';
import type { FontInfo } from './fonts';
import type { LineGeom } from './paragraph';

export const SPACE_RE = /[  \t]/;

/** The matrix from a run's text space to the page's user space, as displayed. */
export const runMatrix = (o: ContentObject, r: TextRun): M => mul(mul(r.tm, o.state.ctm), o.user);

/** Advance of one space in a run's text space (an estimate when the font has no space). */
function spaceAdvance(r: TextRun, font: FontInfo | undefined): number {
  const codes = font?.encode(' ');
  const w = font && codes ? font.width(codes.length === 1 ? codes[0] : (codes[0] << 8) | codes[1]) : 0.25;
  return (w * r.size + r.Tc + (codes?.length === 1 ? r.Tw : 0)) * (r.Tz / 100);
}

/** The baseline of a text object (see LineGeom), with `id` as its id. */
export function lineGeom(o: ContentObject, fonts: Map<string, FontInfo>, id: number): LineGeom {
  const r0 = o.runs[0];
  const m0 = runMatrix(o, r0);
  const origin = apply(m0, 0, 0);
  const ax = apply(m0, 1, 0);
  const len = Math.hypot(ax.x - origin.x, ax.y - origin.y) || 1;
  const dir = { x: (ax.x - origin.x) / len, y: (ax.y - origin.y) / len };
  let size = 0;
  for (const r of o.runs) {
    const m = runMatrix(o, r);
    size = Math.max(size, r.size * Math.hypot(m[2], m[3]));
  }
  // The end of the last character that is not a space.
  let end = origin;
  for (let k = o.runs.length - 1; k >= 0; k--) {
    const r = o.runs[k];
    const cps = [...r.text];
    let t = 0;
    while (t < cps.length && SPACE_RE.test(cps[cps.length - 1 - t])) t++;
    if (t === cps.length && k > 0) continue;
    const adv = t === cps.length ? 0 : r.advance - t * spaceAdvance(r, fonts.get(r.font));
    end = apply(runMatrix(o, r), adv, 0);
    break;
  }
  return { id, text: o.runs.map((r) => r.text).join(''), origin, end, dir, size };
}
