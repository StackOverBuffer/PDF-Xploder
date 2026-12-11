/** File › Open › From web address: the PDF is downloaded by the browser and opens in a new tab. */
import { useEffect, useRef, useState } from 'react';
import { Modal } from './Dialogs';
import { fill, useT } from '../lib/i18n';
import { ImageUrlError } from '../lib/imageUrl';
import { fetchPdfFromUrl, parsePdfUrl, pdfUrlMessage } from '../lib/pdfUrl';
import { openDownloadedPdf } from '../store/commands';

export function OpenUrlDialog({ close }: { close: () => void }) {
  const t = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const load = async () => {
    const url = parsePdfUrl(text);
    if (!url) return setError(t(pdfUrlMessage(new ImageUrlError('invalid'))));
    abort.current?.abort();
    const ctl = (abort.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      const file = await fetchPdfFromUrl(url, { signal: ctl.signal });
      close();
      await openDownloadedPdf(file.bytes, file.name);
    } catch (e) {
      if (ctl.signal.aborted) return;
      setError(fill(t(pdfUrlMessage(e)), { status: e instanceof ImageUrlError ? (e.status ?? '') : '' }));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('Open from web address')}
      onClose={close}
      footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!text.trim() || busy} onClick={load}>{busy ? t('Downloading…') : t('Open')}</button></>}
    >
      <label className="row"><span>{t('Web address')}</span>
        <input
          type="url"
          autoFocus
          spellCheck={false}
          placeholder="https://"
          value={text}
          aria-invalid={!!error}
          aria-describedby="open-url-note"
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && text.trim() && !busy) {
              e.preventDefault();
              void load();
            }
          }}
        />
      </label>
      {error
        ? <p className="error-text small" role="alert" id="open-url-note">{error}</p>
        : <p className="muted small" id="open-url-note">{t('The PDF is downloaded by your browser and opens in a new tab. Only websites that allow it can be loaded from. If a file does not load, download it in your browser and open it here.')}</p>}
    </Modal>
  );
}
