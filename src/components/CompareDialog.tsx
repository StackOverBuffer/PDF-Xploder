/**
 * Review › Compare documents: two documents side by side (or laid over each other),
 * a word-level diff of their text, the areas whose pictures differ, and a list of
 * the changes that jumps to each one.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from 'react';
import { Modal } from './Dialogs';
import { sessionTabs, useStore } from '../store/store';
import { ops } from '../lib/worker';
import type { Annotation } from '../lib/types';
import type { FieldValue } from '../lib/forms';
import { closePdf, openPdf, PasswordCancelled, renderToCanvas, type PDFDocumentProxy } from '../lib/pdfjs';
import { askText } from '../lib/ask';
import { fileBytes, pickFile } from '../lib/download';
import { userMessage } from '../lib/errors';
import { overlayPixels, pairPages, textChanges, type Change, type ChangeKind, type PagePair, type RasterDiff } from '../lib/compare';
import { Cancelled, changeText, compareAppearance, readDoc, renderPair, type ReadDoc } from '../lib/compareDocs';
import { tf, tr, useT } from '../lib/i18n';
import type { Rect } from '../lib/types';
import './CompareDialog.css';

// ---------------------------------------------------------------- choosing the documents

interface Candidate {
  key: string;
  name: string;
  /** An open tab (the active one is read as it is shown) or a file picked for the comparison. */
  tab?: string;
  bytes?: Uint8Array;
  password?: string;
  dirty?: boolean;
  /** An open tab's comments and form values: the editor keeps them apart from its bytes. */
  annotations?: Annotation[][];
  formValues?: Record<string, FieldValue>;
}

interface Opened {
  name: string;
  pdf: PDFDocumentProxy;
  /** Opened for the comparison (closed with it), not the active tab's document. */
  own: boolean;
  dirty: boolean;
}

function openCandidates(): Candidate[] {
  const { tabs, active } = sessionTabs();
  return tabs.map((t) => ({
    key: `tab:${t.id}`,
    name: t.doc.fileName || tr('Untitled'),
    tab: t.id === active ? 'active' : t.id,
    bytes: t.doc.bytes ?? undefined,
    password: t.protection.keepEncryption?.password,
    dirty: t.doc.dirty,
    annotations: t.doc.pageIds.map((id) => t.doc.annotations[id] ?? []),
    formValues: t.doc.formValues,
  }));
}

/**
 * An open tab as it would be saved: its comments and filled-in fields are in the editor's
 * model, not in its bytes, and a file picked for the comparison draws them. Without this, a
 * document compared with its own file on disk would show every comment as a change.
 */
async function savedForm(c: Candidate): Promise<Uint8Array | null> {
  const comments = c.annotations?.some((l) => l.length) ?? false;
  const fields = !!c.formValues && Object.keys(c.formValues).length > 0;
  if (!c.bytes || (!comments && !fields)) return null;
  const bytes = fields ? await ops.setFormValues(c.bytes, c.formValues!) : c.bytes;
  return comments ? ops.exportWithAnnotations(bytes, c.annotations!, { author: useStore.getState().author }) : bytes;
}

async function openCandidate(c: Candidate): Promise<Opened> {
  const s = useStore.getState();
  const built = c.tab ? await savedForm(c) : null;
  if (c.tab === 'active' && s.pdf && !built) return { name: c.name, pdf: s.pdf, own: false, dirty: !!c.dirty };
  let tries = 0;
  const { pdf } = await openPdf(
    built ?? c.bytes!.slice(),
    (retry) => {
      if (c.password !== undefined && tries++ === 0) return c.password;
      return askText({ title: 'Password', message: `${c.name}: ${tr(retry ? 'Incorrect password. Try again:' : 'This document is password protected. Enter password:')}`, password: true, ok: 'Open' });
    },
    { handOver: true },
  );
  return { name: c.name, pdf, own: true, dirty: !!c.dirty };
}

// ---------------------------------------------------------------- the comparison

