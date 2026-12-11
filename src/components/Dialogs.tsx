import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { userMessage } from '../lib/errors';
import { create } from 'zustand';
import { X } from 'lucide-react';
import { isDefaultAuthor, uid, useStore } from '../store/store';
import { useCan } from '../store/permissions';
import * as cmd from '../store/commands';
import { getMetadata, type Metadata } from '../lib/pdfOps';
import { fixAccessibility, runAccessibilityCheck, saveInitials, summarizeComments } from '../store/extras';
import type { CheckResult } from '../lib/accessibility';
import { keyLabel, tf, useLang, useT } from '../lib/i18n';
import { pickFile } from '../lib/download';
import type { SignPlacement } from './SecurityDialogs';
import type { Annotation } from '../lib/types';
import type { OrganizeDialogName } from './OrganizeDialogs';
import type { BookmarkDialogName } from './BookmarkDialogs';
import '../signatureFonts.css';
import { placeCustomStamp } from '../store/contentActions';
import { CrashGuard } from './CrashGuard';
import { initialFocus, isField, trapTab } from '../lib/dialogFocus';
import { focusReturnTarget } from './Menu';
import { fingerMayDraw } from '../lib/penInput';

// The bigger dialogs load the first time they are opened, not with the app.
const BarcodesDialog = lazy(() => import('./ContentDialogs').then((m) => ({ default: m.BarcodesDialog })));
const RecompressDialog = lazy(() => import('./ContentDialogs').then((m) => ({ default: m.RecompressDialog })));
const PermissionsDialog = lazy(() => import('./SecurityDialogs').then((m) => ({ default: m.PermissionsDialog })));
const SecurityDialog = lazy(() => import('./SecurityDialogs').then((m) => ({ default: m.SecurityDialog })));
const SignDialog = lazy(() => import('./SecurityDialogs').then((m) => ({ default: m.SignDialog })));
const OrganizeDialog = lazy(() => import('./OrganizeDialogs').then((m) => ({ default: m.OrganizeDialog })));
const BookmarkDialog = lazy(() => import('./BookmarkDialogs').then((m) => ({ default: m.BookmarkDialog })));
const OcrDialog = lazy(() => import('./OcrDialog').then((m) => ({ default: m.OcrDialog })));
const ScaleDialog = lazy(() => import('./MeasureDialogs').then((m) => ({ default: m.ScaleDialog })));
const HiddenContentDialog = lazy(() => import('./HiddenContentDialog').then((m) => ({ default: m.HiddenContentDialog })));
const CalibrateDialog = lazy(() => import('./MeasureDialogs').then((m) => ({ default: m.CalibrateDialog })));
const ImageUrlDialog = lazy(() => import('./ImageUrlDialog').then((m) => ({ default: m.ImageUrlDialog })));
const OpenUrlDialog = lazy(() => import('./OpenUrlDialog').then((m) => ({ default: m.OpenUrlDialog })));
const BarcodeDialog = lazy(() => import('./BarcodeDialog').then((m) => ({ default: m.BarcodeDialog })));
const OptimizeDialog = lazy(() => import('./OptimizeDialog').then((m) => ({ default: m.OptimizeDialog })));
const RepairDialog = lazy(() => import('./RepairDialog').then((m) => ({ default: m.RepairDialog })));
const FontsTab = lazy(() => import('./PropertiesTabs').then((m) => ({ default: m.FontsTab })));
const SecurityTab = lazy(() => import('./PropertiesTabs').then((m) => ({ default: m.SecurityTab })));
const SanitizeDialog = lazy(() => import('./SanitizeDialog').then((m) => ({ default: m.SanitizeDialog })));
const PdfADialog = lazy(() => import('./PdfADialog').then((m) => ({ default: m.PdfADialog })));
const PrintDialog = lazy(() => import('./PrintDialog').then((m) => ({ default: m.PrintDialog })));
const BatchDialog = lazy(() => import('./BatchDialog').then((m) => ({ default: m.BatchDialog })));
const ExportImageDialog = lazy(() => import('./ExportImageDialog').then((m) => ({ default: m.ExportImageDialog })));
const ScanCleanupDialog = lazy(() => import('./ScanCleanupDialog').then((m) => ({ default: m.ScanCleanupDialog })));
const StraightenDialog = lazy(() => import('./StraightenDialog').then((m) => ({ default: m.StraightenDialog })));
const CompareDialog = lazy(() => import('./CompareDialog').then((m) => ({ default: m.CompareDialog })));
const PrefsDialog = lazy(() => import('./PrefsDialog').then((m) => ({ default: m.PrefsDialog })));
const StatisticsDialog = lazy(() => import('./StatisticsDialog').then((m) => ({ default: m.StatisticsDialog })));
const ExportTextDialog = lazy(() => import('./StatisticsDialog').then((m) => ({ default: m.ExportTextDialog })));
const TextLinksDialog = lazy(() => import('./TextLinksDialog').then((m) => ({ default: m.TextLinksDialog })));
const TurnPagesDialog = lazy(() => import('./TurnPagesDialog').then((m) => ({ default: m.TurnPagesDialog })));

