/**
 * Organize › Rotate › Rotate by any angle: turn the content of pages by any
 * angle, e.g. to straighten a crooked scan by hand. A preview with a grid shows
 * the page as it will be; dragging along a line on it that should run straight
 * (a text line, the edge of a table) sets the angle that straightens it, and
 * Detect finds the slant of text lines in the page's picture, as Clean up
 * scans does, without OCR. Loaded on first use.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { DialogButtons, Modal } from './Dialogs';
import { PageScopePicker, usePageScope } from './PageScope';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { turn } from '../store/organizeCommands';
import type { TurnFit } from '../lib/organize';
import { renderToCanvas, type PDFPageProxy } from '../lib/pdfjs';
import { tf, useT } from '../lib/i18n';
import { normAngle, straightenAngle, turnedSize } from '../lib/turn';

/** Largest preview, in CSS pixels. */
const BOX = { width: 420, height: 320 };
/** Spacing of the grid lines on the preview, in CSS pixels. */
const GRID = 20;
/** Resolution at which Detect looks for the slant of text lines. */
const DETECT_DPI = 150;

function Preview({ page, angle, fit, onLine }: { page: number; angle: number; fit: TurnFit; onLine: (a: { x: number; y: number }, b: { x: number; y: number }) => void }) {
  const t = useT();
  const pdf = useStore((s) => s.pdf);
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [line, setLine] = useState<{ a: { x: number; y: number }; b: { x: number; y: number } } | null>(null);

  const turned = size ? turnedSize(size.width, size.height, angle) : null;
  const frameSize = size && turned ? (fit === 'grow' ? turned : size) : null;
  // One scale for the whole preview: the frame (the page as it will be) fits the box.
  const k = frameSize ? Math.min(BOX.width / frameSize.width, BOX.height / frameSize.height) : 1;
  const shrink = size && turned && fit === 'shrink' ? Math.min(size.width / turned.width, size.height / turned.height) : 1;

  useEffect(() => {
    let live = true;
    (async () => {
      const p = await pdf?.getPage(page + 1);
      if (!p || !live) return;
      const vp = p.getViewport({ scale: 1 });
      // Sharp enough for the largest frame the preview can show (a page grown by 45° is ~1.4× larger).
      const s = Math.min(BOX.width / vp.width, BOX.height / vp.height);
      const canvas = await renderToCanvas(p, s * (window.devicePixelRatio || 1));
      if (!live || !host.current) return;
      Object.assign(canvas.style, { width: '100%', height: '100%', display: 'block' });
      host.current.replaceChildren(canvas);
      setSize({ width: vp.width, height: vp.height });
    })().catch(() => {});
    return () => {
      live = false;
    };
  }, [pdf, page]);

  const at = (e: ReactPointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const W = frameSize ? frameSize.width * k : 160;
  const H = frameSize ? frameSize.height * k : 120;
  const pw = size ? size.width * k : 0;
  const ph = size ? size.height * k : 0;
  const lines = [];
  for (let x = GRID; x < W; x += GRID) lines.push(<line key={`x${x}`} x1={x} y1={0} x2={x} y2={H} />);
  for (let y = GRID; y < H; y += GRID) lines.push(<line key={`y${y}`} x1={0} y1={y} x2={W} y2={y} />);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
      <div
        data-turn-preview
        aria-label={tf('Preview of page {n}', { n: page + 1 })}
        title={t('Drag along a line that should run straight')}
        style={{ position: 'relative', width: W, height: H, overflow: 'hidden', background: '#fff', boxShadow: '0 0 0 1px var(--border)', cursor: 'crosshair', touchAction: 'none' }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const p = at(e);
          setLine({ a: p, b: p });
        }}
        onPointerMove={(e) => line && setLine({ a: line.a, b: at(e) })}
        onPointerUp={() => {
          if (line) onLine(line.a, line.b);
          setLine(null);
        }}
        onPointerCancel={() => setLine(null)}
      >
        <div ref={host} style={{ position: 'absolute', left: (W - pw) / 2, top: (H - ph) / 2, width: pw, height: ph, transform: `rotate(${angle}deg) scale(${shrink})`, pointerEvents: 'none' }} />
        <svg width={W} height={H} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} aria-hidden>
          <g stroke="var(--accent)" strokeOpacity={0.35} strokeWidth={1}>{lines}</g>
          {line && <line x1={line.a.x} y1={line.a.y} x2={line.b.x} y2={line.b.y} stroke="var(--accent)" strokeWidth={2} />}
        </svg>
      </div>
      <span className="muted small">{tf('Page {n}', { n: page + 1 })}</span>
    </div>
  );
}

