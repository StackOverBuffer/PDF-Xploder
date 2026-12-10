/**
 * View › Rulers, Grid and Snap on each page: the grid, the guides (which can be moved, or
 * dragged off the page to remove them) and the lines something snaps to. The rulers that
 * guides are dragged out of are in Rulers.tsx, loaded when they are first shown.
 */
import { useStore } from '../store/store';
import { clearGuides, gridPoints, hasGuides, placeGuide, removeGuide, setLayoutAids, toggleGrid, toggleRulers, toggleSnap, useGuides, useLayoutAids, type GuideDrag } from '../store/layoutAids';
import { GRID_STEPS, POINTS_PER, RULER_UNITS, rulerLabel, type RulerUnit } from '../lib/snap';
import { viewSize } from '../lib/geometry';
import { useLang, useT } from '../lib/i18n';
import { useContextMenu, type MenuItem } from './Menu';

const UNIT_NAMES: Record<RulerUnit, string> = { mm: 'Millimetres', cm: 'Centimetres', in: 'Inches', pt: 'Points' };

/** The page element under a screen point, with its index and zoom. */
export interface PageHit {
  index: number;
  rect: DOMRect;
  scale: number;
}

export function pageAt(viewer: HTMLElement, x: number, y: number): PageHit | null {
  for (const el of viewer.querySelectorAll<HTMLElement>('.page')) {
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return hit(el, r);
  }
  return null;
}

function hit(el: HTMLElement, r: DOMRect): PageHit | null {
  const index = Number(el.dataset.index);
  const geom = useStore.getState().geoms[index];
  if (!geom || !(r.width > 0)) return null;
  return { index, rect: r, scale: r.width / viewSize(geom).width };
}

/** The page most in view. */
export function mainPage(viewer: HTMLElement): PageHit | null {
  const v = viewer.getBoundingClientRect();
  let best: { el: HTMLElement; r: DOMRect; area: number } | null = null;
  for (const el of viewer.querySelectorAll<HTMLElement>('.page')) {
    const r = el.getBoundingClientRect();
    const area = Math.max(0, Math.min(r.right, v.right) - Math.max(r.left, v.left)) * Math.max(0, Math.min(r.bottom, v.bottom) - Math.max(r.top, v.top));
    if (area > 0 && (!best || area > best.area)) best = { el, r, area };
  }
  return best ? hit(best.el, best.r) : null;
}

/** Where a guide being dragged is: on the page under the pointer, in that page's view space. */
export function guideAt(viewer: HTMLElement, axis: 'x' | 'y', i: number, x: number, y: number): GuideDrag {
  const p = pageAt(viewer, x, y);
  if (!p) return { axis, i, page: -1, pos: 0 };
  let pos = axis === 'x' ? (x - p.rect.left) / p.scale : (y - p.rect.top) / p.scale;
  // With the grid shown and snapping on, a guide lands on a grid line nearby.
  const a = useLayoutAids.getState();
  const step = gridPoints(a);
  if (a.snap && step > 0 && Math.abs(Math.round(pos / step) * step - pos) * p.scale <= 6) pos = Math.round(pos / step) * step;
  return { axis, i, page: p.index, pos };
}
const unitMenu = (): MenuItem => {
  const a = useLayoutAids.getState();
  return { label: 'Unit', submenu: RULER_UNITS.map((u) => ({ label: UNIT_NAMES[u], checked: a.unit === u, onClick: () => setLayoutAids({ unit: u }) })) };
};

/** The grid spacings of the current unit (choosing one shows the grid). */
export function gridSpacingItems(): MenuItem[] {
  const a = useLayoutAids.getState();
  const fmt = (n: number) => rulerLabel(n, useLang.getState().lang);
  return [...GRID_STEPS[a.unit]].sort((x, y) => x - y).map((s) => ({ label: `${fmt(s)} ${a.unit}`, checked: a.gridStep === s, onClick: () => setLayoutAids({ gridStep: s, grid: true }) }));
}

/** View › Grid's menu: the spacing and the unit. */
export function gridMenu(): MenuItem[] {
  return [...gridSpacingItems(), null, unitMenu()];
}

