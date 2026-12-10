/**
 * Form › Tab order: the order the Tab key moves through the fields of the current page.
 * Rows, columns and document structure are standard PDF settings (/Tabs); "As listed"
 * keeps the order set here by hand (the order of the page's annotations).
 */
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { setTabOrder } from '../store/commands';
import { tabSequence, type TabMode } from '../lib/forms';
import { pdfRectToView } from '../lib/geometry';
import { tf, useT } from '../lib/i18n';
import { useTabNumbers } from '../store/tabOrderView';
import './TabOrderPanel.css';

const MODES: [TabMode, string][] = [
  ['row', 'By rows (left to right, top to bottom)'],
  ['column', 'By columns (top to bottom, left to right)'],
  ['structure', 'By document structure'],
  ['manual', 'As listed (set by hand)'],
];

export function TabOrderPanel() {
  const t = useT();
  const page = useStore((s) => s.currentPage);
  const fields = useStore((s) => s.fields);
  const geom = useStore((s) => s.geoms[s.currentPage]);
  const canDesign = useCan('designForms');
  const show = useTabNumbers((s) => s.show);
  const setShow = useTabNumbers((s) => s.set);
  const seq = tabSequence(fields, page, geom ? (r) => pdfRectToView(geom, r) : undefined);
  const mode = fields.flatMap((f) => f.widgets).find((w) => w.page === page)?.tabs ?? 'manual';
  if (!seq.length) return null;

  const move = (i: number, by: number) => {
    const ids = seq.map((s) => s.id);
    const j = i + by;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    void setTabOrder(page, 'manual', ids);
  };

  return (
    <div className="prop-group tab-order">
      <span className="prop-label">{tf('Tab order on page {n}', { n: page + 1 })}</span>
      <select value={mode} disabled={!canDesign} aria-label={t('Tab order')} onChange={(e) => {
        const m = e.target.value as TabMode;
        // Switching to "as listed" keeps the order Tab follows now, as the starting point.
        void setTabOrder(page, m, m === 'manual' ? seq.map((s) => s.id) : undefined);
      }}>
        {MODES.map(([m, label]) => <option key={m} value={m}>{t(label)}</option>)}
      </select>
      <label className="prop inline">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> {t('Show tab numbers on the fields')}
      </label>
      <ol className="tab-order-list">
        {seq.map((s, i) => (
          <li key={`${s.name}#${s.widget}`}>
            <b className="tab-order-no">{i + 1}</b>
            <span className="tab-order-name" title={s.name}>{s.name}</span>
            <button className="icon-btn" disabled={!canDesign || i === 0} title={t('Earlier in the tab order')} aria-label={tf('Move {name} up', { name: s.name })} onClick={() => move(i, -1)}><ArrowUp size={13} /></button>
            <button className="icon-btn" disabled={!canDesign || i === seq.length - 1} title={t('Later in the tab order')} aria-label={tf('Move {name} down', { name: s.name })} onClick={() => move(i, 1)}><ArrowDown size={13} /></button>
          </li>
        ))}
      </ol>
      {mode !== 'manual' && <p className="muted small">{t('Moving a field up or down switches this page to “As listed”.')}</p>}
    </div>
  );
}
