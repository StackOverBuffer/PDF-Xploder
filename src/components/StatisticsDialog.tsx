/**
 * File › Statistics: word count, characters, lines, images and comments of the chosen
 * pages and of the selected text. Convert › To text: the pages' text as a .txt file.
 */
import { useEffect, useState } from 'react';
import { CheckRow, Modal, useDialog } from './Dialogs';
import { PageScopePicker, usePageScope } from './PageScope';
import { useStore } from '../store/store';
import { useCan, useDeniedReason } from '../store/permissions';
import { collectStatistics, exportText } from '../store/statsCommands';
import { countText, WORDS_PER_MINUTE, type Statistics, type TextCounts } from '../lib/docStats';
import { rangeText } from '../lib/organize';
import { tf, useLang, useT } from '../lib/i18n';

/** The text selected on the pages, if the selection is in a page's text layer. */
export function selectedPageText(): string {
  const sel = typeof window === 'undefined' ? null : window.getSelection();
  if (!sel || sel.isCollapsed) return '';
  const inText = (n: Node | null) => !!(n && (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement)?.closest('.textLayer'));
  return inText(sel.anchorNode) || inText(sel.focusNode) ? sel.toString() : '';
}

type Full = Statistics & { imagesKnown: boolean };

export function StatisticsDialog({ close }: { close: () => void }) {
  const t = useT();
  const lang = useLang((l) => l.lang);
  const ps = usePageScope('document');
  // Opened from the context menu of selected text, or with text still selected on the page.
  const [selection] = useState(() => {
    const p = useDialog.getState().payload;
    return (typeof p === 'string' ? p : selectedPageText()).trim();
  });
  const sel: TextCounts | null = selection ? countText(selection) : null;
  const [stats, setStats] = useState<Full | null>(null);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [copied, setCopied] = useState(false);
  const canCopy = useCan('copy');
  const whyCopy = useDeniedReason('copy');
  // Comments added or removed while the dialog is open count at once.
  const annotations = useStore((s) => s.annotations);
  const pdf = useStore((s) => s.pdf);
  const key = ps.pages.join(',');

  useEffect(() => {
    let stopped = false;
    setStats(null);
    if (!ps.pages.length) return;
    setProgress([0, ps.pages.length]);
    collectStatistics(ps.pages, (d, n) => !stopped && setProgress([d, n]), () => stopped).then((r) => {
      if (stopped) return;
      setProgress(null);
      setStats(r);
    });
    return () => {
      stopped = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ps.pages is a new array each render; key holds it.
  }, [key, annotations, pdf]);

  const num = (n: number) => n.toLocaleString(lang === 'de' ? 'de-DE' : 'en-US');
  const rows: [label: string, doc: string, sel?: string][] = stats
    ? [
        ['Pages', num(stats.pages)],
        ['Words', num(stats.words), sel ? num(sel.words) : undefined],
        ['Characters (with spaces)', num(stats.characters), sel ? num(sel.characters) : undefined],
        ['Characters (without spaces)', num(stats.charactersNoSpaces), sel ? num(sel.charactersNoSpaces) : undefined],
        ['Lines', num(stats.lines), sel ? num(sel.lines) : undefined],
        ['Images', stats.imagesKnown ? num(stats.images) : '–'],
        ['Comments', num(stats.comments)],
        ['Reading time', stats.readingMinutes ? tf('about {n} min', { n: stats.readingMinutes }) : '–', sel?.words ? tf('about {n} min', { n: Math.max(1, Math.round(sel.words / WORDS_PER_MINUTE)) }) : undefined],
      ]
    : [];

  const copy = () => {
    const head = [t('Statistics'), t('Chosen pages'), ...(sel ? [t('Selected text')] : [])].join('\t');
    const text = [head, ...rows.map(([label, a, b]) => [t(label), a, ...(sel ? [b ?? ''] : [])].join('\t'))].join('\n');
    void navigator.clipboard?.writeText(text).then(() => setCopied(true));
  };

  return (
    <Modal
      title={t('Statistics')}
      onClose={close}
      footer={
        <>
          <button disabled={!stats} onClick={copy}>{t(copied ? 'Copied' : 'Copy')}</button>
          <button disabled={!canCopy || !ps.pages.length} title={whyCopy ?? undefined} onClick={() => useDialog.getState().show('exportText', ps.pages)}>{t('Export text…')}</button>
          <button className="primary" onClick={close}>{t('Close')}</button>
        </>
      }
    >
      <PageScopePicker state={ps} />
      {!ps.pages.length ? null : !stats ? (
        <p className="muted" aria-live="polite">{progress && progress[1] > 1 ? tf('Counting… page {done} of {total}', { done: progress[0], total: progress[1] }) : t('Counting…')}</p>
      ) : (
        <>
          <table className="perm-summary doc-stats">
            <thead>
              <tr>
                <th />
                <th className="num">{ps.scope === 'all' ? t('Document') : t('Chosen pages')}</th>
                {sel && <th className="num">{t('Selected text')}</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map(([label, a, b]) => (
                <tr key={label}>
                  <td>{t(label)}</td>
                  <td className="num">{a}</td>
                  {sel && <td className="num">{b ?? ''}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          {stats.pagesWithoutText.length > 0 && (
            <p className="muted small">
              {tf('No text on {n} page(s) ({pages}). Scanned pages get their text with OCR (Convert › OCR Pages); after that, their words are counted too.', { n: stats.pagesWithoutText.length, pages: rangeText(stats.pagesWithoutText) })}
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

export function ExportTextDialog({ close }: { close: () => void }) {
  const t = useT();
  const [start] = useState(() => {
    const p = useDialog.getState().payload;
    return Array.isArray(p) ? (p as number[]) : ('document' as const);
  });
  const ps = usePageScope(start);
  const [pageNumbers, setPageNumbers] = useState(true);
  const ok = () => {
    close();
    void exportText(ps.pages, { pageNumbers });
  };
  return (
    <Modal title={t('Export as text')} onClose={close} footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!ps.pages.length} onClick={ok}>{t('Export')}</button></>}>
      <PageScopePicker state={ps} />
      <CheckRow checked={pageNumbers} onChange={setPageNumbers}>{t('Start each page with its page number')}</CheckRow>
      <p className="muted small">{t('Saves the text of the pages as a plain text file (UTF-8), line by line as on the page. Pictures, layout and fonts are left out.')}</p>
    </Modal>
  );
}