/** The slant of the text lines in a page's picture, in degrees clockwise (0: none found). */
async function detectSlant(page: PDFPageProxy): Promise<number> {
  const { scanSkew } = await import('../lib/ocr/cleanup');
  const canvas = await renderToCanvas(page, DETECT_DPI / 72);
  try {
    const d = canvas.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, canvas.width, canvas.height);
    return scanSkew({ width: d.width, height: d.height, data: d.data }, DETECT_DPI);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/**
 * The angle as typed: half-typed numbers ("-", "1.") stay in the box until they are a number,
 * so a minus sign typed first is not replaced by 0.
 */
function AngleInput({ value, onChange }: { value: number; onChange: (a: number) => void }) {
  const [text, setText] = useState(String(value));
  // Follow changes made elsewhere (slider, Detect, a line drawn on the preview).
  useEffect(() => setText((old) => (Number(old) === value && old.trim() !== '' ? old : String(value))), [value]);
  return (
    <input
      type="number"
      data-turn-angle
      value={text}
      min={-180}
      max={180}
      step={0.1}
      style={{ width: 80, flex: 'none' }}
      onChange={(e) => {
        setText(e.target.value);
        const a = e.target.value.trim() === '' ? NaN : Number(e.target.value);
        if (Number.isFinite(a)) onChange(a);
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

export function TurnPagesDialog({ close }: { close: () => void }) {
  const t = useT();
  const canModify = useCan('modify');
  const pdf = useStore((s) => s.pdf);
  const current = useStore((s) => s.currentPage);
  const ps = usePageScope('target');
  const [angle, setAngle] = useState(0);
  const [fit, setFit] = useState<TurnFit>('keep');
  const [found, setFound] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pages = ps.pages;
  const page = pages.includes(current) || !pages.length ? current : pages[0];
  const set = (a: number) => {
    setAngle(normAngle(a));
    setFound(null);
  };

  const detect = async () => {
    const p = await pdf?.getPage(page + 1);
    if (!p) return;
    setBusy(true);
    try {
      const skew = await detectSlant(p);
      setAngle(normAngle(-skew));
      setFound(skew ? tf('Text lines on page {n} slant by {deg}°.', { n: page + 1, deg: Math.abs(skew).toLocaleString(undefined, { maximumFractionDigits: 1 }) }) : tf('No slanted text lines found on page {n}.', { n: page + 1 }));
    } catch (e) {
      console.warn(e);
      setFound(t('No slanted text lines found on this page.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('Rotate by any angle')} wide onClose={close} footer={<DialogButtons close={close} label="Rotate" disabled={!pages.length || !angle || !canModify || busy} why={!canModify ? 'This document cannot be changed.' : undefined} ok={() => turn(pages, angle, fit)} />}>
      <p className="muted small" style={{ marginTop: 0 }}>{t('Turns the content of the pages about their centre, e.g. to straighten a crooked scan. Drag along a line on the preview that should run straight, such as a line of text, or enter the angle.')}</p>
      <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label className="row">
            <span>{t('Angle')}</span>
            <AngleInput value={angle} onChange={set} />
            <span className="muted small">{t('° clockwise')}</span>
          </label>
          <label className="row">
            <span>{t('Fine adjustment')}</span>
            <input type="range" min={-45} max={45} step={0.1} value={Math.max(-45, Math.min(45, angle))} onChange={(e) => set(Number(e.target.value))} />
          </label>
          <div className="row">
            <span />
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button onClick={detect} disabled={busy} title={t('Find the slant of the text lines in the page, without OCR')}>{t('Detect')}</button>
              <button onClick={() => set(0)} disabled={!angle}>{t('Reset')}</button>
            </div>
          </div>
          {found && <p className="muted small" style={{ margin: 0 }} data-turn-found>{found}</p>}
          <label className="row">
            <span>{t('Page size')}</span>
            <select value={fit} onChange={(e) => setFit(e.target.value as TurnFit)}>
              <option value="keep">{t('Keep (cut off the corners)')}</option>
              <option value="grow">{t('Enlarge to fit the turned page')}</option>
              <option value="shrink">{t('Keep, shrink the content to fit')}</option>
            </select>
          </label>
          <PageScopePicker state={ps} />
          <p className="muted small" style={{ margin: 0 }}>{t('Text stays text and pictures are not redrawn. Recognised (OCR) text turns along with the scan, so it stays searchable. Comments and form fields move with the content and stay upright.')}</p>
          {!canModify && <p className="error-text">{t('This document cannot be changed.')}</p>}
        </div>
        <Preview page={page} angle={angle} fit={fit} onLine={(a, b) => {
          const d = straightenAngle(a, b);
          if (d !== null) set(angle + d);
        }} />
      </div>
    </Modal>
  );
}
