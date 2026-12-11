/**
 * Convert › Straighten photos: pages that are phone photos of a sheet of paper
 * become flat pages of the sheet. The corners of the paper are found
 * automatically and can be dragged (or moved with the arrow keys) on the
 * picture of the current page; the straightened result shows beside it.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Modal } from './Dialogs';
import { PageScopePicker, usePageScope } from './PageScope';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { isConvexQuad, orderQuad, photoPreview, straighten, straightenPhotos, type PaperChoice, type Quad } from '../store/photoCommands';
import type { Raster } from '../lib/ocr/raster';
import { tf, useT } from '../lib/i18n';

const STORAGE_KEY = 'pdf-xploder.straighten';
/** Resolution of the picture the corners are set on. */
const PREVIEW_DPI = 100;
/** Longest side of the straightened preview, in pixels. */
const RESULT_SIDE = 600;
/** Height the two pictures are shown at, at most, in CSS pixels. */
const SHOW_HEIGHT = 380;

const WHOLE_PAGE: Quad = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];

function initialPaper(): PaperChoice {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'a4' || v === 'letter' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

function Canvas({ image, label }: { image: Raster; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    c.width = image.width;
    c.height = image.height;
    c.getContext('2d')!.putImageData(new ImageData(image.data as Uint8ClampedArray<ArrayBuffer>, image.width, image.height), 0, 0);
  }, [image]);
  return <canvas ref={ref} aria-label={label} style={{ display: 'block', width: '100%', height: '100%', background: '#fff' }} />;
}

/** A box with the picture's proportions that fits SHOW_HEIGHT, as wide as its column at most. */
const frame = (r: { width: number; height: number }) => ({
  position: 'relative' as const,
  width: `min(100%, ${Math.round((SHOW_HEIGHT * r.width) / r.height)}px)`,
  aspectRatio: `${r.width} / ${r.height}`,
  border: '1px solid var(--border)',
});

