import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useStore } from '../store/store';
import { useCan, useDeniedReason } from '../store/permissions';
import { ANNOT_LABELS, annotSummary } from '../lib/annotGeom';
import { flattenAnnotations } from '../store/commands';
import { formatDateTime, tf, tooltip, useT } from '../lib/i18n';
import { hasPopup } from '../lib/popups';
import { setPopupOpen } from '../store/popups';
import type { ReviewStatus } from '../lib/types';
import { setStatus } from '../lib/reviewStatus';

const STATUSES: ReviewStatus[] = ['Accepted', 'Rejected', 'Cancelled', 'Completed', 'Reopened'];

export function CommentsPanel() {
  const t = useT();
  const pageIds = useStore((s) => s.pageIds);
  const annotations = useStore((s) => s.annotations);
  const geoms = useStore((s) => s.geoms);
  const selected = useStore((s) => s.selected);
  const editable = useCan('annotate');
  const canFlatten = useCan('modify');
  const whyFlatten = useDeniedReason('modify');
  const total = pageIds.reduce((n, id) => n + (annotations[id]?.length ?? 0), 0);
  // '' = every comment, 'none' = the ones without a review status.
  const [filter, setFilter] = useState<'' | ReviewStatus | 'none'>('');
  const matches = (a: { status?: ReviewStatus }) => filter === '' || (filter === 'none' ? !a.status : a.status === filter);

  return (
    <div className="panel">
      <div className="panel-title">
        {t('Comments')} <span className="muted">({total})</span>
        <button className="small-btn" disabled={!canFlatten || !total} onClick={flattenAnnotations} title={tooltip(t('Burn all annotations into the page content'), undefined, whyFlatten ?? (!total && t('There are no comments yet')))}>{t('Flatten all')}</button>
      </div>
      {total > 0 && (
        <div className="panel-toolbar">
          <label className="muted small" htmlFor="comment-status-filter">{t('Show')}</label>
          <select
            id="comment-status-filter"
            className="status-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value as '' | ReviewStatus | 'none')}
            title={t('Show only comments with this review status')}
          >
            <option value="">{t('All')}</option>
            <option value="none">{t('Not reviewed')}</option>
            {STATUSES.map((s) => <option key={s} value={s}>{t(s)}</option>)}
          </select>
        </div>
      )}
      {total === 0 && <p className="muted pad">{t('No comments yet. Use the Comment tab to highlight, draw, or add notes.')}</p>}
      {total > 0 && filter !== '' && !pageIds.some((id) => (annotations[id] ?? []).some(matches)) && <p className="muted pad">{t('No comments with this review status.')}</p>}
      <div className="comment-list">
        {pageIds.map((pid, i) => {
          const list = (annotations[pid] ?? []).filter(matches);
          if (!list.length) return null;
          return (
            <div key={pid}>
              <div className="comment-page">{tf('Page {n}', { n: i + 1 })}</div>
              {list.map((a) => {
                const summary = annotSummary(a);
                return (
                  <div
                    key={a.id}
                    className={`comment ${selected?.id === a.id ? 'selected' : ''}`}
                    onClick={() => {
                      const s = useStore.getState();
                      s.setTool('select');
                      s.select({ pageId: pid, id: a.id });
                      const anchor = 'rect' in a ? { x: a.rect.x, y: a.rect.y + a.rect.h } : 'rects' in a ? { x: a.rects[0].x, y: a.rects[0].y + a.rects[0].h } : 'at' in a ? a.at : 'p1' in a ? a.p1 : 'vertices' in a ? a.vertices[0] : a.paths[0]?.[0];
                      // goToPage takes a user-space y; for rotated pages fall back to the page top.
                      s.goToPage(i, anchor && geoms[i].rotation === 0 ? anchor.y : undefined);
                    }}
                    onDoubleClick={() => hasPopup(a) && setPopupOpen(pid, a.id, true, { focus: true })}
                  >
                    <span className="swatch" style={{ background: a.type === 'redact' ? '#000' : a.color }} />
                    <div className="comment-body">
                      <div className="comment-head">
                        <b>{a.subject ?? t(ANNOT_LABELS[a.type])}</b>
                        <span className="muted small">{a.author} · {formatDateTime(a.createdAt)}</span>
                      </div>
                      {summary && <div className="comment-text">{a.type === 'image' ? t(summary) : summary}</div>}
                      {a.comment && <div className="comment-text reply">{a.comment}</div>}
                      {a.replies?.map((r) => (
                        <div key={r.id} className="comment-reply">
                          <span className="muted small">{r.author} · {formatDateTime(r.createdAt)}</span>
                          <div className="comment-text">{r.text}</div>
                        </div>
                      ))}
                      {editable && (
                        <div className="comment-actions">
                          <select
                            className="small-btn status-select"
                            value={a.status ?? ''}
                            title={t('Review status')}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              const st = useStore.getState();
                              st.updateAnnotation(pid, a.id, setStatus(a, (e.target.value || undefined) as ReviewStatus | undefined, st.author));
                            }}
                          >
                            <option value="">{t('Not reviewed')}</option>
                            {STATUSES.map((s) => <option key={s} value={s}>{t(s)}</option>)}
                          </select>
                          <button className="icon-btn" title={t('Delete')} onClick={(e) => { e.stopPropagation(); useStore.getState().deleteAnnotation(pid, a.id); }}>
                            <Trash2 size={14} />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
