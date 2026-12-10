/**
 * View › Rulers, Grid and Snap: the settings (kept in this browser), the guides of each open
 * document, and what the pages show while something snaps.
 *
 * Guides belong to the document's tab, not to the file: they are a help for laying things out
 * and are not saved in the PDF. They are in view space (see lib/snap) and apply to every page.
 */
import { create } from 'zustand';
import { useStore } from './store';
import { pdfRectToView, viewSize } from '../lib/geometry';
import { viewBounds } from '../lib/annotGeom';
import { boxLines, defaultUnit, GRID_STEPS, POINTS_PER, snapBox, snapPoint, type RulerUnit, type Snapped, type SnapTargets } from '../lib/snap';
import type { VRect } from '../lib/geometry';
import type { PageGeom, Pt } from '../lib/types';

export interface Guides {
  /** Vertical guides: x positions. */
  x: number[];
  /** Horizontal guides: y positions. */
  y: number[];
}

/** A guide being dragged (a new one from a ruler, or one that is there being moved). */
export interface GuideDrag {
  axis: 'x' | 'y';
  /** Index into the guides of that axis; -1 for a new guide. */
  i: number;
  /** The page under the pointer, or -1 when not over a page (letting go removes it). */
  page: number;
  pos: number;
}

interface Settings {
  rulers: boolean;
  grid: boolean;
  snap: boolean;
  unit: RulerUnit;
  /** Grid spacing in `unit`. */
  gridStep: number;
}

interface LayoutAids extends Settings {
  /** Guides of each tab (by tab id). */
  guides: Record<string, Guides>;
  drag: GuideDrag | null;
  /** The lines something snapped to, shown on that page while it is dragged. */
  snapped: { page: number; x?: number; y?: number } | null;
}

const KEY = 'pdf-xploder.layoutAids';

function load(): Settings {
  const unit = defaultUnit(typeof navigator === 'undefined' ? undefined : navigator.language);
  const base: Settings = { rulers: false, grid: false, snap: true, unit, gridStep: GRID_STEPS[unit][0] };
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    const out = { ...base, ...v };
    if (!(out.unit in POINTS_PER)) out.unit = base.unit;
    if (!(typeof out.gridStep === 'number' && out.gridStep > 0)) out.gridStep = GRID_STEPS[out.unit][0];
    return out;
  } catch {
    return base;
  }
}

export const useLayoutAids = create<LayoutAids>()(() => ({ ...load(), guides: {}, drag: null, snapped: null }));

export function setLayoutAids(patch: Partial<Settings>): void {
  // Another unit: the grid takes that unit's usual spacing.
  if (patch.unit && patch.gridStep === undefined && patch.unit !== useLayoutAids.getState().unit) patch = { ...patch, gridStep: GRID_STEPS[patch.unit][0] };
  useLayoutAids.setState(patch);
  const { rulers, grid, snap, unit, gridStep } = useLayoutAids.getState();
  try {
    localStorage.setItem(KEY, JSON.stringify({ rulers, grid, snap, unit, gridStep }));
  } catch {
    /* storage unavailable: the change lasts for this visit */
  }
}

export const toggleRulers = () => setLayoutAids({ rulers: !useLayoutAids.getState().rulers });
export const toggleGrid = () => setLayoutAids({ grid: !useLayoutAids.getState().grid });
export const toggleSnap = () => setLayoutAids({ snap: !useLayoutAids.getState().snap });

const NO_GUIDES: Guides = { x: [], y: [] };

/** The guides of the document shown. */
export function useGuides(): Guides {
  const tab = useStore((s) => s.activeTab);
  return useLayoutAids((a) => a.guides[tab] ?? NO_GUIDES);
}

function setGuides(f: (g: Guides) => Guides): void {
  const tab = useStore.getState().activeTab;
  useLayoutAids.setState((a) => ({ guides: { ...a.guides, [tab]: f(a.guides[tab] ?? NO_GUIDES) } }));
}

/** Put a guide in, or move guide `i` (-1: a new one). Rounded to a hundredth of a point. */
export function placeGuide(axis: 'x' | 'y', i: number, pos: number): void {
  const at = Math.round(pos * 100) / 100;
  setGuides((g) => {
    const list = [...g[axis]];
    if (i >= 0 && i < list.length) list[i] = at;
    else list.push(at);
    return { ...g, [axis]: list };
  });
}