/** The picture of the page with the four corners on it, to drag or to move with the arrow keys. */
function CornerEditor({ image, corners, onChange }: { image: Raster; corners: Quad; onChange: (q: Quad) => void }) {
  const t = useT();
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<number | null>(null);
  const { width: w, height: h } = image;
  const r = Math.max(w, h) * 0.018;
  const names = [t('Top left corner'), t('Top right corner'), t('Bottom right corner'), t('Bottom left corner')];
  const move = (k: number, x: number, y: number) => {
    const q = corners.map((p) => ({ ...p })) as Quad;
    q[k] = { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
    onChange(q);
  };
  const at = (e: PointerEvent) => {
    const b = svg.current!.getBoundingClientRect();
    return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
  };
  const onMove = (e: PointerEvent) => {
    if (drag.current === null) return;
    const p = at(e);
    move(drag.current, p.x, p.y);
  };
  const onKey = (k: number) => (e: KeyboardEvent) => {
    const step = e.shiftKey ? 0.02 : 0.004;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    move(k, corners[k].x + d[0], corners[k].y + d[1]);
  };
  const pts = corners.map((p) => `${p.x * w},${p.y * h}`).join(' ');
  return (
    <div style={frame(image)}>
      <Canvas image={image} label={t('Photo')} />
      <svg
        ref={svg}
        viewBox={`0 0 ${w} ${h}`}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', touchAction: 'none', overflow: 'visible' }}
        onPointerMove={onMove}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        data-straighten-corners
      >
        {/* The paper outside the outline is greyed, so it is plain what will be kept. */}
        <path d={`M0 0H${w}V${h}H0Z M${pts.replace(/ /g, ' L')}Z`} fill="rgba(0,0,0,0.35)" fillRule="evenodd" />
        <polygon points={pts} fill="none" stroke="var(--accent, #2563eb)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
        {corners.map((p, k) => (
          <circle
            key={k}
            cx={p.x * w}
            cy={p.y * h}
            r={r}
            fill="rgba(255,255,255,0.85)"
            stroke="var(--accent, #2563eb)"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            tabIndex={0}
            role="button"
            aria-label={`${names[k]} (${t('drag, or move with the arrow keys')})`}
            style={{ cursor: 'move' }}
            onPointerDown={(e) => {
              e.preventDefault();
              (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
              drag.current = k;
              (e.currentTarget as SVGCircleElement).focus();
            }}
            onPointerMove={onMove}
            onPointerUp={() => (drag.current = null)}
            onKeyDown={onKey(k)}
          />
        ))}
      </svg>
    </div>
  );
}

export function StraightenDialog({ close }: { close: () => void }) {
  const t = useT();
  const current = useStore((s) => s.currentPage);
  const canModify = useCan('modify');
  const ps = usePageScope('document');
  const [paper, setPaper] = useState<PaperChoice>(initialPaper);
  const [photo, setPhoto] = useState<{ image: Raster; found: Quad | null; isPhoto: boolean } | null>(null);
  /** Corners set by hand, by page. */
  const [manual, setManual] = useState<Record<number, Quad>>({});
  const [busy, setBusy] = useState(false);
  const pages = ps.pages;

  useEffect(() => {
    let live = true;
    setPhoto(null);
    photoPreview(current, PREVIEW_DPI)
      .then((p) => live && setPhoto({ image: p.image, found: p.corners, isPhoto: p.photo }))
      .catch(console.error);
    return () => {
      live = false;
    };
  }, [current]);

  const corners = manual[current] ?? photo?.found ?? null;
  const shown = corners ?? WHOLE_PAGE;
  const ordered = useMemo(() => orderQuad(shown), [shown]);
  const valid = isConvexQuad(ordered);
  const result = useMemo(() => (photo && corners && valid ? straighten(photo.image, ordered, paper, RESULT_SIDE) : null), [photo, corners, ordered, valid, paper]);

  const setCorners = (q: Quad | null) =>
    setManual((m) => {
      const next = { ...m };
      if (q) next[current] = q;
      else delete next[current];
      return next;
    });

  const apply = async () => {
    try {
      localStorage.setItem(STORAGE_KEY, paper);
    } catch {
      /* storage unavailable */
    }
    // Set by hand on pages that are straightened; put in order, whichever way the corners were dragged.
    const set = Object.fromEntries(Object.entries(manual).filter(([i]) => pages.includes(Number(i))).map(([i, q]) => [i, orderQuad(q)]));
    setBusy(true);
    try {
      if (await straightenPhotos(pages, set, paper)) close();
    } finally {
      setBusy(false);
    }
  };

  const status = !photo
    ? t('Looking for the edges of the paper…')
    : !valid
      ? t('The corners cross over: drag them so they go round the paper.')
      : manual[current]
        ? t('Corners set by hand.')
        : photo.found
          ? t('Found the edges of the paper. Drag the corners if they are not quite right.')
          : photo.isPhoto
            ? t('No sheet of paper stands out on this page: drag the corners onto the paper.')
            : t('This page is not a photo, so it is left as it is unless you drag the corners.');

  return (
    <Modal
      title={t('Straighten photos')}
      wide
      onClose={close}
      footer={
        <>
          <button onClick={close}>{t('Cancel')}</button>
          <button className="primary" disabled={!pages.length || !canModify || busy || (pages.includes(current) && !!corners && !valid)} onClick={apply}>{t('Straighten')}</button>
        </>
      }
    >
      <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <PageScopePicker state={ps} />
        </div>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label className="row">
            <span>{t('Page size')}</span>
            <select value={paper} onChange={(e) => setPaper(e.target.value as PaperChoice)}>
              <option value="auto">{t('As photographed')}</option>
              <option value="a4">A4</option>
              <option value="letter">{t('Letter')}</option>
            </select>
          </label>
          <p className="muted small" style={{ margin: 0 }}>{t('As photographed: the proportions of the photographed sheet, A4 or Letter when it is close to one of them.')}</p>
        </div>
      </div>
      <h3 className="section">{tf('Preview of page {n}', { n: current + 1 })}</h3>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <figure style={{ margin: 0, flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
          <figcaption className="muted small">{t('Photo')}</figcaption>
          {photo ? <CornerEditor image={photo.image} corners={shown} onChange={setCorners} /> : <div style={{ height: SHOW_HEIGHT }} />}
          <div style={{ display: 'flex', gap: 6 }}>
            <button disabled={!photo || !manual[current]} onClick={() => setCorners(null)} title={t('Use the edges found automatically again')}>{t('Find edges')}</button>
            <button disabled={!photo} onClick={() => setCorners(WHOLE_PAGE)} title={t('Put the corners on the corners of the page')}>{t('Whole page')}</button>
          </div>
        </figure>
        <figure style={{ margin: 0, flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
          <figcaption className="muted small">{t('Straightened')}</figcaption>
          {result ? (
            <div style={frame(result.size)} data-straighten-result>
              <Canvas image={result.image} label={t('Straightened')} />
            </div>
          ) : (
            <div style={{ height: SHOW_HEIGHT }} />
          )}
          {result && <span className="muted small">{`${Math.round((result.size.width / 72) * 25.4)} × ${Math.round((result.size.height / 72) * 25.4)} mm`}</span>}
        </figure>
      </div>
      <p className="muted small" style={{ margin: 0 }} role="status" data-straighten-status>{status}</p>
      <p className="muted small" style={{ margin: 0 }}>
        {t('Each page becomes a picture of the straightened sheet, sized like the real paper. Comments on it are burnt in, and any text on it becomes part of the picture: run OCR Pages afterwards to make it searchable. On pages other than this one the edges are found automatically; pages where no sheet stands out stay as they are.')}
      </p>
      {!canModify && <p className="error-text">{t('This document cannot be changed.')}</p>}
    </Modal>
  );
}