/** The items shared by the rulers' and the guides' context menus. */
export function layoutAidsMenu(): MenuItem[] {
  const a = useLayoutAids.getState();
  return [
    unitMenu(),
    null,
    { label: 'Show grid', checked: a.grid, onClick: toggleGrid },
    { label: 'Grid spacing', submenu: gridSpacingItems() },
    { label: 'Snap', checked: a.snap, onClick: toggleSnap },
    null,
    { label: 'Clear guides', onClick: clearGuides, unavailable: hasGuides() ? undefined : 'There are no guides' },
    { label: 'Show rulers', checked: a.rulers, onClick: toggleRulers },
  ];
}
/** On a page: the grid, the guides (which can be moved, or dragged off the page to remove them) and the snap lines. */
export function GuideLayer({ index, scale, width, height }: { index: number; scale: number; width: number; height: number }) {
  const guides = useGuides();
  const grid = useLayoutAids((a) => (a.grid ? gridPoints(a) : 0));
  const drag = useLayoutAids((a) => a.drag);
  const snapped = useLayoutAids((a) => (a.snapped?.page === index ? a.snapped : null));
  const unit = useLayoutAids((a) => a.unit);
  const lang = useLang((l) => l.lang);
  const t = useT();
  const menu = useContextMenu();
  if (!grid && !guides.x.length && !guides.y.length && !snapped && !drag) return null;

  const start = (e: React.PointerEvent<HTMLDivElement>, axis: 'x' | 'y', i: number) => {
    if (e.button !== 0) return;
    // Not a pan (Hand tool) or a selection underneath.
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const pos = guides[axis][i];
    useLayoutAids.setState({ drag: { axis, i, page: index, pos } });
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = useLayoutAids.getState().drag;
    const viewer = e.currentTarget.closest<HTMLElement>('.viewer');
    if (!d || d.i < 0 || !viewer) return;
    useLayoutAids.setState({ drag: guideAt(viewer, d.axis, d.i, e.clientX, e.clientY) });
  };
  const end = (cancel: boolean) => {
    const d = useLayoutAids.getState().drag;
    if (!d || d.i < 0) return;
    useLayoutAids.setState({ drag: null });
    if (cancel) return;
    // Let go off the pages: the guide goes.
    if (d.page < 0) removeGuide(d.axis, d.i);
    else placeGuide(d.axis, d.i, d.pos);
  };
  const line = (axis: 'x' | 'y', pos: number, cls: string, key?: string | number, extra?: React.HTMLAttributes<HTMLDivElement>) => (
    <div key={key} className={`guide guide-${axis} ${cls}`} style={axis === 'x' ? { left: Math.round(pos * scale) } : { top: Math.round(pos * scale) }} {...extra} />
  );
  const fmt = (pos: number) => `${rulerLabel(Math.round((pos / POINTS_PER[unit]) * 100) / 100, lang)} ${unit}`;
  // Grid lines every step, and a stronger one every 5 steps; minor lines are left out when they would be too dense.
  const gpx = grid * scale;
  const gridStyle: React.CSSProperties | undefined = grid
    ? {
        backgroundImage: [
          'linear-gradient(to right, var(--grid-major) 1px, transparent 1px)',
          'linear-gradient(to bottom, var(--grid-major) 1px, transparent 1px)',
          ...(gpx >= 6 ? ['linear-gradient(to right, var(--grid-minor) 1px, transparent 1px)', 'linear-gradient(to bottom, var(--grid-minor) 1px, transparent 1px)'] : []),
        ].join(', '),
        backgroundSize: [`${gpx * 5}px ${gpx * 5}px`, `${gpx * 5}px ${gpx * 5}px`, ...(gpx >= 6 ? [`${gpx}px ${gpx}px`, `${gpx}px ${gpx}px`] : [])].join(', '),
      }
    : undefined;

  return (
    <div className="guide-layer" style={{ width, height }}>
      {grid > 0 && <div className="page-grid" style={gridStyle} />}
      {(['x', 'y'] as const).flatMap((axis) =>
        guides[axis].map((pos, i) =>
          // The guide being moved stays in place, unseen: it holds the pointer until let go.
          line(axis, pos, drag && drag.i === i && drag.axis === axis ? 'moving' : '', `${axis}${i}`, {
            title: `${fmt(pos)} · ${t('Drag off the page to remove')}`,
            onPointerDown: (e) => start(e, axis, i),
            onPointerMove: move,
            onPointerUp: () => end(false),
            onPointerCancel: () => end(true),
            onDoubleClick: () => removeGuide(axis, i),
            onContextMenu: (e) => {
              e.stopPropagation();
              menu.open(e, [{ label: 'Remove guide', onClick: () => removeGuide(axis, i) }, null, ...layoutAidsMenu()]);
            },
          }),
        ),
      )}
      {drag && drag.page === index && (
        <>
          {line(drag.axis, drag.pos, 'dragging')}
          <span className="guide-label" style={drag.axis === 'x' ? { left: Math.round(drag.pos * scale) + 4, top: 4 } : { top: Math.round(drag.pos * scale) + 4, left: 4 }}>{fmt(drag.pos)}</span>
        </>
      )}
      {snapped?.x !== undefined && line('x', snapped.x, 'snap-line')}
      {snapped?.y !== undefined && line('y', snapped.y, 'snap-line')}
      {menu.element}
    </div>
  );
}