export type DialogName = 'metadata' | 'signature' | 'shortcuts' | 'goto' | 'security' | 'permissions' | 'sign' | 'accessibility' | 'recompress' | 'optimize' | 'repair' | 'sanitize' | 'hiddenContent' | 'pdfa' | 'barcodes' | 'ocr' | 'print' | 'measureScale' | 'calibrate' | 'insertBarcode' | 'imageUrl' | 'openUrl' | 'preferences' | 'commentSummary' | 'exportImage' | 'batch' | 'scanCleanup' | 'straighten' | 'compare' | 'statistics' | 'exportText' | 'textLinks' | 'turnPages' | OrganizeDialogName | BookmarkDialogName;

/**
 * What had focus when a dialog was asked for: a dialog that loads first (lazy) renders after
 * the menu that opened it has closed, so it cannot see that any more.
 */
let requestedFrom: HTMLElement | null = null;

export const useDialog = create<{ open: DialogName | null; payload: unknown; show(d: DialogName, payload?: unknown): void; close(): void }>()((set) => ({
  open: null,
  payload: undefined,
  show: (open, payload) => {
    requestedFrom = typeof document === 'undefined' ? null : focusReturnTarget(document.activeElement);
    set({ open, payload });
  },
  close: () => set({ open: null, payload: undefined }),
}));

// Dialogs work on the active document: close them when another tab becomes active.
useStore.subscribe((s, prev) => {
  if (s.activeTab !== prev.activeTab && useDialog.getState().open) useDialog.getState().close();
});

/** Inputs where Enter means "do it" (not text areas, buttons, check boxes or pickers). */
const ENTER_SUBMITS = new Set(['text', 'number', 'password', 'search', 'email', 'url', 'tel', 'date', 'time']);

/**
 * A dialog. Esc closes it (only the topmost one, when another dialog opens over it), and
 * Enter in a single-line field presses the footer's primary button, as in desktop dialogs.
 * Opening it focuses its first field (unless a field asks for autoFocus), Tab and
 * Shift+Tab stay inside it, and closing it gives focus back to what opened it.
 * A click beside it closes it only until the user has changed something in it (typed,
 * picked an option or drawn): from then on the click only flashes the dialog, so the
 * work is not lost by accident; Cancel, Esc and the close button still close it.
 */
