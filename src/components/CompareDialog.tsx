/**
 * Compare documents (Review › Document): the open document against a picked file, side by
 * side, with word-level text differences marked on the pages, raster-difference regions and
 * a change list. State stays local to the dialog; the store is only read. The diff core is
 * DOM-free (src/lib/compare.ts); this file is the canvas-and-UI glue around it.
 */
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useStore } from '../store/store';
import { pageCountOf } from '../store/organizeCommands';
import { closePdf, openPdf, pageTextRuns, renderToCanvas, type PDFDocumentProxy, type PDFPageProxy } from '../lib/pdfjs';
import { askText } from '../lib/ask';
import { fileBytes, pickFile } from '../lib/download';
import { tf, tr, useT } from '../lib/i18n';
import { changedCells, cellRects, luminanceGrid, textChanges, userRect, type TextChange } from '../lib/compare';
import type { Rect } from '../lib/types';
import { Modal } from './Dialogs';

const S = useStore.getState;

/** Both pages of a pair are rendered to this pixel width, whatever their page size. */
const BOX_WIDTH = 560;
/** Raster-difference cell in rendered pixels, and the mean-luminance difference that flags one. */
const CELL = 8;
const THRESHOLD = 8;

const LIST_ITEM: CSSProperties = { display: 'block', width: '100%', textAlign: 'left', padding: '2px 4px' };

interface Pair {
  /** Left (open document) page index; the right one is index + offset. */
  index: number;
  otherIndex: number;
  missing: 'left' | 'right' | null;
  changes: TextChange[];
  visual: { left: Rect[]; right: Rect[] };
}

const KIND_LABEL: Record<TextChange['kind'], string> = { insert: 'inserted', delete: 'deleted', replace: 'replaced' };

/** Raster difference of one pair: both pages at the shared box width, per-side user-space rectangles. */
async function visualDiff(pl: PDFPageProxy, pr: PDFPageProxy): Promise<Pair['visual']> {
  const vpL = pl.getViewport({ scale: 1 });
  const vpR = pr.getViewport({ scale: 1 });
  const sL = BOX_WIDTH / vpL.width;
  const sR = BOX_WIDTH / vpR.width;
  const [cl, cr] = await Promise.all([renderToCanvas(pl, sL), renderToCanvas(pr, sR)]);
  const w = Math.min(cl.width, cr.width);
  const h = Math.min(cl.height, cr.height);
  const gl = luminanceGrid(cl.getContext('2d')!.getImageData(0, 0, w, h).data, w, h, CELL);
  const gr = luminanceGrid(cr.getContext('2d')!.getImageData(0, 0, w, h).data, w, h, CELL);
  const flags = changedCells(gl, gr, THRESHOLD);
  const rects = cellRects(flags, { cols: Math.ceil(w / CELL), rows: Math.ceil(h / CELL) });
  return {
    left: rects.map((r) => userRect(r, CELL, sL, vpL.height)),
    right: rects.map((r) => userRect(r, CELL, sR, vpR.height)),
  };
}

type Close = { close: () => void };

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row">
      <span className="muted small">{label}</span>
      {children}
    </div>
  );
}

function FileRow({ file, onChange }: { file: { name: string; pages: number } | null; onChange: (f: File) => void }) {
  const t = useT();
  return (
    <span className="row">
      <button onClick={async () => { const [f] = await pickFile('application/pdf,.pdf'); if (f) onChange(f); }}>{t('Choose…')}</button>
      <span className="muted small">{file ? `${file.name} · ${file.pages} ${t('page(s)')}` : t('No file chosen')}</span>
    </span>
  );
}

/** A page rendered into a canvas, with translucent fills and word outlines laid over it in pixels. */
function PageCanvas({ page, scale, height, fills, outlines, fillColour }: {
  page: PDFPageProxy;
  scale: number;
  height: number;
  fills: Rect[];
  outlines: Rect[];
  fillColour: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const rendered = await renderToCanvas(page, scale);
      if (!alive || !ref.current) return;
      ref.current.width = rendered.width;
      ref.current.height = rendered.height;
      ref.current.getContext('2d')!.drawImage(rendered, 0, 0);
    })();
    return () => { alive = false; };
  }, [page, scale]);
  const box = (r: Rect) => ({ left: r.x * scale, top: (height - r.y - r.h) * scale, width: r.w * scale, height: r.h * scale });
  return (
    <div style={{ position: 'relative', display: 'inline-block' }}>
      <canvas ref={ref} style={{ display: 'block', border: '1px solid var(--border)' }} />
      {fills.map((r, i) => <div key={`f${i}`} style={{ position: 'absolute', background: fillColour, opacity: 0.25, pointerEvents: 'none', ...box(r) }} />)}
      {outlines.map((r, i) => <div key={`o${i}`} style={{ position: 'absolute', border: `1px solid ${fillColour}`, pointerEvents: 'none', ...box(r) }} />)}
    </div>
  );
}

