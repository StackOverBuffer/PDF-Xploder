/**
 * The paragraph editor of the Edit Objects tool (see ParagraphEditor below).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlignCenter, AlignJustify, AlignLeft, AlignRight, Check } from 'lucide-react';
import { useDocLang } from '../lib/docLang';
import { useStore } from '../store/store';
import { applyContentEdits } from '../store/content';
import { textLines } from '../store/paragraphCommands';
import { buildParagraph, type Align } from '../lib/content/paragraph';
import { tooltip, tr } from '../lib/i18n';
import { pdfRectToView, pdfToView, type VRect } from '../lib/geometry';
import type { ObjectInfo } from '../lib/content/page';
import type { PageGeom } from '../lib/types';

/** A CSS font family close to a PDF font, for the editor's preview. */
const cssFamily = (name = '') =>
  /Courier|Mono|Consol/i.test(name) ? "'Courier New', Courier, monospace"
  : /Times|Serif|Roman|Georgia|Garamond|Minion|Cambria|Palatino|Book/i.test(name) && !/Sans/i.test(name) ? "'Times New Roman', Times, serif"
  : "Helvetica, Arial, 'Noto Sans', sans-serif";

const ALIGNS: { align: Align; label: string; icon: React.ReactNode }[] = [
  { align: 'left', label: 'Align left', icon: <AlignLeft size={14} /> },
  { align: 'center', label: 'Align centre', icon: <AlignCenter size={14} /> },
  { align: 'right', label: 'Align right', icon: <AlignRight size={14} /> },
  { align: 'justify', label: 'Justify', icon: <AlignJustify size={14} /> },
];

/**
 * Edit several lines of text as one paragraph. The box has the paragraph's width and
 * line spacing, so the text wraps as you type much as it will on the page; on Apply
 * the page's own fonts lay it out again. Drag the box's right edge to change the width.
 */
export default function ParagraphEditor({ index, geom, scale: S, objects, ids }: { index: number; geom: PageGeom; scale: number; objects: ObjectInfo[]; ids: number[] }) {
  const chosen = useMemo(() => objects.filter((o) => ids.includes(o.id)), [objects, ids]);
  const para = useMemo(() => buildParagraph(textLines(chosen)), [chosen]);
  const [value, setValue] = useState(para?.text ?? '');
  const [align, setAlign] = useState<Align>(para?.align ?? 'left');
  const ref = useRef<HTMLTextAreaElement>(null);
  const lang = useDocLang();
  const done = useRef(false);
  useEffect(() => {
    if (!para) useStore.setState({ contentEditing: null });
    ref.current?.focus();
  }, [para]);
  // Grow with the text.
  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, [value, align, S]);
  if (!para) return null;

  const PAD = 2;
  const BORDER = 1;
  const o = pdfToView(geom, para.frame.origin);
  const d = pdfToView(geom, { x: para.frame.origin.x + para.frame.dir.x, y: para.frame.origin.y + para.frame.dir.y });
  // Text running left to right on screen: the box sits on the paragraph's lines; otherwise over its bounds.
  const across = Math.abs(d.y - o.y) < 0.02 && d.x > o.x;
  const size = para.size;
  const box: VRect = across
    ? { left: o.x, top: o.y - ((para.leading - size) / 2 + 0.8 * size), width: para.width, height: para.leading * para.lines }
    : (() => {
        const rs = chosen.map((c) => pdfRectToView(geom, c.bbox));
        const left = Math.min(...rs.map((r) => r.left));
        const top = Math.min(...rs.map((r) => r.top));
        return { left, top, width: Math.max(...rs.map((r) => r.left + r.width)) - left, height: Math.max(...rs.map((r) => r.top + r.height)) - top };
      })();
  const first = chosen.find((c) => c.id === para.ids[0]) ?? chosen[0];

  const close = () => {
    done.current = true;
    useStore.setState({ contentEditing: null });
  };
  const commit = () => {
    if (done.current) return;
    const ta = ref.current;
    const w = across && ta ? (ta.offsetWidth - 2 * (PAD + BORDER)) / S : undefined;
    const width = w !== undefined && Math.abs(w - para.width) > 1 ? w : undefined;
    close();
    if (value === para.text && align === para.align && width === undefined) return;
    applyContentEdits(index, [{ type: 'paragraph', ids, text: value, width, align: align !== para.align ? align : undefined }]);
  };
  const keep = (e: React.PointerEvent) => {
    // Keep the focus (and the editor) while using the bar.
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <>
      <div className="content-para-bar" style={{ left: box.left * S - PAD, top: box.top * S - PAD - 30 }} onPointerDown={keep}>
        {ALIGNS.map((a) => (
          <button key={a.align} type="button" title={tr(a.label)} aria-label={tr(a.label)} className={align === a.align ? 'active' : undefined} aria-pressed={align === a.align} onClick={() => setAlign(a.align)}>
            {a.icon}
          </button>
        ))}
        <button type="button" title={tooltip(tr('Apply'), 'Ctrl+Enter')} aria-label={tr('Apply')} onClick={commit}>
          <Check size={14} />
        </button>
      </div>
      <textarea
        ref={ref}
        className={`content-text-editor content-para-editor${across ? ' resizable' : ''}`}
        value={value}
        spellCheck
        lang={lang}
        aria-label={tr('Edit Paragraph')}
        style={{
          left: box.left * S - PAD - BORDER,
          top: box.top * S - PAD - BORDER,
          width: box.width * S + 2 * (PAD + BORDER),
          minHeight: box.height * S + 2 * (PAD + BORDER),
          padding: PAD,
          fontSize: size * S,
          lineHeight: `${para.leading * S}px`,
          textIndent: para.firstIndent * S,
          textAlign: align,
          fontFamily: cssFamily(first?.fontName),
          fontWeight: /Bold|Black|Heavy/i.test(first?.fontName ?? '') ? 700 : 400,
          color: first?.fill ?? '#000000',
        }}
        onChange={(e) => setValue(e.target.value)}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commit();
          }
          if (e.key === 'Escape') close();
        }}
        onBlur={commit}
      />
    </>
  );
}