interface Listed extends Change {
  /** Index of the page pair it is shown in, and how far down the page it starts: the list's order. */
  row: number;
  top: number;
}

interface Result {
  old: Opened;
  new: Opened;
  oldDoc: ReadDoc;
  newDoc: ReadDoc;
  pairs: PagePair[];
  noText: boolean;
}

const KINDS: [ChangeKind[], string, string][] = [
  [['replace'], 'Changed', 'cmp-replace'],
  [['insert', 'pageAdded'], 'Inserted', 'cmp-insert'],
  [['delete', 'pageRemoved'], 'Deleted', 'cmp-delete'],
  [['appearance'], 'Pictures and layout', 'cmp-appearance'],
];
const kindClass = (k: ChangeKind) => KINDS.find(([ks]) => ks.includes(k))![2];

function rowOf(pairs: PagePair[], old: number | null, now: number | null): number {
  let i = pairs.findIndex((p) => p.old === old && p.new === now);
  if (i < 0 && old !== null) i = pairs.findIndex((p) => p.old === old);
  if (i < 0 && now !== null) i = pairs.findIndex((p) => p.new === now);
  return Math.max(0, i);
}

function listed(c: Change, r: Result): Listed {
  const w = c.oldWords[0] ?? c.newWords[0];
  const doc = c.oldWords[0] ? r.oldDoc : r.newDoc;
  const top = c.area ? c.area.y : w ? doc.frames[w.page]?.toFraction(w.rects[0]).y ?? 0 : 0;
  const row = c.kind === 'insert' || c.kind === 'pageAdded' ? rowOf(r.pairs, null, c.pageNew) : rowOf(r.pairs, c.pageOld, c.pageNew);
  return { ...c, row, top };
}

const byPlace = (a: Listed, b: Listed) => a.row - b.row || a.top - b.top || a.id - b.id;