/** One side of a page pair: a canvas when the page exists, a placeholder when it does not. */
function Side({ pair, side, other, visual, words }: {
  pair: Pair;
  side: 'left' | 'right';
  other: PDFDocumentProxy | null;
  visual: Rect[];
  words: { text: string; rect: Rect }[];
}) {
  const [page, setPage] = useState<{ page: PDFPageProxy; scale: number; height: number } | null>(null);
  useEffect(() => {
    let alive = true;
    setPage(null);
    void (async () => {
      if ((side === 'left' && pair.missing === 'left') || (side === 'right' && pair.missing === 'right')) return;
      const pdf = side === 'left' ? S().pdf : other;
      const index = side === 'left' ? pair.index : pair.otherIndex;
      if (!pdf || index < 0) return;
      const p = await pdf.getPage(index + 1);
      const vp = p.getViewport({ scale: 1 });
      if (alive) setPage({ page: p, scale: BOX_WIDTH / vp.width, height: vp.height });
    })();
    return () => { alive = false; };
  }, [pair, side, other]);
  if (!page) return <div className="muted small" style={{ width: BOX_WIDTH, minHeight: 120, display: 'grid', placeItems: 'center', border: '1px dashed var(--border)' }}>—</div>;
  return <PageCanvas page={page.page} scale={page.scale} height={page.height} fills={visual} outlines={words.map((w) => w.rect)} fillColour={side === 'left' ? 'var(--danger, #d33)' : 'var(--ok, #2a2)'} />;
}

