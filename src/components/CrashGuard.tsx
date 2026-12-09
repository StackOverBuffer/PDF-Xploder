/**
 * Keeps a crash in one part of the interface (a dialog, a side pane) from blanking the whole
 * app: that part is replaced by a notice that the documents are still open, with "Save a
 * copy", the error report to copy and a way to close it. Around the whole app, the notice
 * offers copies of every open document and a reload. Nothing is sent anywhere.
 */
import { Component, useState, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { useT } from '../lib/i18n';
import { CHUNK_ERROR, isChunkLoadError } from '../lib/errors';
import { crashReport } from '../lib/crashReport';
import { SOURCE_URL } from '../lib/project';
import { useStore } from '../store/store';
import { markFilesMissing, reloadForUpdate } from '../store/appUpdate';
import { flushSession } from '../store/session';
import { saveActiveCopy, saveAllCopies } from '../store/rescue';

type Kind = 'dialog' | 'pane' | 'app';

interface Props {
  /** Which part of the app this guards, for the error report ("dialog: ocr"). */
  area: string;
  kind: Kind;
  /** Close the failed part (the dialog, the pane). Not for the whole app. */
  onClose?: () => void;
  /** The close button's label, when closing means something else (the page view: "Try again"). */
  closeLabel?: string;
  /** Class of an <aside> to show the notice in, where the failed part brought its own (the Properties pane). */
  frame?: string;
  children: ReactNode;
}

interface State {
  error: unknown;
  componentStack: string | null;
}

export class CrashGuard extends Component<Props, State> {
  state: State = { error: null, componentStack: null };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error ?? new Error('Unknown error') };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`PDF-Xploder: ${this.props.area} crashed`, error);
    this.setState({ componentStack: info.componentStack ?? null });
    if (isChunkLoadError(error)) markFilesMissing();
  }

  private close = () => {
    this.setState({ error: null, componentStack: null });
    this.props.onClose?.();
  };

  render() {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    const { kind, area } = this.props;
    const panel = <CrashNotice kind={kind} area={area} error={error} componentStack={componentStack} close={kind === 'app' ? undefined : this.close} closeLabel={this.props.closeLabel} />;
    if (this.props.frame) return <aside className={this.props.frame}>{panel}</aside>;
    if (kind !== 'dialog') return panel;
    return (
      <div className="modal-backdrop">
        <div className="modal crash-modal" role="alertdialog" aria-modal="true">{panel}</div>
      </div>
    );
  }
}

function CrashNotice({ kind, area, error, componentStack, close, closeLabel = 'Close' }: { kind: Kind; area: string; error: unknown; componentStack: string | null; close?: () => void; closeLabel?: string }) {
  const t = useT();
  const hasDoc = useStore((s) => !!s.bytes);
  const tabCount = useStore((s) => s.tabs.length);
  const [saved, setSaved] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [report] = useState(() => crashReport({ area, error, componentStack }));
  const missing = isChunkLoadError(error);

  const saveCopy = async () => {
    try {
      const ok = kind === 'app' ? (await saveAllCopies()) > 0 : await saveActiveCopy();
      setSaved(ok ? t('Downloaded. Check your downloads folder.') : t('No document could be saved.'));
    } catch (e) {
      console.error('Saving a copy failed', e);
      setSaved(t('No document could be saved.'));
    }
  };
  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
    } catch {
      // No clipboard access: the text box below is selected for Ctrl+C.
      (document.querySelector('.crash-report') as HTMLTextAreaElement | null)?.select();
    }
  };
  const reload = async () => {
    if (missing) return reloadForUpdate();
    await flushSession().catch(() => false);
    location.reload();
  };

  const title = missing ? t('This part of the app could not be loaded') : kind === 'app' ? t('PDF-Xploder stopped working') : t('Something went wrong here');
  const text = missing
    ? t(CHUNK_ERROR)
    : kind === 'app'
      ? t('Your open documents are still in memory. Save copies of them, then reload the page: with the session backup on, they also come back by themselves.')
      : t('This part of the app stopped working, but your documents are still open and nothing was lost. To be safe, save a copy of the document.');

  return (
    <div className={`crash-notice ${kind}`} role="alert">
      <div className="crash-head">
        <AlertTriangle size={18} />
        <h2>{title}</h2>
        {close && <button className="icon-btn" onClick={close} aria-label={t(closeLabel)} title={t(closeLabel)}><X size={18} /></button>}
      </div>
      <p>{text}</p>
      <div className="crash-actions">
        {hasDoc && !missing && (
          <button className="primary" onClick={() => void saveCopy()}>{kind === 'app' && tabCount > 1 ? t('Save copies of all documents') : t('Save a copy')}</button>
        )}
        {(missing || kind === 'app') && <button className={missing ? 'primary' : ''} onClick={() => void reload()}><RefreshCw size={14} /> {t('Reload')}</button>}
        {!missing && <button onClick={() => void copyReport()}>{copied ? t('Copied') : t('Copy error report')}</button>}
        {close && <button onClick={close}>{t(closeLabel)}</button>}
      </div>
      {saved && <p className="muted small">{saved}</p>}
      {!missing && (
        <details className="crash-details">
          <summary>{t('Error report')}</summary>
          <p className="muted small">
            {t('It names the error, the part of the app and your browser; no document content. It is not sent anywhere: to report the problem, paste it into an issue on')}{' '}
            <a href={`${SOURCE_URL}/issues`} target="_blank" rel="noreferrer">GitHub</a>.
          </p>
          <textarea className="crash-report" readOnly rows={8} value={report} onFocus={(e) => e.currentTarget.select()} />
        </details>
      )}
    </div>
  );
}
