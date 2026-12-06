/**
 * Organize › Divide Pages: glue between its dialog, the store and lib/divide.ts. Loaded
 * with the Organize dialogs, not at start-up.
 */
import { org } from '../lib/worker';
import { findGutter, partIndexOf, type DivideOptions } from '../lib/divide';
import { renderToCanvas } from '../lib/pdfjs';
import { viewToPdf } from '../lib/geometry';
import { viewBounds } from '../lib/annotGeom';
import { tr } from '../lib/i18n';
import type { Annotation } from '../lib/types';
import { reportProgress, uid, useStore } from './store';
import { requirePermission } from './permissions';
import { trf } from './organizeCommands';

const S = () => useStore.getState();

/** The gutter of a two-page spread on a small rendering of page `i`, as a fraction of its width (null: none found). */
export async function detectGutter(i: number): Promise<number | null> {
  const page = await S().pdf!.getPage(i + 1);
  const vp = page.getViewport({ scale: 1 });
  const canvas = await renderToCanvas(page, Math.min(2, 500 / vp.width));
  const img = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
  // Let the canvas go now: dividing hundreds of spreads renders one per page.
  canvas.width = canvas.height = 0;
  return findGutter(img.data, img.width, img.height);
}

/**
 * Divide pages into parts (Organize › Divide Pages): each part becomes a page. With
 * `atGutter`, left/right halves are cut where the gutter of each spread is found.
 * Comments go to the part that holds their centre.
 */
export async function dividePageList(pages: number[], o: DivideOptions, atGutter: boolean) {
  if (!pages.length) return S().notify(tr('No pages match.'), 'error');
  if (!requirePermission('assemble')) return;
  await S().run(tr('Dividing pages…'), async () => {
    const gutters: Record<number, number> = {};
    if (atGutter && o.mode === 'leftRight') {
      for (const [k, i] of pages.entries()) {
        reportProgress(k, pages.length);
        const f = await detectGutter(i);
        if (f !== null) gutters[i] = f;
      }
    }
    const res = await org.dividePages(S().bytes!, pages, o, gutters);
    const s = S();
    const ids: string[] = [];
    const annotations = { ...s.annotations };
    let made = 0;
    res.parts.forEach((parts, j) => {
      const id = s.pageIds[j];
      if (!parts) return ids.push(id);
      const own = parts.map((_, k) => (k ? uid('page') : id));
      ids.push(...own);
      made += parts.length;
      const g = s.geoms[j];
      const buckets: Annotation[][] = parts.map(() => []);
      for (const a of s.annotations[id] ?? []) {
        const v = viewBounds(a, g);
        buckets[partIndexOf(parts, viewToPdf(g, { x: v.left + v.width / 2, y: v.top + v.height / 2 }))].push(a);
      }
      own.forEach((pid, k) => {
        if (buckets[k].length) annotations[pid] = buckets[k];
        else delete annotations[pid];
      });
    });
    await s.commitBytes(res.bytes, ids, annotations);
    S().setSelectedPages([]);
    S().notify(trf('Divided {n} page(s) into {m} pages.', { n: new Set(pages).size, m: made }), 'info', { undo: true });
  });
}
