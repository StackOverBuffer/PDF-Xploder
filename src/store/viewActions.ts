/** Zooming around a point or into a box (Zoom tool, context menu). */
import { useStore } from './store';
import { activeViewer } from '../lib/activeViewer';
import { layoutNow } from './reading';
import { stepPage } from '../lib/viewLayout';
import { viewSize, viewToPdf, type VRect } from '../lib/geometry';
import type { Pt } from '../lib/types';
import { stepHistory, viewerPlace } from '../lib/viewHistory';

const S = () => useStore.getState();

/** After the next render, scroll so `p` (page view space, scale 1) is at the viewer's centre. */
function centreOn(page: number, p: Pt) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const viewer = activeViewer();
      const pageEl = viewer?.querySelector<HTMLElement>(`.page[data-index="${page}"]`);
      if (!viewer || !pageEl) return;
      const vr = viewer.getBoundingClientRect();
      const pr = pageEl.getBoundingClientRect();
      const scale = S().scale;
      viewer.scrollLeft += pr.left - vr.left + p.x * scale - viewer.clientWidth / 2;
      viewer.scrollTop += pr.top - vr.top + p.y * scale - viewer.clientHeight / 2;
    }),
  );
}

export function zoomAt(page: number, p: Pt, factor: number) {
  S().setScale(S().scale * factor);
  centreOn(page, p);
}

/** Zoom so that a box on the page fills the viewer. */
export function zoomToBox(page: number, box: VRect) {
  const viewer = activeViewer();
  if (!viewer || box.width < 1 || box.height < 1) return;
  const g = S().geoms[page];
  const fit = Math.min((viewer.clientWidth - 40) / box.width, (viewer.clientHeight - 40) / box.height);
  // Never zoom out past the whole page.
  const page1 = viewSize(g);
  S().setScale(Math.max(fit, Math.min(viewer.clientWidth / page1.width, 1) * 0.5));
  centreOn(page, { x: box.left + box.width / 2, y: box.top + box.height / 2 });
}

/** The page and user-space top of what is at the top of the viewer now (a bookmark target). */
export function currentViewTarget(): { page: number; y?: number } {
  const s = S();
  const page = s.currentPage;
  const viewer = activeViewer();
  const pageEl = viewer?.querySelector<HTMLElement>(`.page[data-index="${page}"]`);
  const g = s.geoms[page];
  if (!viewer || !pageEl || !g) return { page };
  const top = Math.max(0, (viewer.getBoundingClientRect().top - pageEl.getBoundingClientRect().top) / s.scale);
  const p = viewToPdf(g, { x: 0, y: top });
  // Destinations give a top only for upright pages.
  return g.rotation === 0 ? { page, y: Math.round(p.y) } : { page };
}

/** The next or previous view: one page, or one spread in the facing layouts (Page Down / Page Up). */
export function turnPage(dir: 1 | -1) {
  const s = S();
  const { pageLayout, coverPage } = layoutNow();
  s.goToPage(stepPage(s.currentPage, dir, s.pageIds.length, pageLayout, coverPage), undefined, { record: false });
}

/** Back (-1) or Forward (1) through the places jumped from (Alt+← / Alt+→). Returns whether it moved. */
export function stepView(dir: -1 | 1): boolean {
  const s = S();
  const ids = new Set(s.pageIds);
  const here = viewerPlace();
  const r = stepHistory(s.viewHistory, dir, here && s.pageIds[here.page] ? { pageId: s.pageIds[here.page], frac: here.frac } : null, (id) => ids.has(id));
  if (!r) return false;
  const page = s.pageIds.indexOf(r.to.pageId);
  useStore.setState({ viewHistory: r.history, currentPage: page, scrollRequest: { page, frac: r.to.frac, nonce: Math.random() } });
  return true;
}
