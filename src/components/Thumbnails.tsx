import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PRIORITY } from '../lib/renderQueue';
import { docKey, keepCanvas, takeCanvas } from '../lib/pageCache';
import { drawPage } from '../lib/render/draw';
import { RotateCcw, RotateCw, Trash2, FilePlus2, Copy, FileOutput } from 'lucide-react';
import { useStore } from '../store/store';
import { useCan, useDeniedReason } from '../store/permissions';
import * as cmd from '../store/commands';
import { routeDrop } from '../store/drop';
import { dragSummary } from '../lib/dropFiles';
import { DropLabel, fileDropHint, isFileDrag, type DropHint } from './FileDrop';
import { PAGE_DRAG_TYPE, draggingFromOtherTab, dropPages, endPageDrag, startPageDrag } from '../store/pageTransfer';
import { viewSize } from '../lib/geometry';
import { tf, tooltip, useT } from '../lib/i18n';

const THUMB_W = 130;
/** Around a thumbnail's picture: padding and border (.thumb), the gap and the label (16 px high). */
const ITEM_EXTRA = 6 * 2 + 2 * 2 + 4 + 16;
/** Between thumbnails, and above the first one (.thumbs). */
const LIST_GAP = 10;
const LIST_PAD = 12;
/** Thumbnails kept mounted beyond the list's visible part, in pixels each way. */
const MOUNT_MARGIN = 1200;

/** The picture height of each page's thumbnail. */
const thumbHeight = (g: Parameters<typeof viewSize>[0]) => {
  const { width, height } = viewSize(g);
  return Math.round(height * (THUMB_W / width));
};

/**
 * Where each thumbnail sits in the list: only those near the visible part are mounted
 * (a long document would otherwise have thousands, each listening to the store).
 */
function listLayout(heights: number[]) {
  const tops = new Array<number>(heights.length);
  let y = LIST_PAD;
  for (let i = 0; i < heights.length; i++) {
    tops[i] = y;
    y += heights[i] + ITEM_EXTRA + LIST_GAP;
  }
  return { tops, heights };
}

/** The first thumbnail whose bottom is below `y` (binary search over the tops). */
function itemAt(L: { tops: number[]; heights: number[] }, y: number): number {
  let lo = 0;
  let hi = L.tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (L.tops[mid] + L.heights[mid] + ITEM_EXTRA < y) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo);
}

/** One observer for all thumbnails, relative to the thumbnail list (so the prefetch margin applies there). */
function useInView(root: HTMLElement | null, el: HTMLElement | null): boolean {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    if (!el) return;
    const io = observerFor(root);
    callbacks.set(el, setInView);
    io.observe(el);
    return () => {
      io.unobserve(el);
      callbacks.delete(el);
    };
  }, [root, el]);
  return inView;
}

const callbacks = new WeakMap<Element, (v: boolean) => void>();
const observers = new WeakMap<object, IntersectionObserver>();
const NO_ROOT = {};
function observerFor(root: HTMLElement | null): IntersectionObserver {
  const key = root ?? NO_ROOT;
  let io = observers.get(key);
  if (!io) {
    io = new IntersectionObserver((entries) => entries.forEach((e) => callbacks.get(e.target)?.(e.isIntersecting)), { root, rootMargin: '400px 0px' });
    observers.set(key, io);
  }
  return io;
}