export function CompareDialog({ close }: { close: () => void }) {
  const t = useT();
  const [candidates, setCandidates] = useState<Candidate[]>(openCandidates);
  const [oldKey, setOldKey] = useState(() => candidates.find((c) => c.tab !== 'active')?.key ?? '');
  const [newKey, setNewKey] = useState(() => candidates.find((c) => c.tab === 'active')?.key ?? candidates[0]?.key ?? '');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [changes, setChanges] = useState<Listed[]>([]);
  const [rasters, setRasters] = useState<Map<number, RasterDiff>>(new Map());
  const [pictureProgress, setPictureProgress] = useState<[number, number] | null>(null);
  const abort = useRef<AbortController | null>(null);
  const opened = useRef<Opened[]>([]);

  const release = useCallback(() => {
    abort.current?.abort();
    for (const o of opened.current) if (o.own) closePdf(o.pdf);
    opened.current = [];
  }, []);
  useEffect(() => release, [release]);

  const pick = async (side: 'old' | 'new') => {
    const [f] = await pickFile('application/pdf,.pdf');
    if (!f) return;
    const c: Candidate = { key: `file:${Date.now()}`, name: f.name, bytes: await fileBytes(f) };
    setCandidates((l) => [...l, c]);
    (side === 'old' ? setOldKey : setNewKey)(c.key);
  };

  const start = async () => {
    const oc = candidates.find((c) => c.key === oldKey);
    const nc = candidates.find((c) => c.key === newKey);
    if (!oc || !nc) return;
    release();
    const ctl = new AbortController();
    abort.current = ctl;
    setError('');
    setResult(null);
    try {
      setBusy(t('Opening the documents…'));
      const o = await openCandidate(oc);
      opened.current.push(o);
      const n = await openCandidate(nc);
      opened.current.push(n);
      const total = o.pdf.numPages + n.pdf.numPages;
      const oldDoc = await readDoc(o.pdf, ctl.signal, (d) => setBusy(tf('Reading the text: page {n} of {total}', { n: d, total })));
      const newDoc = await readDoc(n.pdf, ctl.signal, (d) => setBusy(tf('Reading the text: page {n} of {total}', { n: o.pdf.numPages + d, total })));
      setBusy(t('Comparing the text…'));
      await new Promise((r) => setTimeout(r));
      const pairs = pairPages(oldDoc.words, newDoc.words, o.pdf.numPages, n.pdf.numPages);
      const r: Result = { old: o, new: n, oldDoc, newDoc, pairs, noText: !oldDoc.words.length && !newDoc.words.length };
      const text = textChanges(oldDoc.words, newDoc.words);
      // Pages one document has and the other has not, that the text does not show (scans).
      let id = text.length;
      const pages: Change[] = [];
      for (const p of pairs) {
        if (p.new === null && !oldDoc.placed[p.old!].length) pages.push({ id: id++, kind: 'pageRemoved', pageOld: p.old, pageNew: null, oldWords: [], newWords: [], area: { x: 0, y: 0, w: 1, h: 1 } });
        if (p.old === null && !newDoc.placed[p.new!].length) pages.push({ id: id++, kind: 'pageAdded', pageOld: null, pageNew: p.new, oldWords: [], newWords: [], area: { x: 0, y: 0, w: 1, h: 1 } });
      }
      setResult(r);
      setChanges([...text, ...pages].map((c) => listed(c, r)).sort(byPlace));
      setRasters(new Map());
      setBusy('');
      // The pictures, page pair by page pair, in the background.
      const both = pairs.map((p, i) => [p, i] as const).filter(([p]) => p.old !== null && p.new !== null);
      for (let k = 0; k < both.length; k++) {
        if (ctl.signal.aborted) return;
        setPictureProgress([k, both.length]);
        const [pair, row] = both[k];
        const found = await compareAppearance(o.pdf, n.pdf, pair, oldDoc, newDoc).catch(() => null);
        if (!found || ctl.signal.aborted) continue;
        if (found.diff) setRasters((m) => new Map(m).set(row, found.diff!));
        if (found.changes.length) {
          const add = found.changes.map((c) => listed({ ...c, id: id++ }, r));
          setChanges((l) => [...l, ...add].sort(byPlace));
        }
      }
      setPictureProgress(null);
    } catch (e) {
      setBusy('');
      if (e instanceof Cancelled || e instanceof PasswordCancelled) return;
      setError(userMessage(e));
    }
  };

  const restart = () => {
    release();
    setResult(null);
    setChanges([]);
    setPictureProgress(null);
  };

  if (result) {
    return (
      <Modal
        title={t('Compare documents')}
        onClose={close}
        className="compare"
        footer={<><button onClick={restart}>{t('New comparison')}</button><button className="primary" onClick={close}>{t('Close')}</button></>}
      >
        <CompareView result={result} changes={changes} rasters={rasters} pictureProgress={pictureProgress} />
      </Modal>
    );
  }

  const options = candidates.map((c) => <option key={c.key} value={c.key}>{c.name}</option>);
  const chooser = (side: 'old' | 'new', value: string, set: (k: string) => void, label: string) => (
    <div className="row inline compare-pick">
      <label htmlFor={`compare-${side}`}>{label}</label>
      <select id={`compare-${side}`} value={value} onChange={(e) => set(e.target.value)} disabled={!!busy}>
        {!value && <option value="">{t('Choose a document')}</option>}
        {options}
      </select>
      <button onClick={() => void pick(side)} disabled={!!busy}>{t('Choose file…')}</button>
    </div>
  );
  const same = !!oldKey && oldKey === newKey;
  return (
    <Modal
      title={t('Compare documents')}
      onClose={close}
      wide
      footer={
        <>
          <button onClick={close}>{t('Cancel')}</button>
          <button className="primary" disabled={!oldKey || !newKey || same || !!busy} onClick={() => void start()}>{t('Compare')}</button>
        </>
      }
    >
      <p className="muted small">{t('Shows what changed between two versions of a document: text word by word, and pictures, lines and layout by comparing the pages as they look.')}</p>
      {chooser('old', oldKey, setOldKey, t('Old document'))}
      <div className="row inline">
        <button className="link" disabled={!!busy} onClick={() => { setOldKey(newKey); setNewKey(oldKey); }}>⇅ {t('Swap')}</button>
      </div>
      {chooser('new', newKey, setNewKey, t('New document'))}
      {same && <p className="error-text small">{t('Choose two different documents.')}</p>}
      {busy && <p className="muted" role="status">{busy}</p>}
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}

// ---------------------------------------------------------------- the result

type Fit = 'page' | 'width';

function CompareView({ result: r, changes, rasters, pictureProgress }: { result: Result; changes: Listed[]; rasters: Map<number, RasterDiff>; pictureProgress: [number, number] | null }) {
  const t = useT();
  const [selected, setSelected] = useState<number | null>(null);
  const [row, setRow] = useState(0);
  const [view, setView] = useState<{ old: number | null; new: number | null }>(() => r.pairs[0] ?? { old: null, new: null });
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<'side' | 'overlay'>('side');
  const [tint, setTint] = useState(true);
  const [fit, setFit] = useState<Fit>('page');
  const list = useRef<HTMLOListElement>(null);

  const shown = changes.filter((c) => !hidden.has(kindClass(c.kind)));
  const sel = shown.find((c) => c.id === selected) ?? null;

  const goRow = (i: number) => {
    const p = r.pairs[Math.max(0, Math.min(r.pairs.length - 1, i))];
    if (!p) return;
    setRow(r.pairs.indexOf(p));
    setView({ old: p.old, new: p.new });
  };
  const select = (c: Listed) => {
    setSelected(c.id);
    setRow(c.row);
    const p = r.pairs[c.row];
    // A text change shows the pages its words are on, which can be outside the pair (text that flowed onto the next page).
    setView({ old: c.oldWords[0]?.page ?? (c.kind === 'insert' ? c.pageOld : p?.old ?? c.pageOld), new: c.newWords[0]?.page ?? p?.new ?? c.pageNew });
  };
  const step = (d: 1 | -1) => {
    if (!shown.length) return;
    const i = sel ? shown.indexOf(sel) : d > 0 ? -1 : shown.length;
    const next = shown[Math.max(0, Math.min(shown.length - 1, i + d))];
    select(next);
    list.current?.querySelector<HTMLElement>(`[data-change="${next.id}"]`)?.focus();
  };
  const onListKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(e.key === 'ArrowDown' ? 1 : -1);
    }
  };

  const counts = KINDS.map(([ks, label, cls]) => [label, cls, changes.filter((c) => ks.includes(c.kind)).length] as const);
  const pair = r.pairs[row];
  const raster = pair && pair.old === view.old && pair.new === view.new ? rasters.get(row) ?? null : null;

  const marks = (side: 'old' | 'new'): Mark[] => {
    const page = view[side];
    if (page === null) return [];
    const doc = side === 'old' ? r.oldDoc : r.newDoc;
    const frame = doc.frames[page];
    const out: Mark[] = [];
    for (const c of shown) {
      const cls = kindClass(c.kind);
      if (c.area) {
        if (c[side === 'old' ? 'pageOld' : 'pageNew'] === page && (c.kind === 'appearance' || (side === 'old') === (c.kind === 'pageRemoved'))) out.push({ box: c.area, cls, id: c.id });
        continue;
      }
      for (const w of side === 'old' ? c.oldWords : c.newWords) {
        if (w.page !== page) continue;
        for (const rect of w.rects) out.push({ box: frame.toFraction(rect), cls, id: c.id });
      }
    }
    return out;
  };

  return (
    <div className="compare-layout">
      <aside className="compare-side">
        <div className="compare-summary">
          <strong>{changes.length ? tf('{n} changes', { n: changes.length }) : pictureProgress ? t('No text changes') : t('The documents look the same.')}</strong>
          <div className="compare-chips">
            {counts.map(([label, cls, n]) => (
              <button key={cls} className={`compare-chip ${cls}`} aria-pressed={!hidden.has(cls)} disabled={!n} title={t('Show or hide these changes')}
                onClick={() => setHidden((h) => { const s = new Set(h); if (s.has(cls)) s.delete(cls); else s.add(cls); return s; })}>
                <span className="swatch" aria-hidden />{t(label)} {n}
              </button>
            ))}
          </div>
          {pictureProgress && <div className="muted small" role="status">{tf('Comparing the pictures: page {n} of {total}', { n: pictureProgress[0] + 1, total: pictureProgress[1] })}</div>}
          {r.noText && <div className="muted small">{t('Neither document has text to compare, only the pictures of the pages are compared. Run OCR first to compare the text.')}</div>}
          {[r.old, r.new].filter((d) => d.dirty).map((d) => <div key={d.name} className="muted small">{tf('Unsaved comments and form entries of “{name}” are not compared.', { name: d.name })}</div>)}
        </div>
        <ol className="compare-list" ref={list} onKeyDown={onListKey} aria-label={t('Changes')}>
          {shown.map((c) => (
            <li key={c.id}>
              <button data-change={c.id} className={`compare-item ${kindClass(c.kind)}${c.id === selected ? ' selected' : ''}`} aria-current={c.id === selected} onClick={() => select(c)}>
                <span className="swatch" aria-hidden />
                <span className="compare-where muted small">{pageLabel(c)}</span>
                <span className="compare-what">{changeText(c, t)}</span>
              </button>
            </li>
          ))}
        </ol>
      </aside>
      <section className="compare-main">
        <div className="compare-tools">
          <button onClick={() => step(-1)} disabled={!shown.length}>{t('Previous change')}</button>
          <button onClick={() => step(1)} disabled={!shown.length}>{t('Next change')}</button>
          <span className="sep" />
          <button onClick={() => goRow(row - 1)} disabled={row <= 0} aria-label={t('Previous page')} title={t('Previous page')}>‹</button>
          <span className="muted small compare-pages">{tf('Page {n} of {total}', { n: row + 1, total: r.pairs.length })}</span>
          <button onClick={() => goRow(row + 1)} disabled={row >= r.pairs.length - 1} aria-label={t('Next page')} title={t('Next page')}>›</button>
          <span className="sep" />
          <div className="segmented" role="group" aria-label={t('View')}>
            <button aria-pressed={mode === 'side'} onClick={() => setMode('side')}>{t('Side by side')}</button>
            <button aria-pressed={mode === 'overlay'} onClick={() => setMode('overlay')} title={t('Lay the pages over each other: only in the old document red, only in the new document blue')}>{t('Overlay')}</button>
          </div>
          <div className="segmented" role="group" aria-label={t('Zoom')}>
            <button aria-pressed={fit === 'page'} onClick={() => setFit('page')}>{t('Fit page')}</button>
            <button aria-pressed={fit === 'width'} onClick={() => setFit('width')}>{t('Fit width')}</button>
          </div>
          {mode === 'side' && (
            <label className="small"><input type="checkbox" checked={tint} onChange={(e) => setTint(e.target.checked)} /> {t('Tint differing pixels')}</label>
          )}
        </div>
        {mode === 'side' ? (
          <SideBySide r={r} view={view} fit={fit} marks={[marks('old'), marks('new')]} selected={selected} raster={tint ? raster : null} />
        ) : (
          <OverlayPane r={r} view={view} fit={fit} />
        )}
      </section>
    </div>
  );
}