export function Modal({ title, children, onClose, footer, wide, className = '' }: { title: string; children: ReactNode; onClose: () => void; footer?: ReactNode; wide?: boolean; className?: string }) {
  const t = useT();
  const self = useRef<HTMLDivElement>(null);
  // What had focus before the dialog opened: read while rendering, before autoFocus moves it.
  const [opener] = useState(() => {
    const active = document.activeElement;
    return active && active !== document.body ? focusReturnTarget(active) : requestedFrom;
  });
  useEffect(() => {
    const dialog = self.current;
    if (!dialog) return;
    let watch: MutationObserver | undefined;
    if (!dialog.contains(document.activeElement)) {
      const first = initialFocus(dialog) ?? dialog;
      first.focus({ preventScroll: true });
      // Dialogs that load their fields (Document properties) focus the first one once it
      // appears, unless the user has moved focus in the meantime.
      if (!isField(first)) {
        watch = new MutationObserver(() => {
          if (document.activeElement !== first) return watch?.disconnect();
          const next = initialFocus(dialog);
          if (next && next !== first && (isField(next) || first === dialog)) {
            if (isField(next)) watch?.disconnect();
            next.focus({ preventScroll: true });
          }
        });
        watch.observe(dialog, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
      }
    }
    return () => {
      watch?.disconnect();
      // Give focus back unless something else (such as another dialog) has taken it.
      const active = document.activeElement;
      if (opener?.isConnected && (!active || active === document.body || dialog.contains(active))) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.key !== 'Tab') return;
      const open = document.querySelectorAll('.modal');
      const dialog = self.current;
      if (!dialog || open[open.length - 1] !== dialog) return;
      if (e.key === 'Escape') return onClose();
      // A menu opened from the dialog handles its own keys.
      if (!e.defaultPrevented && !(document.activeElement as Element | null)?.closest('.rmenu')) trapTab(dialog, e);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // Whether the user has changed anything in the dialog. Events from portals opened from
  // it (such as a menu) reach it through React too.
  const edited = useRef(false);
  const markEdited = () => { edited.current = true; };
  const nudgeTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(nudgeTimer.current), []);
  const onBackdrop = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (!edited.current) return onClose();
    // Keep the dialog and show that it is still waiting for an answer.
    const dialog = self.current;
    if (!dialog) return;
    e.preventDefault();
    dialog.classList.remove('nudge');
    void dialog.offsetWidth; // restart the animation
    dialog.classList.add('nudge');
    clearTimeout(nudgeTimer.current);
    nudgeTimer.current = setTimeout(() => dialog.classList.remove('nudge'), 400);
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || e.defaultPrevented || e.nativeEvent.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || !ENTER_SUBMITS.has(el.type)) return;
    const primary = e.currentTarget.querySelector<HTMLButtonElement>('.modal-foot button.primary');
    if (!primary || primary.disabled) return;
    e.preventDefault();
    primary.click();
  };
  return (
    <div className="modal-backdrop" onMouseDown={onBackdrop}>
      <div
        ref={self}
        className={`modal ${wide ? 'wide' : ''} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onInput={markEdited}
        onChange={markEdited}
        // Drawing (a signature, for example) counts as a change too.
        onPointerDown={(e) => { if (e.target instanceof Element && e.target.closest('canvas')) markEdited(); }}
      >
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')} title={t('Close')}><X size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

/**
 * The standard footer: Cancel on the left, the action on the right. The action closes the
 * dialog first and then runs. Name the action with a verb ("Delete", "Apply"), not "OK".
 */
export function DialogButtons({ close, ok, label = 'OK', disabled, why }: { close: () => void; ok: () => void; label?: string; disabled?: boolean; /** Why the action is greyed out (English key), as its tooltip. */ why?: string }) {
  const t = useT();
  return (
    <>
      <button onClick={close}>{t('Cancel')}</button>
      <button className="primary" disabled={disabled} title={disabled && why ? t(why) : undefined} onClick={() => { close(); ok(); }}>{t(label)}</button>
    </>
  );
}

/**
 * The standard check box: box first, then its text. `indent` (the default) puts it under the
 * fields of a dialog whose rows have labels; leave it out in dialogs that are only a list of options.
 */
export function CheckRow({ checked, onChange, children, indent = true, disabled, title }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; indent?: boolean; disabled?: boolean; title?: string }) {
  return (
    <label className="row check" title={title}>
      {indent && <span />}
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

/** Parse "1-3, 5" (1-based) into 0-based indices. */
export function parseRange(text: string, count: number): number[] {
  const out = new Set<number>();
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)\s*(?:-\s*(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= count) out.add(i - 1);
  }
  return [...out].sort((x, y) => x - y);
}

function MetadataDialog({ close }: { close: () => void }) {
  const [m, setM] = useState<Metadata | null>(null);
  const name = useStore((s) => s.fileName);
  const pages = useStore((s) => s.pageIds.length);
  const size = useStore((s) => s.bytes?.length ?? 0);
  useEffect(() => {
    const b = useStore.getState().bytes;
    if (b) getMetadata(b).then(setM).catch(() => setM({ title: '', author: '', subject: '', keywords: '', creator: '', producer: '' }));
  }, []);
  const editable = useCan('modify');
  const t = useT();
  const lang = useLang((l) => l.lang);
  const [tab, setTab] = useState<'description' | 'fonts' | 'security'>('description');
  return (
    <Modal title={t('Document properties')} onClose={close} footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!m || !editable} onClick={() => { close(); cmd.setMetadata(m!); }}>{t('Save')}</button></>}>
      <div className="tabs">
        {(['description', 'fonts', 'security'] as const).map((k) => <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{t(k[0].toUpperCase() + k.slice(1))}</button>)}
      </div>
      <p className="muted small">{name} · {tf('{n} page(s)', { n: pages })} · {(size / 1024).toLocaleString(lang === 'de' ? 'de-DE' : 'en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB</p>
      {tab === 'description' && (!m ? <p>{t('Loading…')}</p> : (Object.keys(m) as (keyof Metadata)[]).map((k) => (
        <label className="row" key={k}><span>{t(k[0].toUpperCase() + k.slice(1))}</span><input value={m[k]} onChange={(e) => setM({ ...m, [k]: e.target.value })} /></label>
      )))}
      {tab !== 'description' && <Suspense fallback={<p>{t('Loading…')}</p>}>{tab === 'fonts' ? <FontsTab /> : <SecurityTab />}</Suspense>}
    </Modal>
  );
}

function CommentSummaryDialog({ close }: { close: () => void }) {
  const t = useT();
  const [replies, setReplies] = useState(true);
  return (
    <Modal title={t('Summarize comments')} onClose={close} footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" onClick={() => { close(); summarizeComments({ includeReplies: replies }); }}>{t('Summarize')}</button></>}>
      <CheckRow indent={false} checked={replies} onChange={setReplies}>{t('Include replies')}</CheckRow>
    </Modal>
  );
}

function GotoDialog({ close }: { close: () => void }) {
  const count = useStore((s) => s.pageIds.length);
  const [v, setV] = useState(String(useStore.getState().currentPage + 1));
  const t = useT();
  const go = () => {
    close();
    useStore.getState().goToPage(Number(v) - 1);
  };
  return (
    <Modal title={t('Go to page')} onClose={close} footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" onClick={go}>{t('Go')}</button></>}>
      <label className="row"><span>{tf('Page (1–{count})', { count })}</span><input autoFocus type="number" min={1} max={count} value={v} onChange={(e) => setV(e.target.value)} /></label>
    </Modal>
  );
}

/** Bundled handwriting fonts (signatureFonts.css): the same choice on every system, also offline. */
const SIG_FONTS = ["'Dancing Script', cursive", "'Great Vibes', cursive", "'Caveat', cursive", "'Allura', cursive"];

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function SignatureDialog({ close }: { close: () => void }) {
  const [mode, setMode] = useState<'draw' | 'type' | 'upload'>('draw');
  const [typed, setTyped] = useState(isDefaultAuthor(useStore.getState().author) ? '' : useStore.getState().author);
  const [font, setFont] = useState(SIG_FONTS[0]);
  const [color, setColor] = useState('#0d47a1');
  const [upload, setUpload] = useState<string | null>(null);
  /**
   * Keep the cropped image for the Initials tool. Off unless asked for: a full signature
   * would otherwise replace the saved initials, and it stays in the browser's storage.
   */
  const [keepInitials, setKeepInitials] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  /** The box the strokes cover, kept while drawing (canvas pixels). */
  const inkBox = useRef<Box | null>(null);
  const [hasInk, setHasInk] = useState(false);
  const t = useT();

  const ctx = () => {
    const c = canvas.current!.getContext('2d')!;
    c.lineWidth = 2.5;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.strokeStyle = color;
    return c;
  };
  const pos = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return [((e.clientX - r.left) * canvas.current!.width) / r.width, ((e.clientY - r.top) * canvas.current!.height) / r.height] as const;
  };

  const grow = (x: number, y: number) => {
    const b = inkBox.current;
    inkBox.current = b ? { x0: Math.min(b.x0, x), y0: Math.min(b.y0, y), x1: Math.max(b.x1, x), y1: Math.max(b.y1, y) } : { x0: x, y0: y, x1: x, y1: y };
  };

  /**
   * Crop a canvas to `box` (plus a margin) and return a PNG data URL. The box comes from
   * the strokes or the measured text, not from reading pixels back: Firefox's
   * fingerprinting protection alters what a page reads from a canvas.
   */
  const cropped = (c: HTMLCanvasElement, box: Box | null) => {
    if (!box) return null;
    const pad = 6;
    const x0 = Math.max(0, Math.floor(box.x0 - pad));
    const y0 = Math.max(0, Math.floor(box.y0 - pad));
    const x1 = Math.min(c.width, Math.ceil(box.x1 + pad));
    const y1 = Math.min(c.height, Math.ceil(box.y1 + pad));
    if (x1 <= x0 || y1 <= y0) return null;
    const out = document.createElement('canvas');
    out.width = x1 - x0;
    out.height = y1 - y0;
    out.getContext('2d')!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
    return { src: out.toDataURL('image/png'), width: out.width, height: out.height };
  };

  const place = async () => {
    try {
      let img: { src: string; width: number; height: number } | null = null;
      if (mode === 'draw' && canvas.current) {
        const b = inkBox.current;
        // Half the line width around the stroke centres.
        img = cropped(canvas.current, b && { x0: b.x0 - 2, y0: b.y0 - 2, x1: b.x1 + 2, y1: b.y1 + 2 });
      }
      if (mode === 'type' && typed.trim()) {
        // The canvas does not wait for a web font: load it first.
        await document.fonts.load(`110px ${font}`, typed).catch(() => undefined);
        const c = document.createElement('canvas');
        const g = c.getContext('2d')!;
        g.font = `110px ${font}`;
        const m = g.measureText(typed);
        // Room for swashes that reach beyond the advance width.
        const left = Math.max(m.actualBoundingBoxLeft, 0) + 20;
        c.width = Math.ceil(left + Math.max(m.actualBoundingBoxRight, m.width) + 20);
        c.height = Math.ceil(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent + 40);
        const baseline = m.actualBoundingBoxAscent + 20;
        g.font = `110px ${font}`;
        g.fillStyle = color;
        g.fillText(typed, left, baseline);
        img = cropped(c, { x0: left - m.actualBoundingBoxLeft, y0: baseline - m.actualBoundingBoxAscent, x1: left + Math.max(m.actualBoundingBoxRight, m.width), y1: baseline + m.actualBoundingBoxDescent });
      }
      if (mode === 'upload' && upload) img = await cmd.normaliseImage(upload);
      if (!img) return useStore.getState().notify(t(mode === 'type' ? 'Type your name first.' : mode === 'draw' ? 'Draw your signature first.' : 'Choose an image first.'), 'error');
      // The cropped image, as measured here, kept for the Initials tool.
      if (keepInitials) saveInitials(img);
      close();
      // About 1/4 of the canvas pixels (a typed name is ~150 pt wide), at most 220 × 90 pt.
      const k = Math.min(1, 220 / (img.width / 4), 90 / (img.height / 4)) / 4;
      // It hangs on the pointer like a stamp until a click places it.
      placeCustomStamp({ id: uid('sig'), name: t('Signature'), src: img.src, width: img.width * k, height: img.height * k, signature: true });
    } catch (e) {
      console.error(e);
      useStore.getState().notify(`${t('Could not place the signature')}: ${t(userMessage(e))}`, 'error');
    }
  };

  return (
    <Modal title={t('Add signature')} wide onClose={close} footer={<><span className="muted small print-hint">{t('Then click on the page to place it.')}</span><button onClick={close}>{t('Cancel')}</button><button className="primary" onClick={place}>{t('Place signature')}</button></>}>
      <div className="tabs">
        {(['draw', 'type', 'upload'] as const).map((m) => <button key={m} className={mode === m ? 'active' : ''} onClick={() => setMode(m)}>{t(m[0].toUpperCase() + m.slice(1))}</button>)}
        <span className="spacer" />
        {mode !== 'upload' && <label className="inline">{t('Ink')} <input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>}
      </div>
      {mode === 'draw' && (
        <>
          <canvas
            ref={canvas}
            className="sig-pad"
            width={900}
            height={260}
            onPointerDown={(e) => { if (!fingerMayDraw(e)) return; drawing.current = true; canvas.current!.setPointerCapture(e.pointerId); const c = ctx(); c.beginPath(); c.moveTo(...pos(e)); grow(...pos(e)); }}
            onPointerMove={(e) => { if (!drawing.current) return; const c = ctx(); c.lineTo(...pos(e)); c.stroke(); grow(...pos(e)); setHasInk(true); }}
            onPointerUp={() => (drawing.current = false)}
          />
          <div className="row sig-draw-foot"><span className="muted small">{t('Sign above with your mouse, pen or finger.')}</span><span className="spacer" /><button disabled={!hasInk} onClick={() => { const c = canvas.current!; c.getContext('2d')!.clearRect(0, 0, c.width, c.height); inkBox.current = null; setHasInk(false); }}>{t('Clear')}</button></div>
        </>
      )}
      {mode === 'type' && (
        <>
          <input className="sig-typed" value={typed} placeholder={t('Your name')} onChange={(e) => setTyped(e.target.value)} style={{ fontFamily: font, color }} />
          <div className="chips sig-fonts">{SIG_FONTS.map((f) => <button key={f} className={font === f ? 'active' : ''} style={{ fontFamily: f }} onClick={() => setFont(f)}>{typed || t('Signature')}</button>)}</div>
        </>
      )}
      {mode === 'upload' && (
        <div className="sig-upload">
          <div className="file-pick">
            <button onClick={async () => { const [f] = await pickFile('image/*'); if (f) setUpload(await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.readAsDataURL(f); })); }}>{t('Choose file…')}</button>
            {!upload && <span className="muted small">{t('No file chosen')}</span>}
          </div>
          {upload && <img src={upload} alt={t('Signature preview')} />}
        </div>
      )}
      <p className="muted small">{t('This places an image of your signature. For a certificate-based digital signature use Protect › Sign.')}</p>
      <CheckRow indent={false} checked={keepInitials} onChange={setKeepInitials}>{t('Keep as initials')}</CheckRow>
    </Modal>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Ctrl+N', 'New blank document'], ['Ctrl+O', 'Open'], ['Ctrl+S', 'Save'], ['Ctrl+P', 'Print'], ['Ctrl+Z / Ctrl+Y', 'Undo / Redo'], ['Ctrl+F', 'Find'], ['F7', 'Spelling'], ['Ctrl+K', 'Search commands'], ['Ctrl+G', 'Go to page'],
  ['Ctrl + / Ctrl −', 'Zoom in / out'], ['Ctrl+0', 'Fit width'], ['Delete', 'Delete selected annotation'], ['Esc', 'Select tool / deselect'],
  ['V', 'Edit comments'], ['X', 'Select text'], ['G', 'Snapshot'], ['H', 'Hand'], ['Z', 'Zoom tool'], ['Shift+H', 'Highlight'], ['U', 'Underline'], ['K', 'Strikeout'], ['P', 'Pencil'], ['E', 'Eraser'], ['R', 'Rectangle'], ['O', 'Ellipse'],
  ['L', 'Line'], ['A', 'Arrow'], ['Y', 'Polygon'], ['J', 'Polyline'], ['W', 'Cloud'], ['T', 'Text box'], ['Q', 'Callout'], ['N', 'Note'], ['S', 'Stamp'], ['PageUp / PageDown', 'Previous / next page'], ['Alt+← / Alt+→', 'Back / forward'],
  ['← / →, Home / End', 'Ribbon tabs (when a tab has focus)'],
  ['Ctrl+Shift+B', 'Add bookmark'], ['Ctrl+L', 'Full screen'], ['Ctrl+Shift+H', 'Autoscroll'], ['Space', 'Pause autoscroll'], ['+ / −', 'Autoscroll faster / slower'],
];

function ShortcutsDialog({ close }: { close: () => void }) {
  const t = useT();
  const lang = useLang((l) => l.lang);
  const keys = (k: string) => keyLabel(k, lang);
  return (
    <Modal title={t('Keyboard shortcuts')} onClose={close} footer={<button className="primary" onClick={close}>{t('Close')}</button>}>
      <table className="shortcuts"><tbody>{SHORTCUTS.map(([k, v]) => <tr key={k}><td><kbd>{keys(k)}</kbd></td><td>{t(v)}</td></tr>)}</tbody></table>
    </Modal>
  );
}

const STATUS_ICON = { pass: '✓', warn: '!', fail: '✕' } as const;
const A11Y_STATUS = { pass: 'Passed', warn: 'Warning', fail: 'Failed' } as const;

function AccessibilityDialog({ close }: { close: () => void }) {
  const [results, setResults] = useState<CheckResult[] | null>(null);
  const [error, setError] = useState('');
  const canModify = useCan('modify');
  const docVersion = useStore((s) => s.docVersion);
  const lang = useLang((l) => l.lang);
  const t = useT();
  useEffect(() => {
    let live = true;
    runAccessibilityCheck().then((r) => live && setResults(r)).catch((e) => live && setError(String((e as Error).message ?? e)));
    return () => {
      live = false;
    };
    // Results are worded in the interface language, so re-run when it changes.
  }, [docVersion, lang]);
  const fails = results?.filter((r) => r.status !== 'pass').length ?? 0;
  return (
    <Modal title={t('Accessibility check')} onClose={close} footer={<button className="primary" onClick={close}>{t('Close')}</button>}>
      {error ? <p className="error-text">{t(error)}</p> : !results ? <p className="muted">{t('Checking…')}</p> : (
        <>
          <p className="muted small">{fails ? tf('{n} of {count} checks need attention.', { n: fails, count: results.length }) : t('All checks passed.')} {t('This is a quick structural check, not a full PDF/UA validation.')}</p>
          <ul className="a11y-results">
            {results.map((r) => (
              <li key={r.id} className={`a11y-${r.status}`}>
                <span className="a11y-icon" aria-label={t(A11Y_STATUS[r.status])}>{STATUS_ICON[r.status]}</span>
                <div>
                  <div className="a11y-label">{r.label}</div>
                  <div className="muted small">{r.detail}</div>
                </div>
                {r.fix && <button disabled={!canModify} onClick={() => fixAccessibility(r.fix!)}>{t('Fix')}</button>}
              </li>
            ))}
          </ul>
        </>
      )}
    </Modal>
  );
}

export function Dialogs() {
  const { open, close } = useDialog();
  // A dialog that crashes is replaced by a notice; the next dialog starts afresh.
  return (
    <CrashGuard key={open ?? ''} kind="dialog" area={`dialog: ${open}`} onClose={close}>
      <Suspense fallback={null}>{dialogFor(open, close)}</Suspense>
    </CrashGuard>
  );
}

function dialogFor(open: DialogName | null, close: () => void) {
  // Bookmark dialogs are all named bm…
  if (open && /^bm[A-Z]/.test(open)) return <BookmarkDialog name={open as BookmarkDialogName} close={close} />;
  switch (open) {
    case 'metadata': return <MetadataDialog close={close} />;
    case 'signature': return <SignatureDialog close={close} />;
    case 'shortcuts': return <ShortcutsDialog close={close} />;
    case 'goto': return <GotoDialog close={close} />;
    case 'security': return <SecurityDialog close={close} />;
    case 'permissions': return <PermissionsDialog close={close} />;
    case 'accessibility': return <AccessibilityDialog close={close} />;
    case 'recompress': return <RecompressDialog close={close} />;
    case 'optimize': return <OptimizeDialog close={close} />;
    case 'repair': return <RepairDialog close={close} />;
    case 'sanitize': return <SanitizeDialog close={close} />;
    case 'hiddenContent': return <HiddenContentDialog close={close} />;
    case 'pdfa': return <PdfADialog close={close} />;
    case 'barcodes': return <BarcodesDialog close={close} />;
    case 'ocr': return <OcrDialog close={close} />;
    case 'print': return <PrintDialog close={close} />;
    case 'exportImage': return <ExportImageDialog close={close} />;
    case 'batch': return <BatchDialog close={close} />;
    case 'scanCleanup': return <ScanCleanupDialog close={close} />;
    case 'straighten': return <StraightenDialog close={close} />;
    case 'compare': return <CompareDialog close={close} />;
    case 'statistics': return <StatisticsDialog close={close} />;
    case 'exportText': return <ExportTextDialog close={close} />;
    case 'textLinks': return <TextLinksDialog close={close} />;
    case 'turnPages': return <TurnPagesDialog close={close} />;
    case 'measureScale': return <ScaleDialog close={close} />;
    case 'insertBarcode': return <BarcodeDialog close={close} />;
    case 'imageUrl': return <ImageUrlDialog close={close} />;
    case 'openUrl': return <OpenUrlDialog close={close} />;
    case 'preferences': return <PrefsDialog close={close} />;
    case 'commentSummary': return <CommentSummaryDialog close={close} />;
    case 'calibrate': return <CalibrateDialog close={close} annotation={useDialog.getState().payload as Annotation} />;
    case 'sign': return <SignDialog close={close} placement={useDialog.getState().payload as SignPlacement | undefined} />;
    case 'orgInsertBlank': case 'orgInsertFile': case 'orgInterleave': case 'orgMerge': case 'orgImagePages': case 'orgDelete': case 'orgExtract': case 'orgMove': case 'orgSplit':
    case 'orgDuplicate': case 'orgReplace': case 'orgSwap': case 'orgOverlay': case 'orgNormalize': case 'orgFindDuplicates': case 'orgRotate': case 'orgCrop':
    case 'orgAutoCrop': case 'orgDivide': case 'orgResize': case 'orgMargins': case 'orgWatermark': case 'orgBackground': case 'orgHeaderFooter': case 'orgBates': case 'orgPageLabels':
      return <OrganizeDialog name={open} close={close} />;
    default: return null;
  }
}
