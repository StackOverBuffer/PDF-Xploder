import { useEffect, useState } from 'react';
import { Modal, useDialog } from './Dialogs';
import { useStore } from '../store/store';
import { useCan } from '../store/permissions';
import { applyRedactions } from '../store/commands';
import { checkHiddenContent, markHidden, removeHidden, removeOlderVersions, type HiddenReport } from '../store/hiddenContentCommands';
import { HIDDEN_KINDS, type HiddenKind } from '../lib/hiddenContent';
import { tf, useLang, useT } from '../lib/i18n';

const KIND_TEXT: Record<HiddenKind, [label: string, hint: string]> = {
  covered: ['Text under boxes or pictures', 'A box or picture is drawn over the text, but the text is still there: it can be selected, copied and searched.'],
  coveredByComment: ['Text under comments', 'A filled box or picture comment covers the text. Removing or moving the comment shows it again.'],
  marked: ['Text under redaction marks not yet applied', 'The marks only cover the text until the redactions are applied.'],
  white: ['White text', 'White text on a white page: invisible, but in the file.'],
  tiny: ['Tiny text', 'Text smaller than one point, too small to read.'],
  offPage: ['Text outside the page', 'Text placed beyond the edges of the visible page.'],
  invisible: ['Invisible text', 'Text drawn invisibly that is not the text layer of a scan.'],
  hiddenLayer: ['Text on hidden layers', 'Text on layers that are switched off when the document opens.'],
};

const SAMPLES = 5;

/** Protect › Hidden content: check for text and versions the pages do not show, before sharing. */
export function HiddenContentDialog({ close }: { close: () => void }) {
  const t = useT();
  const lang = useLang((l) => l.lang);
  const docVersion = useStore((s) => s.docVersion);
  const dirty = useStore((s) => s.dirty);
  const goToPage = useStore((s) => s.goToPage);
  const canModify = useCan('modify');
  const canAnnotate = useCan('annotate');
  const show = useDialog((d) => d.show);
  const [report, setReport] = useState<HiddenReport | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setReport(null);
    checkHiddenContent().then((r) => live && setReport(r)).catch((e) => live && setError(String((e as Error).message ?? e)));
    return () => {
      live = false;
    };
    // Comments (redaction marks, boxes) change `dirty` without a new document version.
  }, [docVersion, dirty, lang]);

  const groups = HIDDEN_KINDS.map((k) => [k, report?.items.filter((i) => i.kind === k) ?? []] as const).filter(([, l]) => l.length);
  const nothing = report && !groups.length && !report.versions;
  const removable = groups.map(([k]) => k).filter((k) => k !== 'marked');
  return (
    <Modal
      title={t('Hidden content')}
      onClose={close}
      wide
      footer={
        <>
          <button title={t('Remove scripts, form submission, attachments, metadata and hidden data')} onClick={() => show('sanitize')}>{t('Sanitize…')}</button>
          {removable.length > 1 && <button disabled={!canModify} onClick={() => removeHidden(removable)}>{t('Remove all hidden text')}</button>}
          <button className="primary" onClick={close}>{t('Close')}</button>
        </>
      }
    >
      <p className="muted small">{t('Text and data that the pages do not show, but that anyone who gets the file can copy out of it.')}</p>
      {error ? <p className="error-text">{t(error)}</p> : !report ? <p className="muted">{t('Checking…')}</p> : nothing ? (
        <p className="ok-text">✓ {t('No hidden text or older versions found.')}</p>
      ) : (
        <ul className="a11y-results hidden-results">
          {groups.map(([kind, list]) => (
            <li key={kind} className="a11y-warn">
              <span className="a11y-icon" aria-hidden>!</span>
              <div>
                <div className="a11y-label">{t(KIND_TEXT[kind][0])} ({list.length})</div>
                <div className="muted small">{t(KIND_TEXT[kind][1])}</div>
                <ul className="hidden-samples small">
                  {list.slice(0, SAMPLES).map((f, i) => (
                    <li key={i}>
                      <button className="link" onClick={() => goToPage(f.page, f.rects[0] ? f.rects[0].y + f.rects[0].h : undefined)}>{tf('Page {n}', { n: f.page + 1 })}</button>{' '}
                      “{f.text.length > 80 ? `${f.text.slice(0, 80)}…` : f.text}”
                    </li>
                  ))}
                  {list.length > SAMPLES && <li className="muted">{tf('and {n} more', { n: list.length - SAMPLES })}</li>}
                </ul>
              </div>
              <div className="hidden-actions">
                {kind === 'marked' ? (
                  <button disabled={!canModify} onClick={() => { close(); applyRedactions(); }}>{t('Apply redactions')}</button>
                ) : (
                  <>
                    <button disabled={!canModify} title={t('Delete the hidden text from the page; everything visible stays as it is.')} onClick={() => removeHidden([kind])}>{t('Remove')}</button>
                    <button disabled={!canAnnotate} title={t('Mark the text for redaction, to check the marks and apply them.')} onClick={() => markHidden(list)}>{t('Mark for redaction')}</button>
                  </>
                )}
              </div>
            </li>
          ))}
          {report.versions > 0 && (
            <li className="a11y-warn">
              <span className="a11y-icon" aria-hidden>!</span>
              <div>
                <div className="a11y-label">{tf('Older versions in the file ({n})', { n: report.versions })}</div>
                <div className="muted small">
                  {t('The file was saved by adding changes to its end, so earlier versions are still inside. Other programs can open them.')}
                  {report.signed && ` ${t('Signing adds a version too; removing the older versions invalidates the signatures.')}`}
                </div>
                {report.olderText.length > 0 && (
                  <>
                    <div className="small">{t('Text only the older versions have:')}</div>
                    <ul className="hidden-samples small">
                      {report.olderText.slice(0, SAMPLES).map((o, i) => (
                        <li key={i}>{tf('Version {v}, page {n}', { v: o.version, n: o.page + 1 })}: “{o.text.length > 80 ? `${o.text.slice(0, 80)}…` : o.text}”</li>
                      ))}
                      {report.olderText.length > SAMPLES && <li className="muted">{tf('and {n} more', { n: report.olderText.length - SAMPLES })}</li>}
                    </ul>
                  </>
                )}
              </div>
              <div className="hidden-actions">
                <button disabled={!canModify} onClick={removeOlderVersions}>{t('Remove')}</button>
              </div>
            </li>
          )}
        </ul>
      )}
      {report && groups.some(([k]) => k !== 'marked') && (
        <p className="muted small">{t('Remove deletes only the hidden text and keeps the page as it looks. Redaction turns the marked pages into images.')}</p>
      )}
      <p className="muted small">{t('Metadata, attachments and scripts are not listed here: use Sanitize for those.')}</p>
    </Modal>
  );
}
