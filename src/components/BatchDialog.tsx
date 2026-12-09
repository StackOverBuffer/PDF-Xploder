/** File › Batch: one action over many PDF files, results as a ZIP. Works without an open document. */
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { ArrowDown, ArrowUp, GripVertical, X } from 'lucide-react';
import { Modal } from './Dialogs';
import { initialSettings as ocrDefaults, OUTPUTS } from './OcrDialog';
import { PRESET_LABELS, type Preset } from './OptimizeDialog';
import { batchSummary, type BatchItemState, type BatchStatus } from '../lib/batch';
import { PRESETS, formatSize, type OptimizeOptions } from '../lib/optimize';
import { batesLabel, POSITIONS } from '../lib/organize';
import type { Position } from '../lib/pdfOps';
import { OCR_LANGUAGES } from '../lib/ocr/config';
import { ocrOfflineProblem } from '../lib/offline';
import { downloadZip, runBatchFiles, type BatchAction, type BatchSettings } from '../store/batchCommands';
import type { ZipEntry } from '../lib/zip';
import { tr, useT } from '../lib/i18n';

const STORAGE_KEY = 'pdf-xploder.batch';

const ACTIONS: [BatchAction, string, string][] = [
  ['ocr', 'OCR (make searchable)', 'Recognise the text of scanned pages, so it can be searched, selected and copied.'],
  ['compress', 'Compress', 'Make the files smaller: recompress images, remove unused objects.'],
  ['watermark', 'Watermark', 'Put a text watermark on every page.'],
  ['bates', 'Bates numbering', 'Number all pages of all files consecutively, in the order of the list.'],
];

const STATUS: Record<BatchStatus, string> = {
  queued: 'Waiting', running: 'Processing…', done: 'Done', skipped: 'Skipped', failed: 'Error', cancelled: 'Not processed',
};

const POSITION_LABELS: Record<Position, string> = {
  'top-left': 'Header left', 'top-center': 'Header centre', 'top-right': 'Header right',
  'bottom-left': 'Footer left', 'bottom-center': 'Footer centre', 'bottom-right': 'Footer right',
};

type CompressPreset = Exclude<Preset, 'custom'>;

interface Saved {
  action: BatchAction;
  preset: CompressPreset;
  watermark: BatchSettings['watermark'];
  bates: BatchSettings['bates'];
}

function load(): Saved {
  const defaults: Saved = {
    action: 'ocr',
    preset: 'balanced',
    // The default text is page content, so it follows the interface language.
    watermark: { text: tr('CONFIDENTIAL'), fontSize: 60, color: '#e53935', opacity: 0.25, angle: 45, under: false },
    bates: { prefix: '', suffix: '', start: 1, digits: 6, position: 'bottom-right', fontSize: 9, color: '#000000', margin: 24 },
  };
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<Saved> | null;
    return s ? { ...defaults, ...s, watermark: { ...defaults.watermark, ...s.watermark }, bates: { ...defaults.bates, ...s.bates } } : defaults;
  } catch {
    return defaults;
  }
}

const compressOptions = (p: CompressPreset): OptimizeOptions => ({
  ...(p === 'lossless' ? {} : PRESETS[p]),
  removeThumbnails: true,
  mergeDuplicates: true,
  compressStreams: true,
});

interface Item {
  id: number;
  file: File;
}

const ROW_TYPE = 'application/x-pdf-xploder-batch-row';
const NOFLEX = { flex: 'none' } as const;
const INLINE = { display: 'inline-flex', alignItems: 'center', gap: 4 } as const;