function pageLabel(c: Listed): string {
  const o = c.oldWords[0]?.page ?? c.pageOld;
  const n = c.newWords[0]?.page ?? c.pageNew;
  // Text taken out or put in over several pages (a whole page of text): name all of them.
  const lastOld = c.oldWords[c.oldWords.length - 1]?.page ?? o;
  const lastNew = c.newWords[c.newWords.length - 1]?.page ?? n;
  if ((c.kind === 'insert' || c.kind === 'pageAdded') && lastNew !== n) return tf('New pages {a}–{b}', { a: (n ?? 0) + 1, b: (lastNew ?? 0) + 1 });
  if (c.kind === 'insert' || c.kind === 'pageAdded') return tf('New page {n}', { n: (n ?? 0) + 1 });
  if ((c.kind === 'delete' || c.kind === 'pageRemoved') && lastOld !== o) return tf('Old pages {a}–{b}', { a: (o ?? 0) + 1, b: (lastOld ?? 0) + 1 });
  if (c.kind === 'delete' || c.kind === 'pageRemoved') return tf('Old page {n}', { n: (o ?? 0) + 1 });
  if (o === n) return tf('Page {n}', { n: (o ?? 0) + 1 });
  return tf('Old page {o}, new page {n}', { o: (o ?? 0) + 1, n: (n ?? 0) + 1 });
}