export function CompareDialog({ close }: Close) {
  const t = useT();
  const fileName = useStore((s) => s.fileName);
  const leftCount = useStore((s) => s.pageIds.length);
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array; pages: number } | null>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ name: string; pages: number; pairs: Pair[] } | null>(null);
  const [index, setIndex] = useState(0);
  const otherRef = useRef<PDFDocumentProxy | null>(null);
  useEffect(() => () => closePdf(otherRef.current), []);

  const choose = async (f: File) => {
    try {
      const bytes = await fileBytes(f);
      const pages = bytes ? await pageCountOf(bytes) : 0;
      if (!bytes || !pages) {
        S().notify(t('The file could not be read.'), 'error');
        return;
      }
      // A newly picked file invalidates the document opened for the previous one.
      closePdf(otherRef.current);
      otherRef.current = null;
      setFile({ name: f.name, bytes, pages });
      setResult(null);
    } catch {
      S().notify(t('The file could not be read.'), 'error');
    }
  };

  const compare = async () => {
    if (!file || !S().pdf) return;
    setBusy(t('Opening…'));
    try {
      if (!otherRef.current) {
        const { pdf } = await openPdf(file.bytes, (retry) =>
          askText({ title: 'Password', message: tr(retry ? 'Incorrect password. Try again:' : 'This document is password protected. Enter password:'), password: true, ok: 'Open' }));
        otherRef.current = pdf;
      }
    } catch {
      setBusy(null);
      S().notify(t('The file could not be read.'), 'error');
      return;
    }
    const other = otherRef.current!;
    const rightCount = other.numPages;
    const n = Math.max(leftCount, rightCount - Math.max(0, offset));
    const pairs: Pair[] = [];
    try {
      for (let i = 0; i < n; i++) {
        setBusy(tf('Comparing page {k} of {n}…', { k: i + 1, n }));
        const oi = i + Math.max(0, offset);
        const missing = i >= leftCount ? 'left' : oi >= rightCount ? 'right' : null;
        const pair: Pair = { index: i, otherIndex: oi, missing, changes: [], visual: { left: [], right: [] } };
        if (!missing) {
          const [pl, pr] = await Promise.all([S().pdf!.getPage(i + 1), other.getPage(oi + 1)]);
          const [runsL, runsR] = await Promise.all([pageTextRuns(pl), pageTextRuns(pr)]);
          pair.changes = textChanges(runsL, runsR);
          pair.visual = await visualDiff(pl, pr);
        }
        pairs.push(pair);
      }
    } catch {
      setBusy(null);
      S().notify(t('Comparing failed.'), 'error');
      if (pairs.length) {
        setResult({ name: file.name, pages: rightCount, pairs });
        setIndex(0);
      }
      return;
    }
    setBusy(null);
    setResult({ name: file.name, pages: rightCount, pairs });
    setIndex(0);
  };

  const pairs = result?.pairs ?? [];
  const pair = pairs[Math.min(index, Math.max(0, pairs.length - 1))];
  const leftChanges = pair?.changes.flatMap((c) => (c.kind === 'insert' ? [] : c.left)) ?? [];
  const rightChanges = pair?.changes.flatMap((c) => (c.kind === 'delete' ? [] : c.right)) ?? [];

  return (
    <Modal title={t('Compare documents')} onClose={close} wide>
      <div className="row">
        <span className="muted small">{fileName || t('This document')}</span>
        <span>vs</span>
        <FileRow file={file} onChange={choose} />
      </div>
      <Row label="Page offset">
        <input type="number" min={0} value={offset} onChange={(e) => setOffset(Math.max(0, Math.round(Number(e.target.value)) || 0))} style={{ width: 70 }} />
        <button disabled={!file || !!busy} onClick={compare}>{t('Compare')}</button>
        {file && <span className="muted small">{`${leftCount} vs ${result?.pages ?? file.pages}`}</span>}
      </Row>
      {busy && <p className="muted small">{busy}</p>}
      {pair && otherRef.current && (
        <>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', overflowX: 'auto' }}>
            <Side pair={pair} side="left" other={otherRef.current} visual={pair.visual.left} words={leftChanges} />
            <Side pair={pair} side="right" other={otherRef.current} visual={pair.visual.right} words={rightChanges} />
          </div>
          <div className="row">
            <button disabled={index <= 0} onClick={() => setIndex(index - 1)}>‹</button>
            <span className="muted small">{tf('Pair {k} of {n}', { k: index + 1, n: pairs.length })}</span>
            <button disabled={index >= pairs.length - 1} onClick={() => setIndex(index + 1)}>›</button>
            <span className="muted small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--danger, #d33)', opacity: 0.5 }} /> {t('removed')}
              <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--ok, #2a2)', opacity: 0.5, marginLeft: 8 }} /> {t('added')}
              <span style={{ display: 'inline-block', width: 10, height: 10, border: '1px solid var(--danger, #d33)', marginLeft: 8 }} /> {t('area changed')}
            </span>
          </div>
          <div style={{ maxHeight: 180, overflowY: 'auto' }}>
            {pairs.map((p, k) => (
              <Fragment key={k}>
                {p.missing && (
                  <button className="row" style={LIST_ITEM} onClick={() => setIndex(k)}>
                    {p.missing === 'left' ? tf('Page {n} exists only in the open document.', { n: p.index + 1 }) : tf('Page {n} exists only in the chosen file.', { n: p.otherIndex + 1 })}
                  </button>
                )}
                {p.changes.map((c, j) => {
                  const l = c.left.map((w) => w.text).join(' ');
                  const r = c.right.map((w) => w.text).join(' ');
                  const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 39)}…` : s);
                  const body = c.kind === 'insert' ? clip(r) : c.kind === 'delete' ? clip(l) : `${clip(l)} → ${clip(r)}`;
                  return (
                    <button key={j} className="row" style={LIST_ITEM} onClick={() => setIndex(k)}>
                      <span className="muted small">{k + 1} · {t(KIND_LABEL[c.kind])} </span>
                      {body || c.context}
                    </button>
                  );
                })}
                {!!p.visual.left.length && (
                  <button className="row" style={LIST_ITEM} onClick={() => setIndex(k)}>
                    <span className="muted small">{k + 1} · </span>{tf('Areas changed: {n}', { n: p.visual.left.length })}
                  </button>
                )}
              </Fragment>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
