/**
 * The one page selection every dialog uses: All pages, Current page, Selected pages,
 * or a typed page range ("1-3, 5"), with the number of pages it comes to.
 */
import { useId, useState } from 'react';
import { useStore } from '../store/store';
import { rangeText } from '../lib/organize';
import { tf, tr, useT } from '../lib/i18n';
import { parseRange } from './Dialogs';

export type Scope = 'all' | 'current' | 'selected' | 'range';

/**
 * Where the selection starts:
 * - 'document' (work on the whole document): the thumbnail selection if several pages are selected, else all pages;
 * - 'target' (work on particular pages): the thumbnail selection, else the current page;
 * - a list of page indices: those pages as a range.
 */
export type ScopeStart = 'document' | 'target' | number[];

/** Whether a typed range means every page ("all", "alle" or nothing). */
export function isAllText(text: string): boolean {
  const r = text.trim().toLowerCase();
  return !r || r === 'all' || r === tr('all').toLowerCase();
}

/** Page indices (0-based) of a typed range in a document of `count` pages. */
export function rangePages(text: string, count: number): number[] {
  return isAllText(text) ? Array.from({ length: count }, (_, i) => i) : parseRange(text, count);
}

export interface PageScopeState {
  scope: Scope;
  setScope: (s: Scope) => void;
  range: string;
  setRange: (r: string) => void;
  /** The chosen pages, 0-based and in order. */
  pages: number[];
  /** Pages of another file (Insert from file) rather than of this document: no current or selected page. */
  fileCount?: number;
}

function initialScope(start: ScopeStart, fileCount?: number): Scope {
  if (fileCount !== undefined) return 'all';
  if (Array.isArray(start)) return start.length ? 'range' : 'all';
  const { selectedPages, currentPage } = useStore.getState();
  const several = selectedPages.length > 1 || (selectedPages.length === 1 && selectedPages[0] !== currentPage);
  if (several) return 'selected';
  return start === 'target' ? 'current' : 'all';
}

/** State of a page selection. Pass `fileCount` for the pages of another file. */
export function usePageScope(start: ScopeStart = 'document', fileCount?: number): PageScopeState {
  const docCount = useStore((s) => s.pageIds.length);
  const current = useStore((s) => s.currentPage);
  const selected = useStore((s) => s.selectedPages);
  const [scope, setScope] = useState<Scope>(() => initialScope(start, fileCount));
  const [range, setRange] = useState(() => (Array.isArray(start) ? rangeText(start) : ''));
  const count = fileCount ?? docCount;
  const pages =
    scope === 'all' ? Array.from({ length: count }, (_, i) => i)
    : scope === 'current' ? (fileCount === undefined ? [current] : [])
    : scope === 'selected' ? (fileCount === undefined ? [...selected].sort((a, b) => a - b) : [])
    : range.trim() ? rangePages(range, count) : [];
  return { scope, setScope, range, setRange, pages, fileCount };
}

/**
 * The radio buttons of a page selection, in a dialog row labelled `label`: "" keeps the label
 * column empty (under a Pages heading), null leaves it out (in a narrow column).
 */
export function PageScopePicker({ state, label = 'Pages', disabled }: { state: PageScopeState; label?: string | null; disabled?: boolean }) {
  const t = useT();
  const current = useStore((s) => s.currentPage);
  const selected = useStore((s) => s.selectedPages);
  const { scope, setScope, range, setRange, pages, fileCount } = state;
  // One name for the group, so the arrow keys move between its buttons.
  const name = useId();
  const own = fileCount === undefined;
  const radio = (s: Scope, text: string, off = false, title?: string) => (
    <label className="choice" title={title}>
      <input type="radio" name={name} checked={scope === s} disabled={disabled || off} onChange={() => setScope(s)} /> <span>{text}</span>
    </label>
  );
  return (
    <div className="row page-scope" role="radiogroup" aria-label={t(label || 'Pages')}>
      {label !== null && <span>{label && t(label)}</span>}
      <div className="page-scope-options">
        {radio('all', t('All pages'))}
        {own && radio('current', tf('Current page ({n})', { n: current + 1 }))}
        {own && radio('selected', tf('Selected pages ({n})', { n: selected.length }), !selected.length, selected.length ? undefined : t('No pages are selected in the thumbnail panel.'))}
        <div className="page-scope-range">
          <input type="radio" name={name} checked={scope === 'range'} disabled={disabled} aria-label={t('Page range')} onChange={() => setScope('range')} />
          <input
            aria-label={t('Page range')}
            value={range}
            disabled={disabled}
            placeholder={t('e.g. 1-3, 5')}
            onFocus={() => setScope('range')}
            onChange={(e) => {
              setScope('range');
              setRange(e.target.value);
            }}
          />
        </div>
        {!disabled && (
          <span className={pages.length ? 'muted small' : 'error-text small'} aria-live="polite">
            {pages.length ? tf('{n} page(s)', { n: pages.length }) : t('No pages chosen')}
          </span>
        )}
      </div>
    </div>
  );
}
