/** Insert › Image › From web address: the image is downloaded by the browser and hangs on the pointer until a click places it. */
import { useEffect, useRef, useState } from 'react';
import { Modal } from './Dialogs';
import { fill, useT } from '../lib/i18n';
import { fetchImageFromUrl, imageNameFromUrl, imageUrlMessage, ImageUrlError, parseImageUrl } from '../lib/imageUrl';
import { holdImage } from '../store/commands';

export function ImageUrlDialog({ close }: { close: () => void }) {
  const t = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const url = parseImageUrl(text);

  const load = async () => {
    if (!url) return setError(t(imageUrlMessage(new ImageUrlError('invalid'))));
    abort.current?.abort();
    const ctl = (abort.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      const blob = await fetchImageFromUrl(url, { signal: ctl.signal });
      try {
        await holdImage(blob, imageNameFromUrl(url));
      } catch {
        throw new ImageUrlError('notImage');
      }
      close();
    } catch (e) {
      if (ctl.signal.aborted) return;
      setError(fill(t(imageUrlMessage(e)), { status: e instanceof ImageUrlError ? (e.status ?? '') : '' }));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('Insert image from web address')}
      onClose={close}
      footer={<><span className="muted small print-hint">{t('Then click on the page to place the image.')}</span><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!text.trim() || busy} onClick={load}>{busy ? t('Loading image…') : t('Insert')}</button></>}
    >
      <label className="row"><span>{t('Web address')}</span>
        <input
          type="url"
          autoFocus
          spellCheck={false}
          placeholder="https://"
          value={text}
          aria-invalid={!!error}
          aria-describedby="image-url-note"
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
        ? <p className="error-text small" role="alert" id="image-url-note">{error}</p>
        : <p className="muted small" id="image-url-note">{t('Only websites that allow it can be loaded from. If an image does not load, copy it in your browser (right-click › Copy image) and paste it here with Ctrl+V.')}</p>}
    </Modal>
  );
}
