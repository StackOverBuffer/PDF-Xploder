import { memo, useEffect, useRef, useState } from 'react';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { pdfRectToView, viewRectToPdf, type VRect } from '../lib/geometry';
import { Box, Calendar, ImagePlus, Lock } from 'lucide-react';
import { chooseFieldImage, moveFieldWidget } from '../store/commands';
import { endSnap, snapMovedBox, snapPagePoint } from '../store/layoutAids';
import { resolveDest, type PDFDocumentProxy } from '../lib/pdfjs';
import type { FieldInfo, FieldValue } from '../lib/pdfOps';
import type { PageGeom, Rect } from '../lib/types';
import { fieldValue, fillBlockers, kindLabel, tabSequence } from '../lib/forms';
import { formatDate, fromIso, normaliseDate, parseDate, pickerFits, toIso } from '../lib/formDates';
import { useTabNumbers } from '../store/tabOrderView';
import { tf, useT } from '../lib/i18n';
import { useDialog } from './Dialogs';
import { useDocLang } from '../lib/docLang';
import { openLinkAfterAsking, safeLinkUrl } from '../lib/ask';
import { endPeek, peekLink, peekLinkOnMove } from '../lib/linkPeek';
import { buttonActs, scriptChoose, scriptCommit, scriptKeystroke, scriptPress, scriptToggle, useFormScripts } from '../store/formScriptState';

/** The subset of pdf.js annotation data used here. */
interface AnnotData {
  id: string;
  subtype: string;
  rect: [number, number, number, number];
  hidden?: boolean;
  hasAppearance?: boolean;
  backgroundColor?: Uint8ClampedArray | null;
  borderColor?: Uint8ClampedArray | null;
  borderStyle?: { width: number };
  // widgets
  fieldName?: string;
  fieldType?: 'Tx' | 'Btn' | 'Ch' | 'Sig';
  readOnly?: boolean;
  multiLine?: boolean;
  checkBox?: boolean;
  radioButton?: boolean;
  pushButton?: boolean;
  buttonValue?: string;
  exportValue?: string;
  combo?: boolean;
  multiSelect?: boolean;
  maxLen?: number;
  /** /Ff: bit 23 is DoNotSpellCheck. */
  fieldFlags?: number;
  textAlignment?: number;
  defaultAppearanceData?: { fontSize?: number };
  /** The text of a field's appearance in the file (for a formatted field, its formatted value). */
  textContent?: string[];
  // links
  url?: string;
  unsafeUrl?: string;
  dest?: unknown;
  action?: string;
}

const cache = new WeakMap<PDFDocumentProxy, Map<number, Promise<AnnotData[]>>>();

function pageAnnotations(pdf: PDFDocumentProxy, index: number): Promise<AnnotData[]> {
  let m = cache.get(pdf);
  if (!m) cache.set(pdf, (m = new Map()));
  let p = m.get(index);
  if (!p) {
    p = pdf.getPage(index + 1).then((pg) => pg.getAnnotations({ intent: 'display' }) as Promise<AnnotData[]>).catch(() => []);
    m.set(index, p);
  }
  return p;
}

/** Annotations whose content (3D models, embedded media) this viewer cannot play. */
const MEDIA_LABEL: Record<string, string> = { '3D': '3D model', RichMedia: 'Rich media' };

const css = (c: Uint8ClampedArray | null | undefined) => (c && c.length >= 3 ? `rgb(${c[0]}, ${c[1]}, ${c[2]})` : undefined);

const toRect = (r: AnnotData['rect']): Rect => ({ x: Math.min(r[0], r[2]), y: Math.min(r[1], r[3]), w: Math.abs(r[2] - r[0]), h: Math.abs(r[3] - r[1]) });