export function removeGuide(axis: 'x' | 'y', i: number): void {
  setGuides((g) => ({ ...g, [axis]: g[axis].filter((_, k) => k !== i) }));
}

export function clearGuides(): void {
  setGuides(() => NO_GUIDES);
}

export function hasGuides(): boolean {
  const g = useLayoutAids.getState().guides[useStore.getState().activeTab];
  return !!g && g.x.length + g.y.length > 0;
}

/** Grid spacing in points (0 when the grid is hidden). */
export function gridPoints(a: Pick<Settings, 'grid' | 'gridStep' | 'unit'> = useLayoutAids.getState()): number {
  return a.grid ? a.gridStep * POINTS_PER[a.unit] : 0;
}

/** Leave out of the targets: the annotation or form field being dragged, or extra boxes (other objects). */
export interface SnapContext {
  annotation?: string;
  field?: { name: string; widget: number };
  /** Further boxes to line up with (the page's content objects, in ContentLayer). */
  boxes?: VRect[];
  /** Leave out the annotations and form fields (to line up content objects only with content). */
  onlyBoxes?: boolean;
}

/**
 * What can be snapped to on a page: the guides, the page's edges and middle, the other
 * comments and form fields on it, and the grid when it is shown.
 */
export function snapTargets(page: number, geom: PageGeom, ctx: SnapContext = {}): SnapTargets {
  const s = useStore.getState();
  const a = useLayoutAids.getState();
  const g = a.guides[s.activeTab] ?? NO_GUIDES;
  const { width, height } = viewSize(geom);
  const boxes: VRect[] = [...(ctx.boxes ?? [])];
  if (!ctx.onlyBoxes) {
    const pageId = s.pageIds[page];
    for (const an of (pageId && s.annotations[pageId]) || []) {
      if (an.id === ctx.annotation || an.type === 'highlight' || an.type === 'underline' || an.type === 'strikeout') continue;
      try {
        boxes.push(viewBounds(an, geom));
      } catch {
        /* an annotation without a usable shape */
      }
    }
    for (const f of s.fields) {
      f.widgets.forEach((w, i) => {
        if (w.page !== page || (ctx.field?.name === f.name && ctx.field.widget === i)) return;
        boxes.push(pdfRectToView(geom, w.rect));
      });
    }
  }
  const lines = boxLines(boxes);
  return { xs: [...g.x, 0, width / 2, width, ...lines.xs], ys: [...g.y, 0, height / 2, height, ...lines.ys], grid: gridPoints(a) };
}

/** How close (in screen pixels) something must come to a line to snap to it. */
export const SNAP_PX = 6;

/** Whether this pointer event snaps: snapping is on and Ctrl (⌘ on a Mac) is not held. */
export function snapsNow(e: { ctrlKey?: boolean; metaKey?: boolean }): boolean {
  return useLayoutAids.getState().snap && !e.ctrlKey && !e.metaKey;
}

function show(page: number, r: Snapped): void {
  const next = r.x === undefined && r.y === undefined ? null : { page, x: r.x, y: r.y };
  const cur = useLayoutAids.getState().snapped;
  if (cur?.page !== next?.page || cur?.x !== next?.x || cur?.y !== next?.y) useLayoutAids.setState({ snapped: next });
}

/** Snap a box being moved on a page; shows the lines it lines up with. Returns the shift to apply. */
export function snapMovedBox(page: number, geom: PageGeom, box: VRect, scale: number, e: { ctrlKey?: boolean; metaKey?: boolean }, ctx?: SnapContext): Pt {
  if (!snapsNow(e)) {
    endSnap();
    return { x: 0, y: 0 };
  }
  const r = snapBox(box, snapTargets(page, geom, ctx), SNAP_PX / scale);
  show(page, r);
  return { x: r.dx, y: r.dy };
}

/** Snap a point being placed or dragged (a corner, an end of a line); shows the lines. */
export function snapPagePoint(page: number, geom: PageGeom, p: Pt, scale: number, e: { ctrlKey?: boolean; metaKey?: boolean }, ctx?: SnapContext): Pt {
  if (!snapsNow(e)) {
    endSnap();
    return p;
  }
  const r = snapPoint(p, snapTargets(page, geom, ctx), SNAP_PX / scale);
  show(page, r);
  return { x: p.x + r.dx, y: p.y + r.dy };
}

/** The drag is over: hide the snap lines. */
export function endSnap(): void {
  if (useLayoutAids.getState().snapped) useLayoutAids.setState({ snapped: null });
}
