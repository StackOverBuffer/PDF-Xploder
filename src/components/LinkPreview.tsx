/**
 * Link preview: resting the pointer on a link to a place in the document (a footnote,
 * a citation, a table of contents entry) shows that place in a small window next to it.
 */
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useStore } from '../store/store';
import { drawPage } from '../lib/render/draw';
import { PRIORITY } from '../lib/renderQueue';
import { pdfToView, viewSize } from '../lib/geometry';
import { tf } from '../lib/i18n';

export interface LinkTarget {
  page: number;
  /** User-space y (and x) of the target, when the destination gives them. */
  y?: number;
  x?: number;
}

interface Peek extends LinkTarget {
  /** The link's box on screen. */
  at: { left: number; top: number; bottom: number; width: number };
}

export const usePeek = create<{ peek: Peek | null }>(() => ({ peek: null }));

/** Width and height of the window (CSS pixels) and how long the pointer rests first. */
export const PEEK_W = 520;
export const PEEK_H = 240;
const DELAY = 350;

let timer = 0;
let token = 0;

/** The pointer (or focus) came to a link: after a short rest, show where it goes. */
export function peekLink(el: HTMLElement, target: () => Promise<LinkTarget | null>) {
  window.clearTimeout(timer);
  const mine = ++token;
  timer = window.setTimeout(async () => {
    const t = await target().catch(() => null);
    if (mine !== token || !t || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    usePeek.setState({ peek: { ...t, at: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } } });
  }, DELAY);
}

/** The pointer left the link (or it was followed): no preview. */
export function endPeek() {
  window.clearTimeout(timer);
  token++;
  if (usePeek.getState().peek) usePeek.setState({ peek: null });
}

/** Where the window goes: under the link, or above it when there is no room below; inside the window. */
export function peekPosition(at: Peek['at'], vw: number, vh: number, w = PEEK_W, h = PEEK_H + 28): { left: number; top: number } {
  const gap = 8;
  let top = at.bottom + gap;
  if (top + h > vh - gap && at.top - gap - h >= gap) top = at.top - gap - h;
  const left = Math.min(Math.max(gap, at.left + at.width / 2 - w / 2), Math.max(gap, vw - w - gap));
  return { left, top: Math.max(gap, Math.min(top, vh - h - gap)) };
}

/** Drawn pages, by document version and page (a few, so going over the same links again is instant). */
const drawn = new Map<string, HTMLCanvasElement>();
const KEEP = 6;

export function LinkPreview() {
  const peek = usePeek((s) => s.peek);
  const pdf = useStore((s) => s.pdf);
  const docVersion = useStore((s) => s.docVersion);
  const geom = useStore((s) => (peek ? s.geoms[peek.page] : undefined));
  const hostRef = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<{ width: number; height: number; offset: { x: number; y: number }; mark: number | null } | null>(null);

  // Gone on scrolling, a click, a key, another document.
  useEffect(() => {
    if (!peek) return;
    const end = () => endPeek();
    window.addEventListener('scroll', end, true);
    window.addEventListener('pointerdown', end, true);
    window.addEventListener('keydown', end, true);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('scroll', end, true);
      window.removeEventListener('pointerdown', end, true);
      window.removeEventListener('keydown', end, true);
      window.removeEventListener('blur', end);
    };
  }, [peek]);
  useEffect(() => endPeek, [docVersion]);

  useEffect(() => {
    setShown(null);
    if (!peek || !pdf || !geom) return;
    // At 100 % (readable footnotes), or larger for a small page so it fills the window.
    const size = viewSize(geom);
    const scale = Math.max(1, PEEK_W / size.width);
    const width = size.width * scale;
    const height = size.height * scale;
    // The target a little below the top of the window, unless that runs past the page's end;
    // across, from its left edge when the destination gives one (a column), else the middle.
    const target = pdfToView(geom, { x: peek.x ?? geom.view[0], y: peek.y ?? geom.view[3] });
    const mark = peek.y === undefined ? null : target.y * scale;
    const offset = {
      x: peek.x === undefined ? (width - PEEK_W) / 2 : Math.max(0, Math.min(target.x * scale - 24, width - PEEK_W)),
      y: mark === null ? 0 : Math.max(0, Math.min(mark - 28, height - PEEK_H)),
    };
    const place = (canvas: HTMLCanvasElement) => {
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      hostRef.current?.replaceChildren(canvas);
      setShown({ width, height, offset, mark: mark === null ? null : mark - offset.y });
    };
    const key = `${docVersion}:${peek.page}:${geom.rotation}:${window.devicePixelRatio}`;
    const kept = drawn.get(key);
    if (kept) {
      place(kept);
      return;
    }
    let task: { cancel(): void } | null = null;
    let cancelled = false;
    (async () => {
      try {
        const page = await pdf.getPage(peek.page + 1);
        if (cancelled) return;
        const at = { scale: scale * Math.min(window.devicePixelRatio || 1, 2), rotation: geom.rotation };
        const vp = page.getViewport(at);
        const draw = drawPage(pdf, page, at, { width: Math.floor(vp.width), height: Math.floor(vp.height) }, { priority: PRIORITY.page });
        task = draw;
        const canvas = await draw.promise;
        if (cancelled || !canvas) return;
        drawn.set(key, canvas);
        for (const k of drawn.keys()) if (drawn.size > KEEP) drawn.delete(k);
        place(canvas);
      } catch {
        /* cancelled or the page cannot be drawn: no preview */
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [peek, pdf, geom, docVersion]);

  if (!peek || !geom) return null;
  const pos = peekPosition(peek.at, window.innerWidth, window.innerHeight);
  return (
    <div className="link-peek" role="tooltip" style={{ left: pos.left, top: pos.top, width: PEEK_W }}>
      <div className="link-peek-head">{tf('Page {n}', { n: peek.page + 1 })}</div>
      <div className="link-peek-view" style={{ height: Math.min(PEEK_H, shown?.height ?? PEEK_H) }}>
        <div ref={hostRef} className="link-peek-page" style={{ left: -(shown?.offset.x ?? 0), top: -(shown?.offset.y ?? 0), visibility: shown ? 'visible' : 'hidden' }} />
        {shown?.mark != null && <div className="link-peek-mark" style={{ top: shown.mark }} />}
      </div>
    </div>
  );
}
