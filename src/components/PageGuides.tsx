/**
 * The grid, guides and snap lines drawn on a page (see GuideLayer.tsx). Loaded the first time
 * any of them shows, with its styles, so pages that show none cost nothing at startup.
 */
import { gridPoints, placeGuide, removeGuide, useGuides, useLayoutAids } from '../store/layoutAids';
import { POINTS_PER, rulerLabel } from '../lib/snap';
import { useLang, useT } from '../lib/i18n';
import { useContextMenu } from './Menu';
import { guideAt, layoutAidsMenu } from './GuideLayer';
import './PageGuides.css';

/** On a page: the grid, the guides (which can be moved, or dragged off the page to remove them) and the snap lines. */
export function PageGuides({ index, scale, width, height }: { index: number; scale: number; width: number; height: number }) {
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