export function BatchDialog({ close }: { close: () => void }) {
  const t = useT();
  const [items, setItems] = useState<Item[]>([]);
  const [saved, setSaved] = useState(load);
  const [ocr, setOcrState] = useState(ocrDefaults);
  const [states, setStates] = useState<BatchItemState[] | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ZipEntry[] | null>(null);
  const [error, setError] = useState('');
  const [over, setOver] = useState(false);
  const [dragged, setDragged] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);

  const update = (patch: Partial<Saved>) => {
    setSaved((s) => ({ ...s, ...patch }));
    setStates(null);
    setResult(null);
  };
  const setOcr = (next: typeof ocr) => {
    setOcrState(next);
    setStates(null);
    setResult(null);
  };
  const changeItems = (next: Item[]) => {
    setItems(next);
    setStates(null);
    setResult(null);
  };
  const addFiles = (files: File[]) => {
    if (running || !files.length) return;
    setItems((list) => [...list, ...files.map((file) => ({ id: nextId.current++, file }))]);
    setStates(null);
    setResult(null);
  };

  // Files dropped anywhere while the dialog is open are added to the list (not opened as documents).
  useEffect(() => {
    const isFiles = (e: globalThis.DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const onOver = (e: globalThis.DragEvent) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      setOver(true);
    };
    const onLeave = (e: globalThis.DragEvent) => !e.relatedTarget && setOver(false);
    const onDrop = (e: globalThis.DragEvent) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      setOver(false);
      addFiles(Array.from(e.dataTransfer?.files ?? []));
    };
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  });

  const move = (from: number, to: number) => {
    if (to < 0 || to >= items.length || from === to) return;
    const next = [...items];
    next.splice(to, 0, ...next.splice(from, 1));
    changeItems(next);
  };
  const rowDrag = {
    start: (i: number) => (e: DragEvent) => {
      e.dataTransfer.setData(ROW_TYPE, String(i));
      e.dataTransfer.effectAllowed = 'move';
      setDragged(i);
    },
    over: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(ROW_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    },
    drop: (i: number) => (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(ROW_TYPE)) return;
      e.preventDefault();
      move(Number(e.dataTransfer.getData(ROW_TYPE)), i);
      setDragged(null);
    },
  };

  const settings = (): BatchSettings => ({
    action: saved.action,
    compress: compressOptions(saved.preset),
    watermark: saved.watermark,
    bates: saved.bates,
    ocr,
  });
  const ready = items.length > 0 && (saved.action !== 'watermark' || !!saved.watermark.text.trim()) && (saved.action !== 'ocr' || ocr.langs.length > 0);

  const run = async () => {
    // OCR offline without its files would fail on every file: say so before starting.
    const offline = saved.action === 'ocr' ? await ocrOfflineProblem(ocr.langs) : null;
    if (offline) return setError(offline);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      /* storage unavailable */
    }
    abort.current = new AbortController();
    setRunning(true);
    setResult(null);
    setError('');
    try {
      const r = await runBatchFiles(items.map((x) => x.file), settings(), abort.current.signal, setStates);
      setStates(r.states);
      setResult(r.entries);
    } catch (e) {
      console.error(e);
      setError(tr((e as Error).message || String(e)));
    } finally {
      setRunning(false);
      abort.current = null;
    }
  };
  const cancel = () => abort.current?.abort();

  const done = states?.filter((s) => s.status !== 'queued' && s.status !== 'running').length ?? 0;
  const total = states?.length ? (states.reduce((n, s) => n + (s.status === 'running' ? s.progress : s.status === 'queued' ? 0 : 1), 0) / states.length) : 0;
  const finished = !running && !!states && !!result;
  const locked = running;

  return (
    <Modal
      title={t('Batch processing')}
      wide
      className="batch-dialog"
      onClose={running ? cancel : close}
      footer={
        <>
          {running ? (
            <button onClick={cancel}>{t('Cancel')}</button>
          ) : (
            <button onClick={close}>{t('Close')}</button>
          )}
          <button disabled={!finished || !result?.length} onClick={() => result && downloadZip(result, saved.action)}>{t('Download ZIP')}</button>
          <button className="primary" disabled={!ready || running} onClick={run}>{t('Run')}</button>
        </>
      }
    >
      <div className={`batch-files ${over ? 'drag-over' : ''}`}>
        <div className="batch-files-head">
          <span>{t('Files')} {items.length ? <span className="muted small">({items.length})</span> : null}</span>
          <span className="spacer" />
          {items.length > 0 && <button disabled={locked} onClick={() => changeItems([])}>{t('Remove all')}</button>}
          <button disabled={locked} onClick={() => picker.current?.click()}>{t('Add files…')}</button>
          <input
            ref={picker}
            type="file"
            accept=".pdf,application/pdf"
            multiple
            hidden
            onChange={(e) => {
              addFiles(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
        </div>
        {!items.length ? (
          <p className="batch-empty muted">{t('Drop PDF files here, or choose them with “Add files…”.')}</p>
        ) : (
          <ol className="batch-list">
            {items.map((it, i) => {
              const s = states?.[i];
              return (
                <li
                  key={it.id}
                  className={dragged === i ? 'dragging' : ''}
                  draggable={!locked}
                  onDragStart={rowDrag.start(i)}
                  onDragEnd={() => setDragged(null)}
                  onDragOver={rowDrag.over}
                  onDrop={rowDrag.drop(i)}
                  data-status={s?.status}
                >
                  <GripVertical size={14} className="batch-grip" aria-hidden />
                  <span className="batch-main">
                    <span className="batch-name" title={it.file.name}>{it.file.name}</span>
                    {s && (
                      <span className={`batch-status small ${s.status}`} title={s.detail}>
                        {s.status === 'running' && <progress value={s.progress} max={1} />}
                        <b>{t(STATUS[s.status])}</b>
                        {s.detail && <span className="muted">{s.detail}</span>}
                      </span>
                    )}
                  </span>
                  <span className="muted small batch-size">{formatSize(it.file.size)}</span>
                  {!locked && (
                    <span className="batch-tools">
                      <button className="icon-btn" title={t('Move up')} aria-label={t('Move up')} disabled={locked || i === 0} onClick={() => move(i, i - 1)}><ArrowUp size={14} /></button>
                      <button className="icon-btn" title={t('Move down')} aria-label={t('Move down')} disabled={locked || i === items.length - 1} onClick={() => move(i, i + 1)}><ArrowDown size={14} /></button>
                      <button className="icon-btn" title={t('Remove')} aria-label={t('Remove')} disabled={locked} onClick={() => changeItems(items.filter((x) => x.id !== it.id))}><X size={14} /></button>
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>

      {states && (
        <div className="row">
          <span>{t('Progress')}</span>
          <progress value={total} max={1} style={{ flex: 1 }} />
          <span className="muted small">{done} / {states.length}</span>
        </div>
      )}
      {finished && <p className="small" role="status">{batchSummary(states!)}{result!.length ? '' : ` · ${t('No file was processed.')}`}</p>}
      {error && <p className="error-text">{error}</p>}

      <fieldset className="batch-options" disabled={locked}>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <span>{t('Action')}</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {ACTIONS.map(([a, label]) => (
              <label key={a} className="inline" style={INLINE}>
                <input type="radio" name="batch-action" style={NOFLEX} checked={saved.action === a} onChange={() => update({ action: a })} /> {t(label)}
              </label>
            ))}
            <span className="muted small">{t(ACTIONS.find((x) => x[0] === saved.action)![2])}</span>
          </div>
        </div>

        {saved.action === 'ocr' && (
          <>
            <div className="row" style={{ alignItems: 'flex-start' }}>
              <span>{t('Languages')}</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px' }}>
                {OCR_LANGUAGES.map((l) => (
                  <label key={l.code} className="inline" style={INLINE}>
                    <input type="checkbox" style={NOFLEX} checked={ocr.langs.includes(l.code)} onChange={(e) => setOcr({ ...ocr, langs: e.target.checked ? [...ocr.langs, l.code] : ocr.langs.filter((c) => c !== l.code) })} /> {t(l.label)}
                  </label>
                ))}
              </div>
            </div>
            <label className="row">
              <span>{t('Output')}</span>
              <select value={ocr.mode} onChange={(e) => setOcr({ ...ocr, mode: e.target.value as typeof ocr.mode })}>
                {OUTPUTS.map((x) => <option key={x.mode} value={x.mode}>{t(x.label)}</option>)}
              </select>
            </label>
            <label className="row">
              <span>{t('Resolution')}</span>
              <select value={ocr.dpi} onChange={(e) => setOcr({ ...ocr, dpi: Number(e.target.value) })}>
                {[150, 200, 300, 400].map((d) => <option key={d} value={d}>{d} dpi</option>)}
              </select>
            </label>
            <label className="row">
              <span />
              <input type="checkbox" style={NOFLEX} checked={ocr.includeTextPages} onChange={(e) => setOcr({ ...ocr, includeTextPages: e.target.checked })} />
              <span>{t('Also process pages that already contain text')}</span>
            </label>
            <p className="muted small">{t('Skew, rotation, text styles and tables are handled as set in Convert › OCR Pages.')}</p>
          </>
        )}

        {saved.action === 'compress' && (
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <span>{t('Preset')}</span>
            <div>
              {PRESET_LABELS.filter(([p]) => p !== 'custom').map(([p, label, hint]) => (
                <label key={p} className="row choice">
                  <input type="radio" name="batch-preset" checked={saved.preset === p} onChange={() => update({ preset: p as CompressPreset })} />
                  <span>
                    {t(label)}
                    <br />
                    <span className="muted small">{t(hint)}</span>
                  </span>
                </label>
              ))}
              <span className="muted small">{t('A file that does not get smaller is kept as it is.')}</span>
            </div>
          </div>
        )}

        {saved.action === 'watermark' && (() => {
          const w = saved.watermark;
          const setW = (patch: Partial<typeof w>) => update({ watermark: { ...w, ...patch } });
          return (
            <>
              <label className="row"><span>{t('Text')}</span><input value={w.text} onChange={(e) => setW({ text: e.target.value })} /></label>
              <label className="row"><span>{t('Font size')}</span><input type="number" min={6} max={300} value={w.fontSize} onChange={(e) => setW({ fontSize: Number(e.target.value) })} /></label>
              <label className="row"><span>{t('Colour')}</span><input type="color" value={w.color} onChange={(e) => setW({ color: e.target.value })} /></label>
              <label className="row"><span>{t('Opacity')}</span><input type="range" min={0.05} max={1} step={0.05} value={w.opacity} onChange={(e) => setW({ opacity: Number(e.target.value) })} /><span className="muted">{Math.round(w.opacity * 100)}%</span></label>
              <label className="row"><span>{t('Angle')}</span><input type="number" min={-180} max={180} value={w.angle} onChange={(e) => setW({ angle: Number(e.target.value) })} /></label>
              <label className="row">
                <span>{t('Placement')}</span>
                <select value={w.under ? 'under' : 'over'} onChange={(e) => setW({ under: e.target.value === 'under' })}>
                  <option value="over">{t('In front of the page content')}</option>
                  <option value="under">{t('Behind the page content')}</option>
                </select>
              </label>
            </>
          );
        })()}

        {saved.action === 'bates' && (() => {
          const b = saved.bates;
          const setB = (patch: Partial<typeof b>) => update({ bates: { ...b, ...patch } });
          return (
            <>
              <label className="row"><span>{t('Prefix')}</span><input value={b.prefix} onChange={(e) => setB({ prefix: e.target.value })} /></label>
              <label className="row"><span>{t('Start number')}</span><input type="number" min={0} value={b.start} onChange={(e) => setB({ start: Math.max(0, Math.round(Number(e.target.value) || 0)) })} /></label>
              <label className="row"><span>{t('Digits')}</span><input type="number" min={1} max={15} value={b.digits} onChange={(e) => setB({ digits: Math.min(15, Math.max(1, Math.round(Number(e.target.value) || 1))) })} /></label>
              <label className="row"><span>{t('Suffix')}</span><input value={b.suffix} onChange={(e) => setB({ suffix: e.target.value })} /></label>
              <p className="muted small">{t('Preview:')} {batesLabel(b, b.start)}, {batesLabel(b, b.start + 1)} … {t('The numbers continue from file to file in the order of the list.')}</p>
              <label className="row">
                <span>{t('Position')}</span>
                <select value={b.position} onChange={(e) => setB({ position: e.target.value as Position })}>
                  {POSITIONS.map((p) => <option key={p} value={p}>{t(POSITION_LABELS[p])}</option>)}
                </select>
              </label>
              <label className="row"><span>{t('Font size')}</span><input type="number" min={4} max={72} value={b.fontSize} onChange={(e) => setB({ fontSize: Number(e.target.value) })} /></label>
              <label className="row"><span>{t('Colour')}</span><input type="color" value={b.color} onChange={(e) => setB({ color: e.target.value })} /></label>
              <label className="row"><span>{t('Margin (mm)')}</span><input type="number" min={0} step={0.5} value={Math.round((b.margin * 25.4 / 72) * 10) / 10} onChange={(e) => setB({ margin: Math.max(0, Number(e.target.value)) * 72 / 25.4 })} /></label>
            </>
          );
        })()}
      </fieldset>
      <p className="muted small">{t('Files are processed one after the other, in your browser. Each result keeps the name of its file. Files that need a password to open are skipped.')}</p>
    </Modal>
  );
}
