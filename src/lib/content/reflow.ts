/**
 * Editing a paragraph: new text laid out in the shape of the text lines it
 * replaces (see paragraph.ts), drawn with their fonts and styles.
 */
import { IDENTITY, apply, inv, mul } from './matrix';
import { runBounds, type ContentObject, type TextRun } from './objects';
import type { FontInfo } from './fonts';
import { alignText, buildParagraph, fromFrame, wrapParagraph, type StyledChar } from './paragraph';
import { SPACE_RE, lineGeom, runMatrix } from './lineGeom';
import type { ContentEdit, FontChoice, TextWriter } from './page';

interface ParaStyle {
  obj: ContentObject;
  run: TextRun;
  /** User-space units per text-space unit along the line. */
  k: number;
  choice: FontChoice;
  /** The original font has no space glyph: spaces are left as gaps. */
  noSpace: boolean;
}

type NotoChoice = 'NotoSans' | 'NotoSans-Bold';

/**
 * Lay out new text in the paragraph that text objects form. Each character keeps the
 * style (font, size, colour, graphics state) of the character it replaces, so bold
 * words or a coloured link stay as they were; new text takes the style before it.
 * Returns the objects that draw the paragraph, or null when the objects do not form one.
 */
export async function reflowParagraph(objs: ContentObject[], e: Extract<ContentEdit, { type: 'paragraph' }>, fonts: Map<string, FontInfo>, writer: TextWriter): Promise<ContentObject[] | null> {
  const para = buildParagraph(objs.map((o, i) => lineGeom(o, fonts, i)));
  if (!para) return null;

  // Styles of the old characters: one per run.
  const styles: ParaStyle[] = [];
  const styleOf = new Map<TextRun, number>();
  const style = (obj: ContentObject, run: TextRun) => {
    let s = styleOf.get(run);
    if (s === undefined) {
      const m = runMatrix(obj, run);
      styleOf.set(run, (s = styles.length));
      // Justified text often stretches spaces with Tw: the new layout spaces words itself.
      styles.push({ obj, run: { ...run, Tw: 0 }, k: Math.hypot(m[0], m[1]), choice: 'original', noSpace: false });
    }
    return s;
  };
  const runOfChar = objs.map((o) => o.runs.flatMap((r) => [...r.text].map(() => r)));
  const oldStyles: number[] = [];
  for (const src of para.src) oldStyles.push(src ? style(objs[src.id], runOfChar[src.id][src.i]) : (oldStyles[oldStyles.length - 1] ?? -1));
  const firstStyle = oldStyles.find((s) => s >= 0) ?? style(objs[0], objs[0].runs[0]);
  for (let i = 0; i < oldStyles.length && oldStyles[i] < 0; i++) oldStyles[i] = firstStyle;

  // New characters take the style of the character they stay from, or of the one before.
  const next = [...e.text.replace(/\r\n?/g, '\n')];
  const from = alignText([...para.text], next);
  const newStyles: number[] = [];
  next.forEach((_, j) => newStyles.push(from[j] >= 0 ? oldStyles[from[j]] : j ? newStyles[j - 1] : firstStyle));

  // Each style keeps its own font if that can draw all its new characters, otherwise Noto Sans.
  const texts = styles.map(() => '');
  next.forEach((ch, j) => {
    if (ch !== '\n') texts[newStyles[j]] += ch;
  });
  const noto: Record<NotoChoice, string[]> = { NotoSans: [], 'NotoSans-Bold': [] };
  styles.forEach((st, i) => {
    const f = fonts.get(st.run.font);
    st.noSpace = !!f && !f.encode(' ');
    const needed = st.noSpace ? texts[i].replace(/[  \t]/g, '') : texts[i].replace(/[ \t]/g, ' ');
    if (f && f.encode(needed)) return;
    const choice: NotoChoice = /Bold|Black|Heavy|Semibold|Demi/i.test(f?.baseFont ?? '') ? 'NotoSans-Bold' : 'NotoSans';
    st.choice = choice;
    st.noSpace = false;
    noto[choice].push(texts[i]);
  });
  // Embed Noto Sans once for all the text that needs it.
  for (const choice of ['NotoSans', 'NotoSans-Bold'] as const) {
    if (!noto[choice].length) continue;
    const { createTextEngine } = await import('../fonts');
    writer.engines.set(choice, await createTextEngine(writer.page.doc, noto[choice], choice === 'NotoSans-Bold' ? 'bold' : 'regular'));
  }

  // Advance of each character, in user space along the line.
  const widths = new Map<string, number>();
  const charWidth = async (s: number, ch: string) => {
    const key = `${s}\u0000${ch}`;
    let w = widths.get(key);
    if (w === undefined) {
      const st = styles[s];
      if (SPACE_RE.test(ch) && st.noSpace) w = 0.25 * st.run.size * (st.run.Tz / 100) + st.run.Tc;
      else w = (await writer.runs(SPACE_RE.test(ch) ? ' ' : ch, st.run, IDENTITY, st.choice)).reduce((n, r) => n + r.advance, 0);
      w *= st.k;
      widths.set(key, w);
    }
    return w;
  };
  const chars: StyledChar[] = [];
  for (let j = 0; j < next.length; j++) chars.push({ ch: next[j], style: newStyles[j], width: next[j] === '\n' ? 0 : await charWidth(newStyles[j], next[j]) });

  const width = e.width && e.width > 0 ? e.width : para.width;
  const lines = wrapParagraph(chars, { width, firstIndent: para.firstIndent, leading: para.leading, paraGap: para.paraGap, align: e.align ?? para.align });

  // Draw each piece at its place: one text object per line and source object.
  const out: ContentObject[] = [];
  for (const line of lines) {
    let cur: ContentObject | null = null;
    for (const c of line.chunks) {
      const st = styles[c.style];
      // Without a space glyph, each word is placed on its own.
      const pieces: { text: string; u: number }[] = [];
      if (st.noSpace) {
        let u = c.u;
        let word = '';
        let wordU = u;
        for (const ch of c.text) {
          const w = await charWidth(c.style, ch);
          if (SPACE_RE.test(ch)) {
            if (word) pieces.push({ text: word, u: wordU });
            word = '';
            wordU = u + w;
          } else word += ch;
          u += w;
        }
        if (word) pieces.push({ text: word, u: wordU });
      } else pieces.push({ text: c.text.replace(/[ \t]/g, ' '), u: c.u });
      const toText = inv(mul(st.obj.state.ctm, st.obj.user));
      if (!toText) continue;
      for (const p of pieces) {
        const at = fromFrame(para.frame, p.u, line.v);
        const local = apply(toText, at.x, at.y);
        const r = st.run;
        const runs = await writer.runs(p.text, r, [r.tm[0], r.tm[1], r.tm[2], r.tm[3], local.x, local.y], st.choice);
        if (!runs.length) continue;
        if (!cur || cur.state !== st.obj.state || cur.mc !== st.obj.mc || cur.user !== st.obj.user) {
          cur = { ...st.obj, runs: [], bbox: runBounds(runs[0], st.obj.state.ctm, fonts.get(runs[0].font)) };
          out.push(cur);
        }
        for (const run of runs) {
          cur.runs.push(run);
          const b = runBounds(run, st.obj.state.ctm, fonts.get(run.font));
          const x = Math.min(cur.bbox.x, b.x);
          const y = Math.min(cur.bbox.y, b.y);
          cur.bbox = { x, y, w: Math.max(cur.bbox.x + cur.bbox.w, b.x + b.w) - x, h: Math.max(cur.bbox.y + cur.bbox.h, b.y + b.h) - y };
        }
      }
    }
  }
  return out;
}