const Thumb = memo(function Thumb({ index, root }: { index: number; root: HTMLElement | null }) {
  const pdf = useStore((s) => s.pdf);
  const docVersion = useStore((s) => s.docVersion);
  const opening = useStore((s) => s.opening);
  const geom = useStore((s) => s.geoms[index]);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const inView = useInView(root, host);
  const done = useRef('');
  /** The canvas shown and its key in the page cache (kept there when unmounted, e.g. on a tab switch). */
  const shown = useRef<{ canvas: HTMLCanvasElement; key: string } | null>(null);
  const { width, height } = viewSize(geom);
  const scale = THUMB_W / width;

  useEffect(() => {
    if (shown.current) takeCanvas(shown.current.key);
    return () => {
      if (shown.current) keepCanvas(shown.current.key, shown.current.canvas);
    };
  }, []);

  useEffect(() => {
    const key = `${docVersion}:${scale}:${geom.rotation}`;
    if (!inView || !pdf || opening || done.current === key) return;
    const cacheKey = `thumb:${docKey(pdf)}:${index}:${scale}:${geom.rotation}:${window.devicePixelRatio}`;
    const swap = (canvas: HTMLCanvasElement) => {
      hostRef.current?.replaceChildren(canvas);
      if (shown.current) keepCanvas(shown.current.key, shown.current.canvas);
      shown.current = { canvas, key: cacheKey };
      done.current = key;
    };
    const kept = takeCanvas(cacheKey);
    if (kept) return swap(kept);
    let cancelled = false;
    let task: { cancel(): void } | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(index + 1);
        if (cancelled) return;
        const at = { scale: scale * Math.min(window.devicePixelRatio || 1, 1.5), rotation: geom.rotation };
        const viewport = page.getViewport(at);
        // The pages in the main view come first.
        const draw = drawPage(pdf, page, at, { width: Math.floor(viewport.width), height: Math.floor(viewport.height) }, { priority: PRIORITY.thumbnail });
        task = draw;
        const canvas = await draw.promise;
        if (cancelled || !canvas) return;
        swap(canvas);
      } catch {
        /* cancelled */
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [inView, pdf, docVersion, index, scale, geom.rotation, opening]);

  return (
    <div
      ref={(el) => {
        hostRef.current = el;
        if (el !== host) setHost(el);
      }}
      className="thumb-canvas"
      style={{ width: THUMB_W, height: Math.round(height * scale) }}
    />
  );
});

interface ItemProps {
  index: number;
  root: HTMLElement | null;
  dropBefore: boolean;
  dropAfter: boolean;
  draggable: boolean;
  onPick: (e: React.MouseEvent, i: number) => void;
  onDragStart: (e: React.DragEvent, i: number) => void;
  onDragOver: (e: React.DragEvent, i: number) => void;
}

/** One thumbnail; subscribes only to what concerns its own page. */
const ThumbItem = memo(function ThumbItem({ index, root, dropBefore, dropAfter, draggable, onPick, onDragStart, onDragOver }: ItemProps) {
  const t = useT();
  const current = useStore((s) => s.currentPage === index);
  const selected = useStore((s) => s.selectedPages.includes(index));
  const count = useStore((s) => s.annotations[s.pageIds[index]]?.length ?? 0);
  return (
    <div
      className={`thumb ${current ? 'current' : ''} ${selected ? 'selected' : ''} ${dropBefore ? 'drop-before' : ''} ${dropAfter ? 'drop-after' : ''}`}
      draggable={draggable}
      onDragStart={(e) => onDragStart(e, index)}
      onDragOver={(e) => onDragOver(e, index)}
      onDragEnd={endPageDrag}
      onClick={(e) => onPick(e, index)}
    >
      <div className="thumb-frame">
        <Thumb index={index} root={root} />
        {count > 0 && <span className="thumb-badge" title={t('Has annotations')}>{count}</span>}
      </div>
      <div className="thumb-label">{index + 1}</div>
    </div>
  );
});

export function Thumbnails() {
  const t = useT();
  const geoms = useStore((s) => s.geoms);
  const count = geoms.length;
  const currentPage = useStore((s) => s.currentPage);
  const docSession = useStore((s) => s.docSession);
  const selectedCount = useStore((s) => s.selectedPages.length);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const canAssemble = useCan('assemble');
  const canCopy = useCan('copy');
  const whyAssemble = useDeniedReason('assemble');
  const whyCopy = useDeniedReason('copy');
  const [dropAt, setDropAt] = useState<number | null>(null);
  const [fileHint, setFileHint] = useState<{ hint: DropHint; x: number; y: number } | null>(null);
  const anchor = useRef(0);

  const onClick = useCallback((e: React.MouseEvent, i: number) => {
    const s = useStore.getState();
    const selected = s.selectedPages;
    if (e.shiftKey) {
      const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
      s.setSelectedPages(Array.from({ length: b - a + 1 }, (_, k) => a + k));
    } else if (e.ctrlKey || e.metaKey) {
      s.setSelectedPages(selected.includes(i) ? selected.filter((x) => x !== i) : [...selected, i]);
      anchor.current = i;
    } else {
      s.setSelectedPages([i]);
      anchor.current = i;
    }
    s.goToPage(i);
  }, []);

  const onDragStart = useCallback((e: React.DragEvent, i: number) => {
    const s = useStore.getState();
    const selected = s.selectedPages;
    if (!selected.includes(i)) s.setSelectedPages([i]);
    const pages = selected.includes(i) ? selected : [i];
    e.dataTransfer.setData(PAGE_DRAG_TYPE, JSON.stringify(pages));
    // Move within the document; copy into another tab.
    e.dataTransfer.effectAllowed = 'copyMove';
    startPageDrag(pages);
  }, []);

  /** Files dragged over the list: they go in before page `at`. */
  const fileDragOver = useCallback((e: React.DragEvent, at: number) => {
    e.preventDefault();
    const hint = fileDropHint(dragSummary(e.dataTransfer), { kind: 'pages', at });
    e.dataTransfer.dropEffect = hint.ok ? 'copy' : 'none';
    setDropAt((prev) => (prev === at ? prev : at));
    setFileHint({ hint, x: e.clientX, y: e.clientY });
  }, []);

  const onDragOver = useCallback((e: React.DragEvent, i: number) => {
    const files = isFileDrag(e);
    if (!files && !e.dataTransfer.types.includes(PAGE_DRAG_TYPE)) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const at = e.clientY < r.top + r.height / 2 ? i : i + 1;
    if (files) return fileDragOver(e, at);
    e.preventDefault();
    e.dataTransfer.dropEffect = draggingFromOtherTab() ? 'copy' : 'move';
    setDropAt((prev) => (prev === at ? prev : at));
  }, [fileDragOver]);

  const onDrop = (e: React.DragEvent) => {
    const to = dropAt;
    setDropAt(null);
    setFileHint(null);
    if (isFileDrag(e)) {
      e.preventDefault();
      return routeDrop(e.dataTransfer, { kind: 'pages', at: to ?? count });
    }
    if (!e.dataTransfer.types.includes(PAGE_DRAG_TYPE)) return;
    e.preventDefault();
    // Pages from another tab: copy them in (below the last page when dropped on empty space).
    if (draggingFromOtherTab()) return void dropPages(to ?? undefined);
    const data = e.dataTransfer.getData(PAGE_DRAG_TYPE);
    if (data && to !== null) cmd.movePages(JSON.parse(data), to);
  };

  const layout = useMemo(() => listLayout(geoms.map(thumbHeight)), [geoms]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const [range, setRange] = useState({ from: 0, to: Math.min(count, 20) });
  const updateRange = useCallback(() => {
    const L = layoutRef.current;
    if (!list || !L.tops.length) return setRange((r) => (r.from === 0 && r.to === 0 ? r : { from: 0, to: 0 }));
    const from = itemAt(L, list.scrollTop - MOUNT_MARGIN);
    const to = Math.min(L.tops.length, itemAt(L, list.scrollTop + list.clientHeight + MOUNT_MARGIN) + 1);
    setRange((r) => (r.from === from && r.to === to ? r : { from, to }));
  }, [list]);
  useLayoutEffect(updateRange, [updateRange, layout]);
  useEffect(() => {
    if (!list) return;
    let frame = 0;
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), updateRange()));
    };
    const ro = new ResizeObserver(onScroll);
    ro.observe(list);
    list.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      list.removeEventListener('scroll', onScroll);
    };
  }, [list, updateRange]);

  // Keep the current page's thumbnail in sight as the reader moves through the document.
  useEffect(() => {
    const L = layoutRef.current;
    if (!list || L.tops[currentPage] === undefined) return;
    const top = L.tops[currentPage];
    const h = L.heights[currentPage] + ITEM_EXTRA;
    if (top < list.scrollTop || top + h > list.scrollTop + list.clientHeight) list.scrollTop = top - (list.clientHeight - h) / 2;
  }, [currentPage, list]);

  // The range is brought up to date after rendering (updateRange): when pages were just
  // removed (an undo, a delete), it can still reach past the last one for this render.
  const to = Math.min(range.to, count);
  const from = Math.min(range.from, to);
  /** Empty space standing in for the thumbnails that are not mounted (a flex item: the list's gap follows it). */
  const spacer = (h: number) => (h > 0 ? <div className="thumbs-spacer" style={{ height: h }} /> : null);
  const last = count - 1;
  const n = selectedCount || 1;
  return (
    <div className="panel thumbs-panel">
      <div className="panel-toolbar">
        <button title={tooltip(t('Rotate left'), undefined, whyAssemble)} disabled={!canAssemble} onClick={() => cmd.rotate(-90)}><RotateCcw size={16} /></button>
        <button title={tooltip(t('Rotate right'), undefined, whyAssemble)} disabled={!canAssemble} onClick={() => cmd.rotate(90)}><RotateCw size={16} /></button>
        <button title={tooltip(t('Insert blank page after'), undefined, whyAssemble)} disabled={!canAssemble} onClick={() => cmd.insertBlank()}><FilePlus2 size={16} /></button>
        <button title={tooltip(t('Duplicate'), undefined, whyAssemble)} disabled={!canAssemble} onClick={() => cmd.duplicate()}><Copy size={16} /></button>
        <button title={tooltip(t('Extract to new file'), undefined, whyCopy)} disabled={!canCopy} onClick={() => cmd.extract()}><FileOutput size={16} /></button>
        <button title={tooltip(t('Delete'), undefined, whyAssemble)} disabled={!canAssemble} onClick={() => cmd.deletePages()}><Trash2 size={16} /></button>
        <span className="muted small">{tf('{n} sel.', { n })}</span>
      </div>
      <div
        className="thumbs"
        key={docSession}
        ref={setList}
        onDragOver={(e) => {
          // Files over the empty space below the last page: appended.
          if (isFileDrag(e) && e.target === e.currentTarget) return fileDragOver(e, count);
          if (e.dataTransfer.types.includes(PAGE_DRAG_TYPE) && draggingFromOtherTab()) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDropAt(null);
          setFileHint(null);
        }}
        onDrop={onDrop}
      >
        {spacer(from > 0 ? layout.tops[from] - LIST_PAD - LIST_GAP : 0)}
        {Array.from({ length: Math.max(0, to - from) }, (_, k) => from + k).map((i) => (
          <ThumbItem
            key={i}
            index={i}
            root={list}
            dropBefore={dropAt === i}
            dropAfter={dropAt === i + 1 && i === count - 1}
            draggable={canAssemble}
            onPick={onClick}
            onDragStart={onDragStart}
            onDragOver={onDragOver}
          />
        ))}
        {spacer(to <= last ? layout.tops[last] + layout.heights[last] + ITEM_EXTRA - layout.tops[to] : 0)}
      </div>
      {fileHint && <DropLabel hint={fileHint.hint} x={fileHint.x} y={fileHint.y} />}
    </div>
  );
}
