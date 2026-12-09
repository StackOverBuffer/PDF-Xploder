/** Convert › To image: save pages as PNG, JPEG, WebP or TIFF, one file or a ZIP of several. */
import { useState } from 'react';
import { Modal } from './Dialogs';
import * as cmd from '../store/commands';
import type { ImageFormat } from '../store/commands';
import { useT } from '../lib/i18n';
import { PageScopePicker, usePageScope } from './PageScope';

/** Whether the browser can encode WebP at all (Chrome and Edge can, Firefox cannot). */
export function webpSupported(): boolean {
  // Guarded for the node tests, which never build a canvas.
  return typeof document !== 'undefined' && document.createElement('canvas').toDataURL('image/webp').startsWith('data:image/webp');
}

// The names are the same in every interface language.
const FORMATS: [ImageFormat, string][] = [['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP'], ['tiff', 'TIFF']];

export function ExportImageDialog({ close }: { close: () => void }) {
  const t = useT();
  const ps = usePageScope('target');
  const [format, setFormat] = useState<ImageFormat>('png');
  const [dpi, setDpi] = useState(150);
  const [quality, setQuality] = useState(85);
  const webp = webpSupported();

  const pages = ps.pages;

  const ok = () => {
    close();
    // JPEG and WebP lose information: their quality slider has no business with PNG and TIFF.
    cmd.exportPageImages({ pages, format, dpi: Math.min(600, Math.max(72, dpi || 150)), quality: format === 'jpeg' || format === 'webp' ? quality : undefined });
  };

  return (
    <Modal title={t('Export pages as images')} onClose={close} footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!pages.length} onClick={ok}>{t('Export')}</button></>}>
      <PageScopePicker state={ps} />
      <div className="row page-scope" role="radiogroup" aria-label={t('Format')}>
        <span>{t('Format')}</span>
        <div className="page-scope-options">
          {FORMATS.map(([f, label]) => (
            <label key={f} className="choice" title={f === 'webp' && !webp ? t('WebP is not supported by this browser.') : undefined}>
              <input type="radio" name="export-image-format" checked={format === f} disabled={f === 'webp' && !webp} onChange={() => setFormat(f)} /> <span>{label}</span>
            </label>
          ))}
          {!webp && <span className="muted small">{t('WebP is not supported by this browser.')}</span>}
        </div>
      </div>
      <label className="row"><span>{t('Resolution')}</span>
        <select value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
          {[72, 96, 150, 200, 300, 600].map((d) => <option key={d} value={d}>{d} dpi</option>)}
        </select>
      </label>
      {format !== 'png' && format !== 'tiff' && (
        <label className="row"><span>{t('Quality')}</span><input type="range" min={10} max={100} value={quality} onChange={(e) => setQuality(Number(e.target.value))} /><span>{quality}%</span></label>
      )}
    </Modal>
  );
}
