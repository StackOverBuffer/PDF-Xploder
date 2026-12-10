/**
 * View › Rulers: a ruler along the top and the left of the viewer, measured from the corner of
 * the page under the pointer (or the page most in view), out of which guides are dragged.
 * Loaded when the rulers are first shown.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { useStore } from '../store/store';
import { placeGuide, useLayoutAids } from '../store/layoutAids';
import { rulerLabel, rulerSteps } from '../lib/snap';
import { useLang, useT } from '../lib/i18n';
import { useContextMenu } from './Menu';
import { guideAt, layoutAidsMenu, mainPage, pageAt } from './GuideLayer';
import type { PageGeom } from '../lib/types';
import './Rulers.css';

/** The two rulers over the viewer's top and left edges. */
export function Rulers({ viewer }: { viewer: RefObject<HTMLDivElement> }) {
  const top = useRef<HTMLCanvasElement>(null);
  const left = useRef<HTMLCanvasElement>(null);
  const t = useT();
  const menu = useContextMenu();
  /** The pointer, while it is over the viewer (to measure from the page under it and mark where it is). */
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const frame = useRef(0);
  const draw = useRef<() => void>(() => {});

  draw.current = () => {
    const v = viewer.current;
    const ct = top.current;
    const cl = left.current;
    if (!v || !ct || !cl) return;
    const { unit } = useLayoutAids.getState();
    const lang = useLang.getState().lang;
    const pt = pointer.current;
    const page = (pt && pageAt(v, pt.x, pt.y)) || mainPage(v);
    const geom: PageGeom | undefined = page ? useStore.getState().geoms[page.index] : undefined;
    const style = getComputedStyle(ct);
    const fg = style.color;
    const bg = style.getPropertyValue('--ruler-bg').trim() || '#eee';
    const paper = style.getPropertyValue('--ruler-page').trim() || '#fff';
    const mark = style.getPropertyValue('--accent').trim() || '#1a5fb4';
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    for (const [c, horizontal] of [[ct, true], [cl, false]] as const) {
      const box = c.getBoundingClientRect();
      const W = Math.round(box.width * dpr);
      const H = Math.round(box.height * dpr);
      if (c.width !== W || c.height !== H) {
        c.width = W;
        c.height = H;
      }
      const g = c.getContext('2d');
      if (!g) continue;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, box.width, box.height);
      g.fillStyle = bg;
      g.fillRect(0, 0, box.width, box.height);
      if (!page || !geom) continue;
      const len = horizontal ? box.width : box.height;
      const thick = horizontal ? box.height : box.width;
      // Where the page's corner is along the ruler, and how long the page is.
      const origin = horizontal ? page.rect.left - box.left : page.rect.top - box.top;
      const size = horizontal ? page.rect.width : page.rect.height;
      g.fillStyle = paper;
      if (horizontal) g.fillRect(origin, 0, size, thick);
      else g.fillRect(0, origin, thick, size);
      const { major, minor, labelStep } = rulerSteps(unit, page.scale);
      g.strokeStyle = fg;
      g.fillStyle = fg;
      g.lineWidth = 1;
      g.font = '9px system-ui, sans-serif';
      g.textBaseline = 'top';
      const first = Math.floor(-origin / page.scale / minor);
      const last = Math.ceil((len - origin) / page.scale / minor);
      const per = Math.round(major / minor);
      g.beginPath();
      for (let k = first; k <= last; k++) {
        const at = Math.round(origin + k * minor * page.scale) + 0.5;
        const isMajor = ((k % per) + per) % per === 0;
        const half = per % 2 === 0 && ((k % per) + per) % per === per / 2;
        const tick = isMajor ? thick : half ? thick * 0.5 : thick * 0.3;
        if (horizontal) {
          g.moveTo(at, thick);
          g.lineTo(at, thick - tick);
        } else {
          g.moveTo(thick, at);
          g.lineTo(thick - tick, at);
        }
        if (isMajor) {
          const label = rulerLabel((k / per) * labelStep, lang);
          if (horizontal) g.fillText(label, at + 2, 1);
          else {
            g.save();
            g.translate(1, at + 2);
            g.rotate(Math.PI / 2);
            g.textBaseline = 'bottom';
            g.fillText(label, 0, 0);
            g.restore();
          }
        }
      }
      g.stroke();
      // Where the pointer is.
      if (pt) {
        const at = Math.round(horizontal ? pt.x - box.left : pt.y - box.top) + 0.5;
        g.strokeStyle = mark;
        g.beginPath();
        if (horizontal) {
          g.moveTo(at, 0);
          g.lineTo(at, thick);
        } else {
          g.moveTo(0, at);
          g.lineTo(thick, at);
        }
        g.stroke();
      }
    }
  };

  useEffect(() => {
    const v = viewer.current;
    if (!v) return;
    const schedule = () => {
      if (!frame.current) frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        draw.current();
      });
    };
    const onMove = (e: PointerEvent) => {
      pointer.current = { x: e.clientX, y: e.clientY };
      schedule();
    };
    const onLeave = () => {
      pointer.current = null;
      schedule();
    };
    v.addEventListener('scroll', schedule, { passive: true });
    v.addEventListener('pointermove', onMove, { passive: true });
    v.addEventListener('pointerleave', onLeave);
    const ro = new ResizeObserver(schedule);
    ro.observe(v);
    // Zoom, rotation, another document, another page under the pointer…
    const unsubs = [useStore.subscribe(schedule), useLayoutAids.subscribe(schedule), useLang.subscribe(schedule)];
    schedule();
    return () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      v.removeEventListener('scroll', schedule);
      v.removeEventListener('pointermove', onMove);
      v.removeEventListener('pointerleave', onLeave);
      ro.disconnect();
      unsubs.forEach((u) => u());
    };
  }, [viewer]);

  /** Drag out a new guide: from the top ruler a horizontal one, from the left ruler a vertical one. */
  const startGuide = (e: React.PointerEvent<HTMLCanvasElement>, axis: 'x' | 'y') => {
    if (e.button !== 0 || !viewer.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    useLayoutAids.setState({ drag: { axis, i: -1, page: -1, pos: 0 } });
  };
  const moveGuide = (e: React.PointerEvent) => {
    const d = useLayoutAids.getState().drag;
    pointer.current = { x: e.clientX, y: e.clientY };
    draw.current();
    if (!d || d.i !== -1 || !viewer.current) return;
    useLayoutAids.setState({ drag: guideAt(viewer.current, d.axis, -1, e.clientX, e.clientY) });
  };
  const endGuide = (cancel: boolean) => {
    const d = useLayoutAids.getState().drag;
    if (!d || d.i !== -1) return;
    useLayoutAids.setState({ drag: null });
    if (!cancel && d.page >= 0) placeGuide(d.axis, -1, d.pos);
  };
  const ruler = (axis: 'x' | 'y', ref: RefObject<HTMLCanvasElement>, cls: string, title: string) => (
    <canvas
      ref={ref}
      className={`ruler ${cls}`}
      title={t(title)}
      onPointerDown={(e) => startGuide(e, axis)}
      onPointerMove={moveGuide}
      onPointerUp={() => endGuide(false)}
      onPointerCancel={() => endGuide(true)}
      onPointerLeave={() => {
        if (!useLayoutAids.getState().drag) {
          pointer.current = null;
          draw.current();
        }
      }}
      onContextMenu={(e) => menu.open(e, layoutAidsMenu())}
    />
  );

  return (
    <>
      <button
        type="button"
        className="ruler-corner"
        title={t('Rulers, grid and snapping')}
        aria-label={t('Rulers, grid and snapping')}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          menu.open({ clientX: r.left, clientY: r.bottom, preventDefault() {} }, layoutAidsMenu());
        }}
        onContextMenu={(e) => menu.open(e, layoutAidsMenu())}
      >
        {useLayoutAids((a) => a.unit)}
      </button>
      {ruler('y', top, 'ruler-top', 'Drag down to add a horizontal guide')}
      {ruler('x', left, 'ruler-left', 'Drag right to add a vertical guide')}
      {menu.element}
    </>
  );
}