// ---------------------------------------------------------------- pages

interface Mark {
  box: Rect;
  cls: string;
  id: number;
}

/** Size of a pane, kept up to date. */
function useSize<T extends HTMLElement>(): [MutableRefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

const PAD = 16;

function fitSize(frame: { width: number; height: number } | undefined, pane: { w: number; h: number }, fit: Fit) {
  if (!frame || pane.w < 2 * PAD) return null;
  const scale = fit === 'width' ? (pane.w - 2 * PAD - 12) / frame.width : Math.min((pane.w - 2 * PAD) / frame.width, (pane.h - 2 * PAD) / frame.height);
  return { w: Math.max(1, Math.floor(frame.width * scale)), h: Math.max(1, Math.floor(frame.height * scale)) };
}

function SideBySide({ r, view, fit, marks, selected, raster }: { r: Result; view: { old: number | null; new: number | null }; fit: Fit; marks: [Mark[], Mark[]]; selected: number | null; raster: RasterDiff | null }) {
  const t = useT();
  const panes = [useRef<HTMLDivElement | null>(null), useRef<HTMLDivElement | null>(null)];
  const syncing = useRef(false);
  // Scroll both panes together (Fit width).
  const onScroll = (from: 0 | 1) => {
    if (syncing.current) {
      syncing.current = false;
      return;
    }
    const a = panes[from].current;
    const b = panes[1 - from].current;
    if (!a || !b) return;
    const f = a.scrollTop / Math.max(1, a.scrollHeight - a.clientHeight);
    syncing.current = true;
    b.scrollTop = f * (b.scrollHeight - b.clientHeight);
  };
  return (
    <div className="compare-panes">
      {(['old', 'new'] as const).map((side, i) => (
        <div key={side} className="compare-pane-wrap">
          <div className="compare-pane-title small">
            <span className={`compare-tag ${side}`}>{side === 'old' ? t('Old') : t('New')}</span> {side === 'old' ? r.old.name : r.new.name}
            {view[side] !== null && <span className="muted"> · {tf('Page {n}', { n: view[side]! + 1 })}</span>}
          </div>
          <PagePane
            paneRef={panes[i]}
            onScroll={() => onScroll(i as 0 | 1)}
            pdf={side === 'old' ? r.old.pdf : r.new.pdf}
            page={view[side]}
            frame={view[side] === null ? undefined : (side === 'old' ? r.oldDoc : r.newDoc).frames[view[side]!]}
            fit={fit}
            marks={marks[i]}
            selected={selected}
            raster={raster}
            empty={side === 'old' ? t('Not in the old document') : t('Not in the new document')}
          />
        </div>
      ))}
    </div>
  );
}

function PagePane({ paneRef, onScroll, pdf, page, frame, fit, marks, selected, raster, empty }: {
  paneRef: MutableRefObject<HTMLDivElement | null>; onScroll: () => void; pdf: PDFDocumentProxy; page: number | null; frame: { width: number; height: number } | undefined; fit: Fit; marks: Mark[]; selected: number | null; raster: RasterDiff | null; empty: string;
}) {
  const [measure, size] = useSize<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const tintCanvas = useRef<HTMLCanvasElement>(null);
  const box = page === null ? null : fitSize(frame, size, fit);
  useEffect(() => {
    if (page === null || !box || !frame) return;
    let live = true;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    void (async () => {
      const p = await pdf.getPage(page + 1);
      const c = await renderToCanvas(p, (box.w * dpr) / frame.width);
      const target = canvas.current;
      if (!live || !target) return;
      target.width = c.width;
      target.height = c.height;
      target.getContext('2d')!.drawImage(c, 0, 0);
      c.width = 0;
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pdf, page, box?.w, box?.h, frame]);
  useEffect(() => {
    const c = tintCanvas.current;
    if (!c) return;
    c.width = raster?.cols ?? 1;
    c.height = raster?.rows ?? 1;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    if (!raster) return;
    const img = ctx.createImageData(raster.cols, raster.rows);
    for (let k = 0; k < raster.cells.length; k++) {
      if (!raster.cells[k]) continue;
      img.data.set([233, 30, 99, 110], k * 4);
    }
    ctx.putImageData(img, 0, 0);
  }, [raster]);
  // Bring the selected change into view.
  useEffect(() => {
    const el = measure.current?.querySelector<HTMLElement>('.compare-mark.selected');
    el?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [selected, page, box?.w, measure]);
  return (
    <div
      className={`compare-pane ${fit}`}
      ref={(el) => {
        measure.current = el;
        paneRef.current = el;
      }}
      onScroll={onScroll}
    >
      {page === null ? (
        <div className="compare-empty muted">{empty}</div>
      ) : box && (
        <div className="compare-page" style={{ width: box.w, height: box.h }}>
          <canvas ref={canvas} style={{ width: box.w, height: box.h }} />
          <canvas ref={tintCanvas} className="compare-tint" style={{ width: box.w, height: box.h, display: raster ? undefined : 'none' }} />
          {marks.map((m, i) => (
            <div
              key={i}
              className={`compare-mark ${m.cls}${m.id === selected ? ' selected' : ''}`}
              style={{ left: m.box.x * box.w - 1, top: m.box.y * box.h - 1, width: m.box.w * box.w + 2, height: m.box.h * box.h + 2 }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Both pages in one picture: old-only ink red, new-only ink blue. */
function OverlayPane({ r, view, fit }: { r: Result; view: { old: number | null; new: number | null }; fit: Fit }) {
  const t = useT();
  const [measure, size] = useSize<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'ok' | 'missing' | 'size'>('ok');
  const frame = view.old === null ? undefined : r.oldDoc.frames[view.old];
  const box = useMemo(() => fitSize(frame, size, fit), [frame, size, fit]);
  useEffect(() => {
    if (view.old === null || view.new === null) return setState('missing');
    if (!box) return;
    let live = true;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    void renderPair(r.old.pdf, r.new.pdf, { old: view.old, new: view.new }, Math.round(box.w * dpr)).then((pics) => {
      const c = canvas.current;
      if (!live || !c) return;
      setState(pics.sizeDiffers ? 'size' : 'ok');
      c.width = pics.width;
      c.height = pics.height;
      const ctx = c.getContext('2d')!;
      const out = ctx.createImageData(pics.width, pics.height);
      overlayPixels(pics.old.data, pics.new.data, out.data);
      ctx.putImageData(out, 0, 0);
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [r, view.old, view.new, box]);
  return (
    <div className="compare-panes">
      <div className="compare-pane-wrap">
        <div className="compare-pane-title small">
          <span className="compare-tag old">{t('Only in the old document')}</span> <span className="compare-tag new">{t('Only in the new document')}</span>
        </div>
        <div className={`compare-pane ${fit}`} ref={measure}>
          {state === 'missing' ? (
            <div className="compare-empty muted">{t('This page is only in one of the documents.')}</div>
          ) : box && (
            <>
              {state === 'size' && <div className="compare-empty muted">{t('The pages have different sizes and are laid over each other at the same width.')}</div>}
              <div className="compare-page" style={{ width: box.w, height: box.h }}>
                <canvas ref={canvas} style={{ width: box.w, height: 'auto', maxWidth: '100%' }} />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
