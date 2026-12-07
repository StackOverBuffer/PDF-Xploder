/**
 * Convert › Clean up scans (turn upright, straighten, black and white, specks,
 * dark borders, brightness and contrast, with a before/after preview) and Convert › Auto-rotate, which share
 * one on-demand chunk: the dialog opens as Auto-rotate with the payload 'rotate'.
 */
import { useEffect, useRef, useState } from 'react';
import { Modal, useDialog } from './Dialogs';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { autoRotate, cleanScans, previewCleanup, scannedPages, DEFAULT_CLEANUP, cleanupDoesSomething, type CleanupOptions } from '../store/scanCommands';
import { rotateQuarter, type Raster } from '../lib/ocr/raster';
import { tf, useT } from '../lib/i18n';

const STORAGE_KEY = 'pdf-xploder.scan-cleanup';
/** Resolution of the preview pictures. */
const PREVIEW_DPI = 100;

/** Largest speck removed, in millimetres. */
const SPECKS: [number, string][] = [[0, 'Off'], [0.3, 'Small'], [0.6, 'Medium'], [1, 'Large']];

function initialOptions(): CleanupOptions {
  try {
    const o = { ...DEFAULT_CLEANUP, ...(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<CleanupOptions> | null) };
    // The nearest size the list offers.
    o.speckSize = SPECKS.reduce((best, [v]) => (Math.abs(v - o.speckSize) < Math.abs(best - o.speckSize) ? v : best), 0);
    return o;
  } catch {
    return DEFAULT_CLEANUP;
  }
}

function Picture({ image, label }: { image: Raster | null; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !image) return;
    c.width = image.width;
    c.height = image.height;
    c.getContext('2d')!.putImageData(new ImageData(image.data as Uint8ClampedArray<ArrayBuffer>, image.width, image.height), 0, 0);
  }, [image]);
  return (
    <figure style={{ margin: 0, flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
      <figcaption className="muted small">{label}</figcaption>
      <canvas ref={ref} data-scan-preview={label} aria-label={label} style={{ width: '100%', maxHeight: 360, objectFit: 'contain', border: '1px solid var(--border)', background: '#fff' }} />
    </figure>
  );
}

type Scope = 'current' | 'selected' | 'all';

function PageScope({ scope, setScope }: { scope: Scope; setScope: (s: Scope) => void }) {
  const t = useT();
  const current = useStore((s) => s.currentPage);
  const selected = useStore((s) => s.selectedPages);
  return (
    <>
      <h3 className="section">{t('Pages')}</h3>
      <label className="row choice"><input type="radio" name="scan-scope" checked={scope === 'current'} onChange={() => setScope('current')} /> <span>{tf('Current page ({n})', { n: current + 1 })}</span></label>
      <label className="row choice" title={selected.length ? undefined : t('No pages are selected in the thumbnail panel.')}>
        <input type="radio" name="scan-scope" disabled={!selected.length} checked={scope === 'selected'} onChange={() => setScope('selected')} /> <span>{tf('Selected pages ({n})', { n: selected.length })}</span>
      </label>
      <label className="row choice"><input type="radio" name="scan-scope" checked={scope === 'all'} onChange={() => setScope('all')} /> <span>{t('All pages')}</span></label>
    </>
  );
}

const initialScope = (): Scope => (useStore.getState().selectedPages.length > 1 ? 'selected' : 'all');

function usePages(scope: Scope): number[] {
  const count = useStore((s) => s.pageIds.length);
  const current = useStore((s) => s.currentPage);
  const selected = useStore((s) => s.selectedPages);
  return scope === 'current' ? [current] : scope === 'selected' ? [...selected].sort((a, b) => a - b) : Array.from({ length: count }, (_, i) => i);
}

/** Convert › Auto-rotate: turn pages upright by the direction of their text. */
function AutoRotateDialog({ close }: { close: () => void }) {
  const t = useT();
  const [scope, setScope] = useState<Scope>(initialScope);
  const pages = usePages(scope);
  const canAssemble = useCan('assemble');
  const ok = () => {
    close();
    autoRotate(pages);
  };
  return (
    <Modal title={t('Auto-rotate pages')} onClose={close} footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!pages.length || !canAssemble} onClick={ok}>{t('Rotate')}</button></>}>
      <PageScope scope={scope} setScope={setScope} />
      <p className="muted small">{t('Pages with text are turned by the direction of their text, scanned pages by the text lines in their picture. Pages without recognisable text (photos, blank pages) keep their rotation. This sets the page rotation only and can be undone.')}</p>
    </Modal>
  );
}

export function ScanCleanupDialog({ close }: { close: () => void }) {
  return useDialog.getState().payload === 'rotate' ? <AutoRotateDialog close={close} /> : <CleanupDialog close={close} />;
}

