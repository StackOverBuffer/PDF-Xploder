import { useState } from 'react';
import { Modal } from './Dialogs';
import { useStore } from '../store/store';
import { exportPdfA } from '../store/pdfaCommands';
import { hasSignature } from '../store/optimizeCommands';
import type { PdfALevel } from '../lib/pdfa/convert';
import { useT } from '../lib/i18n';

const LEVELS: [PdfALevel, string, string][] = [
  ['2B', 'PDF/A-2b', 'For archiving: what most archives and authorities ask for. Attached files are removed.'],
  ['3B', 'PDF/A-3b', 'Like PDF/A-2b, but attached files are kept (for example the XML of an e-invoice).'],
];

/** Convert › PDF/A: save a copy in an ISO archive format. */
export function PdfADialog({ close }: { close: () => void }) {
  const t = useT();
  const bytes = useStore((s) => s.bytes);
  const [level, setLevel] = useState<PdfALevel>('2B');
  const [signed] = useState(() => !!bytes && hasSignature(bytes));
  return (
    <Modal
      title={t('Save as PDF/A')}
      onClose={close}
      footer={
        <>
          <button onClick={close}>{t('Cancel')}</button>
          <button className="primary" onClick={() => { close(); exportPdfA(level); }}>{t('Save copy')}</button>
        </>
      }
    >
      <p className="muted small">{t('PDF/A is the ISO standard for long-term archiving: the file contains everything needed to show it the same way in decades. The open document stays as it is; a copy is saved.')}</p>
      {LEVELS.map(([l, label, hint]) => (
        <label key={l} className="row choice">
          <input type="radio" name="pdfa-level" checked={level === l} onChange={() => setLevel(l)} />
          <span>
            {label}
            <br />
            <span className="muted small">{t(hint)}</span>
          </span>
        </label>
      ))}
      <p className="muted small">{t('Fonts are embedded, and the copy gets an sRGB colour profile and archive metadata. Scripts, actions that start programs, hidden comments, sounds and videos are removed; CMYK colours become RGB. Comments and form fields stay.')}</p>
      {signed && <p className="warn-text small">{t('This document is digitally signed. The copy cannot keep the signatures: their fields are left empty.')}</p>}
    </Modal>
  );
}
