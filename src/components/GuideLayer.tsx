/**
 * View › Rulers, Grid and Snap on each page: the grid, the guides (which can be moved, or
 * dragged off the page to remove them) and the lines something snaps to. The rulers that
 * guides are dragged out of are in Rulers.tsx, loaded when they are first shown.
 */
import { lazy, Suspense } from 'react';
import { useStore } from '../store/store';
import { clearGuides, gridPoints, hasGuides, setLayoutAids, toggleGrid, toggleRulers, toggleSnap, useGuides, useLayoutAids, type GuideDrag } from '../store/layoutAids';
import { GRID_STEPS, RULER_UNITS, rulerLabel, type RulerUnit } from '../lib/snap';
import { viewSize } from '../lib/geometry';
import { useLang } from '../lib/i18n';
import type { MenuItem } from './Menu';

const PageGuides = lazy(() => import('./PageGuides').then((m) => ({ default: m.PageGuides })));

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
/** The grid, guides and snap lines of a page: nothing (and nothing loaded) until one of them shows. */
export function GuideLayer(props: { index: number; scale: number; width: number; height: number }) {
  const guides = useGuides();
  const shows = useLayoutAids((a) => a.grid || !!a.drag || a.snapped?.page === props.index);
  if (!shows && !guides.x.length && !guides.y.length) return null;
  return <Suspense fallback={null}><PageGuides {...props} /></Suspense>;
}