/** Where a link inside the document goes (null for a web address or an action that goes nowhere here). */
async function linkTarget(a: AnnotData): Promise<{ page: number; y?: number; x?: number } | null> {
  const s = useStore.getState();
  if (a.url ?? a.unsafeUrl) return null;
  if (a.dest !== undefined) return s.pdf ? resolveDest(s.pdf, a.dest) : null;
  const named: Record<string, number> = { FirstPage: 0, LastPage: s.pageIds.length - 1, NextPage: s.currentPage + 1, PrevPage: s.currentPage - 1 };
  const page = a.action ? named[a.action] : undefined;
  return page !== undefined && page >= 0 && page < s.pageIds.length ? { page } : null;
}

async function followLink(a: AnnotData) {
  endPeek();
  // pdf.js leaves `url` empty for addresses it does not consider safe; those are shown
  // and refused in openLinkAfterAsking rather than opened.
  const url = a.url ?? a.unsafeUrl;
  if (url) {
    return openLinkAfterAsking(url);
  }
  const r = await linkTarget(a);
  // Remembered for Back (Alt+←), like any jump.
  if (r) useStore.getState().goToPage(r.page, r.y);
}

interface Props {
  index: number;
  geom: PageGeom;
  scale: number;
}

/** Interactive overlay for form fields and links, drawn above the page canvas. */
export const WidgetLayer = memo(function WidgetLayer({ index, geom, scale }: Props) {
  const pdf = useStore((s) => s.pdf);
  const fields = useStore((s) => s.fields);
  const edits = useStore((s) => s.formValues);
  const editable = useCan('fillForms');
  const highlight = useStore((s) => s.highlightFields);
  const scripted = useFormScripts((s) => s.widgets);
  const scripts = useFormScripts((s) => s.status === 'on');
  const [items, setItems] = useState<AnnotData[]>([]);
  const t = useT();

  useEffect(() => {
    let live = true;
    // Hidden fields too: a form's scripts can show them.
    if (pdf) pageAnnotations(pdf, index).then((a) => live && setItems(a.filter((x) => (!x.hidden || x.subtype === 'Widget') && (x.subtype === 'Link' || x.subtype === 'Widget' || x.subtype in MEDIA_LABEL))));
    return () => {
      live = false;
    };
  }, [pdf, index]);

  const design = useStore((s) => s.formDesign);
  if (design) return <DesignLayer index={index} geom={geom} scale={scale} />;
  if (!items.length) return null;
  const byName = new Map(fields.map((f) => [f.name, f]));
  // Tab goes through the fields in the page's tab order (rows, columns or as listed),
  // then through the links.
  const rank = new Map(tabSequence(fields, index, (r) => pdfRectToView(geom, r)).map((s, i) => [s.id, i]));
  const ordered = items.map((a, i) => ({ a, k: rank.get(a.id) ?? rank.size + i })).sort((x, y) => x.k - y.k).map((x) => x.a);

  return (
    <div className={`widget-layer ${highlight ? 'highlight-fields' : ''}`}>
      {ordered.map((a) => {
        const v = pdfRectToView(geom, toRect(a.rect));
        const style = { left: v.left * scale, top: v.top * scale, width: v.width * scale, height: v.height * scale };
        if (a.subtype === 'Link') {
          const target = a.url ?? a.unsafeUrl;
          // Only a safe address goes into the href (a javascript: href would run on a middle click).
          const href = safeLinkUrl(target);
          return (
            <a
              key={a.id}
              className="pdf-link"
              style={style}
              href={href ?? '#'}
              // A link into the document shows a preview of its target instead of a tooltip.
              title={target}
              aria-label={target ? undefined : t('Go to destination')}
              onMouseMove={target ? undefined : (e) => peekLinkOnMove(e.currentTarget, () => linkTarget(a))}
              onFocus={target ? undefined : (e) => peekLink(e.currentTarget, () => linkTarget(a))}
              onMouseLeave={endPeek}
              onBlur={endPeek}
              onClick={(e) => {
                e.preventDefault();
                followLink(a);
              }}
            />
          );
        }
        if (a.subtype in MEDIA_LABEL) {
          // Kept in the file untouched, but not shown: say so instead of leaving an unexplained gap.
          // With an appearance (a poster image) on the canvas, only a small badge in the corner.
          return (
            <div key={a.id} className={`media-placeholder ${a.hasAppearance ? 'badge' : ''}`} style={style}>
              <div className="media-note">
                <Box size={a.hasAppearance ? 12 : 20} />
                <strong>{t(MEDIA_LABEL[a.subtype])}</strong>
                {!a.hasAppearance && <span>{t('PDF-Xploder cannot display this content. It stays in the file; open the file in Adobe Acrobat Reader to view it.')}</span>}
              </div>
            </div>
          );
        }
        const f = a.fieldName ? byName.get(a.fieldName) : undefined;
        const byScript = scripted[a.id];
        if (byScript?.hidden ?? a.hidden) return null;
        if (f && a.pushButton && f.kind !== 'image') {
          // A button with scripts (show or hide fields, reset the form, print…): clickable over its picture on the page.
          return scripts && buttonActs(a.id) ? <button key={a.id} type="button" className="widget widget-button" style={style} title={f.props.tooltip || f.name} onPointerDown={(e) => e.stopPropagation()} onClick={() => scriptPress(a.id)} /> : null;
        }
        if (f?.kind === 'signature' && !f.signed && editable && !f.readOnly) {
          // An empty signature field ("Sign here"): click to sign there, as in Acrobat.
          const at = { page: index, rect: toRect(a.rect), field: f.name };
          return <button key={a.id} type="button" className="widget widget-button" style={style} title={`${f.props.tooltip || f.name}: ${t('Click to sign here')}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => useDialog.getState().show('sign', at)} />;
        }
        if (!f || a.fieldType === 'Sig') return null;
        const readOnly = byScript?.readOnly ?? (a.readOnly && !f.props.readOnly);
        const why = [...(editable ? [] : ['the document’s security settings do not allow filling in forms']), ...fillBlockers(f), ...(readOnly ? ['it is marked read-only'] : [])];
        return <Widget key={a.id} a={a} f={f} value={fieldValue(f, edits)} disabled={why.length > 0} reason={why.length ? tf('{name}: cannot be filled in because {reasons}.', { name: f.name, reasons: why.map(t).join(` ${t('and')} `) }) : undefined} style={style} scale={scale} />;
      })}
    </div>
  );
});

function Widget({ a, f, value, disabled, reason, style, scale }: { a: AnnotData; f: FieldInfo; value: FieldValue | undefined; disabled: boolean; reason?: string; style: React.CSSProperties; scale: number }) {
  const t = useT();
  const set = (v: FieldValue, history = true) => useStore.getState().setFormValue(f.name, v, { history });
  // The value as the user types it; its formatted text (form scripts, or the file's appearance) otherwise.
  const [focused, setFocused] = useState(false);
  const before = useRef('');
  const display = useFormScripts((s) => s.display[f.name]);
  const formatted = useFormScripts((s) => s.status === 'on' && !!s.formatted[f.name]);
  const edited = useStore((s) => f.name in s.formValues);
  const shown = (v: string) => {
    if (focused) return v;
    if (display && display.value === v) return display.text;
    // Not changed since the file was opened: the text of its appearance, as formatted when it was saved.
    if (formatted && !edited && !display && a.textContent?.length) return a.textContent.join('\n');
    return v;
  };
  const textEvents = {
    onFocus: () => {
      checkpoint();
      setFocused(true);
      before.current = String(value ?? '');
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const prev = String(value ?? '');
      set(e.target.value, false);
      scriptKeystroke(f.name, a.id, prev, e.target.value, e.target);
    },
    onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setFocused(false);
      if (e.target.value !== before.current) scriptCommit(f.name, a.id, e.target.value, before.current);
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      // Enter in a one-line field commits the value (the form calculates), as in Acrobat.
      if (e.key !== 'Enter' || a.multiLine) return;
      const v = e.currentTarget.value;
      if (v !== before.current) scriptCommit(f.name, a.id, v, before.current, 2);
      before.current = v;
    },
  };
  const checkpoint = () => useStore.getState().armCheckpoint();
  const h = Number(style.height);
  // Font size 0 in the field's default appearance means "auto".
  const da = a.defaultAppearanceData?.fontSize;
  const fontSize = da ? da * scale : Math.max(8 * scale, Math.min(h * 0.65, 12 * scale));
  // The field's own background and border (/MK), which the HTML control stands in for.
  const border = a.borderStyle?.width ? css(a.borderColor) : undefined;
  const textStyle = { ...style, '--field-bg': css(a.backgroundColor), ...(border && { borderColor: border, borderWidth: a.borderStyle!.width * scale }), fontSize, textAlign: (['left', 'center', 'right'] as const)[a.textAlignment ?? 0] } as React.CSSProperties;
  const lang = useDocLang();
  // The field's own setting (Field properties › Check spelling).
  const spellCheck = !((a.fieldFlags ?? 0) & (1 << 22));
  const common = { className: 'widget', disabled, title: reason ?? f.name, onPointerDown: (e: React.PointerEvent) => e.stopPropagation() };

  if (f.kind === 'text' && f.props.dateFormat && pickerFits(f.props.dateFormat) && !a.multiLine) {
    return <DateWidget common={common} style={textStyle} lang={lang ?? ''} value={String(value ?? '')} fmt={f.props.dateFormat} set={set} checkpoint={checkpoint} disabled={disabled} scale={scale} commit={(v, prev) => scriptCommit(f.name, a.id, v, prev)} />;
  }
  if (f.kind === 'image') {
    return (
      <button type="button" className={`widget widget-image ${f.hasImage ? 'has-image' : ''}`} style={style} disabled={disabled} title={reason ?? `${f.name}: ${t(f.hasImage ? 'Click to replace the image' : 'Click to choose an image')}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => chooseFieldImage(f.name)}>
        {!f.hasImage && <ImagePlus size={Math.min(24 * scale, h * 0.6)} aria-hidden />}
      </button>
    );
  }
  if (f.kind === 'text') {
    return a.multiLine ? (
      <textarea {...common} spellCheck={spellCheck} lang={lang} style={textStyle} value={shown(String(value ?? ''))} placeholder={f.hint} maxLength={a.maxLen || undefined} {...textEvents} />
    ) : (
      <input {...common} spellCheck={spellCheck} lang={lang} style={textStyle} value={shown(String(value ?? ''))} placeholder={f.hint} maxLength={a.maxLen || undefined} {...textEvents} />
    );
  }
  if (f.kind === 'checkbox') {
    return (
      <label className="widget widget-check" style={style} title={reason ?? f.name} onPointerDown={(e) => e.stopPropagation()}>
        <input type="checkbox" disabled={disabled} checked={value === true} onChange={(e) => (set(e.target.checked), scriptToggle(a.id, e.target.checked))} />
      </label>
    );
  }
  if (f.kind === 'radio') {
    const on = a.buttonValue ?? a.exportValue ?? '';
    return (
      <label className="widget widget-check radio" style={style} title={reason ?? `${f.name}: ${on}`} onPointerDown={(e) => e.stopPropagation()}>
        <input type="radio" name={`radio-${f.name}`} disabled={disabled} checked={value === on} onChange={() => (set(on), scriptToggle(a.id, true))} />
      </label>
    );
  }
  if (f.kind === 'dropdown') {
    return (
      <select {...common} style={textStyle} value={String(value ?? '')} onChange={(e) => (set(e.target.value), scriptChoose(a.id, e.target.value))}>
        <option value="" />
        {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (f.kind === 'list') {
    return (
      <select {...common} multiple style={{ ...textStyle, fontSize: Math.min(fontSize, 12 * scale) }} value={(value as string[]) ?? []} onChange={(e) => {
          const v = Array.from(e.target.selectedOptions).map((o) => o.value);
          set(v);
          scriptChoose(a.id, v);
        }}>
        {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  return null;
}

/**
 * A date field: type the date (it is rewritten in the field's format when you leave the
 * field), or pick it from the calendar (the button, or Alt+↓).
 */
function DateWidget({ common, style, lang, value, fmt, set, checkpoint, disabled, scale, commit }: {
  common: { className: string; disabled: boolean; title: string; onPointerDown: (e: React.PointerEvent) => void };
  style: React.CSSProperties; lang: string; value: string; fmt: string; set: (v: FieldValue, history?: boolean) => void; checkpoint: () => void; disabled: boolean; scale: number;
  /** A new date was entered: the form's scripts check it and calculate. */
  commit: (value: string, before: string) => void;
}) {
  const t = useT();
  const picker = useRef<HTMLInputElement>(null);
  const before = useRef(value);
  const h = Number(style.height);
  const size = Math.min(h, 20 * scale);
  const left = Number(style.left) + Number(style.width) - size;
  const parsed = parseDate(value, fmt);
  const open = () => {
    const p = picker.current;
    if (!p) return;
    try {
      p.showPicker();
    } catch {
      p.focus();
    }
  };
  return (
    <>
      <input
        {...common}
        lang={lang}
        style={{ ...style, paddingRight: disabled ? undefined : size }}
        value={value}
        placeholder={fmt}
        title={`${common.title} (${fmt})`}
        onFocus={() => {
          checkpoint();
          before.current = value;
        }}
        onChange={(e) => set(e.target.value, false)}
        onBlur={(e) => {
          const n = normaliseDate(e.target.value, fmt);
          if (n !== e.target.value) set(n, false);
          if (n !== before.current) commit(n, before.current);
        }}
        onKeyDown={(e) => {
          if (e.altKey && e.key === 'ArrowDown') {
            e.preventDefault();
            open();
          }
        }}
      />
      {!disabled && (
        <button type="button" className="widget-date-btn" tabIndex={-1} style={{ left, top: style.top, width: size, height: h }} title={t('Choose a date')} aria-label={t('Choose a date')} onPointerDown={(e) => e.stopPropagation()} onClick={open}>
          <Calendar size={Math.max(10, size * 0.65)} aria-hidden />
        </button>
      )}
      {/* The browser's own calendar, opened by the button; it sits under the field so it opens there. */}
      <input
        ref={picker}
        type="date"
        className="widget-date-picker"
        tabIndex={-1}
        aria-hidden
        disabled={disabled}
        style={{ left: style.left, top: Number(style.top) + h, width: style.width }}
        value={parsed ? toIso(parsed) : ''}
        onChange={(e) => {
          const d = fromIso(e.target.value);
          if (!d) return;
          checkpoint();
          const n = formatDate(d, fmt);
          set(n);
          if (n !== value) commit(n, value);
        }}
      />
    </>
  );
}

type DragState = { name: string; widget: number; mode: 'move' | 'resize'; x: number; y: number; orig: VRect; dx: number; dy: number; moved: boolean };

/** Form design: every field widget on the page as a selectable, movable box. */
function DesignLayer({ index, geom, scale }: Props) {
  const fields = useStore((s) => s.fields);
  const selected = useStore((s) => s.selectedField);
  const canDesign = useCan('designForms');
  const [drag, setDrag] = useState<DragState | null>(null);
  /**
   * A field just let go: its box stays where it was dropped until the fields are read again
   * from the changed document (a new `fields` list), instead of jumping back meanwhile.
   */
  const [dropped, setDropped] = useState<{ name: string; widget: number; rect: VRect; fields: typeof fields } | null>(null);
  const t = useT();

  const boxes = fields.flatMap((f) => f.widgets.map((w, i) => ({ f, i, w })).filter(({ w }) => w.page === index));
  const showTabs = useTabNumbers((s) => s.show);
  const tabNo = showTabs ? new Map(tabSequence(fields, index, (r) => pdfRectToView(geom, r)).map((s, i) => [`${s.name}#${s.widget}`, i + 1])) : null;

  const start = (e: React.PointerEvent, name: string, widget: number, orig: VRect, mode: 'move' | 'resize', locked: boolean) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    useStore.setState({ selectedField: { name, widget }, selected: null });
    if (!canDesign || locked) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ name, widget, mode, x: e.clientX, y: e.clientY, orig, dx: 0, dy: 0, moved: false });
  };
  const move = (e: React.PointerEvent) => {
    if (!drag) return;
    let dx = (e.clientX - drag.x) / scale;
    let dy = (e.clientY - drag.y) / scale;
    const moved = drag.moved || Math.abs(dx) + Math.abs(dy) > 1;
    if (moved) {
      // Line up with guides, the grid and other fields and comments (View › Snap).
      const o = drag.orig;
      const ctx = { field: { name: drag.name, widget: drag.widget } };
      if (drag.mode === 'move') {
        const shift = snapMovedBox(index, geom, { ...o, left: o.left + dx, top: o.top + dy }, scale, e, ctx);
        dx += shift.x;
        dy += shift.y;
      } else {
        const corner = snapPagePoint(index, geom, { x: o.left + o.width + dx, y: o.top + o.height + dy }, scale, e, ctx);
        dx = corner.x - o.left - o.width;
        dy = corner.y - o.top - o.height;
      }
    }
    setDrag({ ...drag, dx, dy, moved });
  };
  const end = () => {
    endSnap();
    if (!drag) return;
    setDrag(null);
    if (!drag.moved) return;
    const v = rectAfter(drag);
    const version = useStore.getState().docVersion;
    const shown = { name: drag.name, widget: drag.widget, rect: v, fields };
    setDropped(shown);
    const clear = () => setDropped((d) => (d === shown ? null : d));
    void moveFieldWidget(drag.name, drag.widget, viewRectToPdf(geom, v)).finally(() => {
      // Not moved (refused, failed): back at once. Moved: until the fields are read again, at most a few seconds.
      if (useStore.getState().docVersion === version) clear();
      else window.setTimeout(clear, 4000);
    });
  };

  return (
    <div className="widget-layer design" onPointerMove={move} onPointerUp={end} onPointerCancel={() => (endSnap(), setDrag(null))}>
      {boxes.map(({ f, i, w }) => {
        const base = pdfRectToView(geom, w.rect);
        const live = drag && drag.name === f.name && drag.widget === i ? rectAfter(drag)
          : dropped && dropped.fields === fields && dropped.name === f.name && dropped.widget === i ? dropped.rect
          : base;
        const isSel = selected?.name === f.name;
        const locked = f.props.locked;
        return (
          <div
            key={`${f.name}#${i}`}
            className={`field-box kind-${f.kind} ${isSel ? 'selected' : ''} ${locked ? 'locked' : ''} ${f.readOnly ? 'readonly' : ''}`}
            style={{ left: live.left * scale, top: live.top * scale, width: live.width * scale, height: live.height * scale }}
            title={`${f.name} (${t(kindLabel(f))})${locked ? ` · ${t('locked')}` : ''}${f.props.readOnly ? ` · ${t('read-only')}` : ''}${f.props.required ? ` · ${t('required')}` : ''}`}
            onPointerDown={(e) => start(e, f.name, i, base, 'move', locked)}
          >
            <span className="field-label">{tabNo && <b className="tab-no" title={t('Tab order')}>{tabNo.get(`${f.name}#${i}`)}</b>}{locked && <Lock size={9} />}{f.name}{f.props.required ? ' *' : ''}</span>
            {isSel && canDesign && !locked && (
              <span className="field-handle" onPointerDown={(e) => start(e, f.name, i, base, 'resize', locked)} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function rectAfter(d: DragState): VRect {
  return d.mode === 'move'
    ? { ...d.orig, left: d.orig.left + d.dx, top: d.orig.top + d.dy }
    : { ...d.orig, width: Math.max(6, d.orig.width + d.dx), height: Math.max(6, d.orig.height + d.dy) };
}