function CleanupDialog({ close }: { close: () => void }) {
  const t = useT();
  const current = useStore((s) => s.currentPage);
  const canModify = useCan('modify');
  const [scope, setScope] = useState<Scope>(initialScope);
  const [o, setO] = useState(initialOptions);
  const [before, setBefore] = useState<Raster | null>(null);
  const [after, setAfter] = useState<{ image: Raster; skew: number; turns: number; cropped: boolean } | null>(null);
  const [scanned, setScanned] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<CleanupOptions>) => setO((v) => ({ ...v, ...patch }));

  const pages = usePages(scope);

  // The page as it is, rendered once per page.
  useEffect(() => {
    let live = true;
    setBefore(null);
    setAfter(null);
    previewCleanup(current, { ...o, deskew: false, rotate: false, cropToPaper: false }, PREVIEW_DPI).then((p) => live && setBefore(p.before)).catch(console.error);
    scannedPages([current]).then((s) => live && setScanned(s.length > 0)).catch(() => live && setScanned(null));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  // The cleaned picture, a moment after the options settle.
  useEffect(() => {
    if (!before) return;
    let live = true;
    const timer = setTimeout(() => {
      previewCleanup(current, o, PREVIEW_DPI, before).then((p) => live && setAfter({ image: p.after, skew: p.skew, turns: p.turns, cropped: p.cropped })).catch(console.error);
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [before, o, current]);

  const apply = async () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(o));
    } catch {
      /* storage unavailable */
    }
    setBusy(true);
    try {
      if (await cleanScans(pages, o)) close();
    } finally {
      setBusy(false);
    }
  };

  const slider = (key: 'brightness' | 'contrast', label: string) => (
    <label className="row">
      <span>{t(label)}</span>
      <input type="range" min={-100} max={100} step={5} value={o[key]} onChange={(e) => set({ [key]: Number(e.target.value) })} />
      <span className="muted small" style={{ width: 36, textAlign: 'right' }}>{o[key] > 0 ? `+${o[key]}` : o[key]}</span>
    </label>
  );

  return (
    <Modal
      title={t('Clean up scans')}
      wide
      onClose={close}
      footer={
        <>
          <button onClick={close}>{t('Cancel')}</button>
          <button className="primary" disabled={!pages.length || !canModify || busy || !cleanupDoesSomething(o)} onClick={apply}>{t('Apply')}</button>
        </>
      }
    >
      <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <PageScope scope={scope} setScope={setScope} />
        </div>
        <div style={{ flex: 1.4, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <h3 className="section">{t('Alignment')}</h3>
          <label className="row choice" title={t('Find pages that lie sideways or upside down and turn them upright, by their text or the text lines in their picture')}>
            <input type="checkbox" checked={o.rotate} onChange={(e) => set({ rotate: e.target.checked })} /> <span>{t('Turn pages upright (automatic)')}</span>
          </label>
          <label className="row choice" title={t('Find text lines that run at a slight angle (up to 15°) and straighten the picture')}>
            <input type="checkbox" checked={o.deskew} onChange={(e) => set({ deskew: e.target.checked })} /> <span>{t('Straighten skewed scans (automatic)')}</span>
          </label>
          <label className="row choice" title={t('Find the edges of the paper where the scanner background around it is darker or a different colour, and cut the page to them')}>
            <input type="checkbox" checked={o.cropToPaper} onChange={(e) => set({ cropToPaper: e.target.checked })} /> <span>{t('Cut to the paper edges (automatic)')}</span>
          </label>
          <h3 className="section">{t('Clean-up')}</h3>
          <label className="row choice" title={t('Turn the page into pure black and white with a threshold that adapts to shadows and uneven paper')}>
            <input type="checkbox" checked={o.binarize} onChange={(e) => set({ binarize: e.target.checked })} /> <span>{t('Black and white (adaptive threshold)')}</span>
          </label>
          <label className="row choice" title={t('Paint dark areas that run in from the image edges (scanner lid, page shadow) in the paper colour')}>
            <input type="checkbox" checked={o.removeBorders} onChange={(e) => set({ removeBorders: e.target.checked })} /> <span>{t('Remove dark borders')}</span>
          </label>
          <label className="row">
            <span>{t('Remove specks')}</span>
            <select value={o.speckSize} onChange={(e) => set({ speckSize: Number(e.target.value) })}>
              {SPECKS.map(([v, label]) => <option key={v} value={v}>{t(label)}</option>)}
            </select>
          </label>
          {slider('brightness', 'Brightness')}
          {slider('contrast', 'Contrast')}
        </div>
      </div>
      <h3 className="section">{tf('Preview of page {n}', { n: current + 1 })}</h3>
      <div style={{ display: 'flex', gap: 12 }}>
        <Picture image={before} label={t('Before')} />
        {/* A page without a scan is left as it is, apart from turning it upright. */}
        <Picture image={scanned === false ? (before && after?.turns ? rotateQuarter(before, after.turns) : before) : (after?.image ?? null)} label={t('After')} />
      </div>
      {after && (after.turns || after.skew || after.cropped) ? (
        <p className="muted small" style={{ margin: 0 }} data-scan-detected>
          {[after.turns ? tf('Turned {deg}° clockwise.', { deg: after.turns * 90 }) : '', after.skew ? tf('Straightened by {deg}°.', { deg: Math.abs(after.skew).toLocaleString(undefined, { maximumFractionDigits: 1 }) }) : '', after.cropped ? t('Cut to the paper edges.') : ''].filter(Boolean).join(' ')}
        </p>
      ) : null}
      {scanned === false && <p className="muted small" style={{ margin: 0 }}>{t('This page has no scanned image: clean-up leaves it as it is.')}</p>}
      <p className="muted small" style={{ margin: 0 }}>{t('Only the scanned image of each page changes, apart from cutting a page to its paper: any recognised (OCR) text stays as it is. Pages with recognised text are not straightened, since their text would no longer line up: straighten those with OCR Pages.')}</p>
      {!canModify && <p className="error-text">{t('This document cannot be changed.')}</p>}
    </Modal>
  );
}
