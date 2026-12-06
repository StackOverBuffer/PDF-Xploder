/**
 * Review of detected form fields (Form › Detect fields): dashed boxes with a type badge
 * on the pages, and a list to rename, retype, accept or reject them.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { pdfRectToView, viewSize } from '../lib/geometry';
import { tf, useT } from '../lib/i18n';
import type { Proposal, ProposalKind } from '../lib/formDetect';
import { KIND_LABELS, acceptProposals, endReview, rejectProposals, selectProposal, updateProposal, useReview } from '../store/fieldDetect';
import './FieldDetect.css';

const KINDS: ProposalKind[] = ['text', 'date', 'checkbox', 'radio', 'signature'];
const SYMBOL: Partial<Record<ProposalKind, string>> = { checkbox: '☑', radio: '◉' };

/** The page elements on screen (pages mount and unmount while scrolling, in every pane). */
function usePageElements(): HTMLElement[] {
  const [els, setEls] = useState<HTMLElement[]>([]);
  useEffect(() => {
    let frame = 0;
    const scan = () => {
      frame = 0;
      const now = Array.from(document.querySelectorAll<HTMLElement>('.viewer .page[data-index]'));
      setEls((old) => (old.length === now.length && old.every((e, i) => e === now[i]) ? old : now));
    };
    const mo = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(scan);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    scan();
    return () => {
      mo.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return els;
}

function Boxes({ el, index, proposals, selected }: { el: HTMLElement; index: number; proposals: Proposal[]; selected: string | null }) {
  const geom = useStore((s) => s.geoms[index]);
  // Follow the zoom (each pane of a split view has its own).
  useStore((s) => s.scale);
  useStore((s) => s.docVersion);
  const canDesign = useCan('designForms');
  const t = useT();
  if (!geom) return null;
  const scale = el.clientWidth / viewSize(geom).width || 1;
  return (
    <div className="fp-layer">
      {proposals.map((p) => {
        const v = pdfRectToView(geom, p.rect);
        const on = p.id === selected;
        return (
          <div
            key={p.id}
            className={`fp-box fp-${p.kind} ${on ? 'selected' : ''}`}
            style={{ left: v.left * scale, top: v.top * scale, width: v.width * scale, height: v.height * scale }}
            title={`${p.name} (${t(KIND_LABELS[p.kind])})`}
            onPointerDown={(e) => {
              e.stopPropagation();
              selectProposal(p.id);
            }}
            onDoubleClick={() => canDesign && acceptProposals([p.id])}
          >
            {/* Small boxes get a symbol, so badges of neighbouring check boxes do not overlap. */}
            <span className="fp-badge">{on || !SYMBOL[p.kind] ? `${t(KIND_LABELS[p.kind])}${on ? `: ${p.name}` : ''}` : SYMBOL[p.kind]}</span>
            {on && canDesign && (
              <span className="fp-actions" onPointerDown={(e) => e.stopPropagation()}>
                <button title={t('Accept')} onClick={() => acceptProposals([p.id])}><Check size={12} /></button>
                <button title={t('Reject')} onClick={() => rejectProposals([p.id])}><X size={12} /></button>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Name input that commits on blur or Enter. */
function NameInput({ p }: { p: Proposal }) {
  const [v, setV] = useState(p.name);
  useEffect(() => setV(p.name), [p.name]);
  const t = useT();
  return (
    <input
      className="fp-name"
      aria-label={t('Field name')}
      value={v}
      onFocus={() => selectProposal(p.id, true)}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== p.name && updateProposal(p.id, { name: v })}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  );
}

function Panel({ proposals, selected }: { proposals: Proposal[]; selected: string | null }) {
  const t = useT();
  const canDesign = useCan('designForms');
  useEffect(() => {
    if (selected) document.getElementById(`fp-row-${selected}`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  // Below the ribbon, over the right of the workspace.
  const [top, setTop] = useState(150);
  useEffect(() => {
    const measure = () => setTop((document.querySelector('.workspace')?.getBoundingClientRect().top ?? 142) + 8);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  return (
    <section className="fp-panel" aria-label={t('Detected fields')} style={{ '--fp-top': `${top}px` } as React.CSSProperties}>
      <header>
        <b>{t('Detected fields')}</b> <span className="muted">({proposals.length})</span>
        <button className="fp-close" title={t('Close')} aria-label={t('Close')} onClick={endReview}><X size={14} /></button>
      </header>
      <p className="muted small">{t('Check the proposed fields on the pages. Accepted fields become real form fields; change a name or type first if needed.')}</p>
      <div className="fp-all">
        <button className="primary" disabled={!canDesign} onClick={() => acceptProposals(proposals.map((p) => p.id))}>{t('Accept all')}</button>
        <button onClick={() => rejectProposals(proposals.map((p) => p.id))}>{t('Reject all')}</button>
      </div>
      <ul className="fp-list">
        {proposals.map((p) => (
          <li key={p.id} id={`fp-row-${p.id}`} className={p.id === selected ? 'selected' : ''} onClick={() => selectProposal(p.id, true)}>
            <span className="fp-page muted small">{tf('p.{n}', { n: p.page + 1 })}</span>
            <NameInput p={p} />
            <select aria-label={t('Field type')} value={p.kind} onChange={(e) => updateProposal(p.id, { kind: e.target.value as ProposalKind })}>
              {KINDS.map((k) => <option key={k} value={k}>{t(KIND_LABELS[k])}</option>)}
            </select>
            <button title={t('Accept')} aria-label={t('Accept')} disabled={!canDesign} onClick={(e) => (e.stopPropagation(), acceptProposals([p.id]))}><Check size={13} /></button>
            <button title={t('Reject')} aria-label={t('Reject')} onClick={(e) => (e.stopPropagation(), rejectProposals([p.id]))}><X size={13} /></button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function FieldReview() {
  const review = useReview((r) => r.review);
  const pages = usePageElements();
  if (!review) return null;
  const { proposals, selected } = review;
  return (
    <>
      <Panel proposals={proposals} selected={selected} />
      {pages.map((el) => {
        const index = Number(el.dataset.index);
        const own = proposals.filter((p) => p.page === index);
        return own.length ? createPortal(<Boxes el={el} index={index} proposals={own} selected={selected} />, el, `${index}-${pages.indexOf(el)}`) : null;
      })}
    </>
  );
}
