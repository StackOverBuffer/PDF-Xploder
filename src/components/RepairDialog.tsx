import { useState } from 'react';
import { Modal } from './Dialogs';
import { useStore } from '../store/store';
import { hasSignature } from '../store/optimizeCommands';
import { repairDocument, type RepairOutcome } from '../store/repairCommands';
import { describeRepair } from '../lib/repair';
import { tf, useT } from '../lib/i18n';

/** File › Repair: rebuild a damaged file and say what was wrong and what was recovered. */
export function RepairDialog({ close }: { close: () => void }) {
  const t = useT();
  const bytes = useStore((s) => s.bytes);
  const busy = useStore((s) => !!s.busy);
  const [signed] = useState(() => !!bytes && hasSignature(bytes));
  const [outcome, setOutcome] = useState<RepairOutcome | null>(null);
  const run = async () => {
    const o = await repairDocument();
    if (o) setOutcome(o);
    else close();
  };

  if (outcome) {
    const { report, applied } = outcome;
    const findings = describeRepair(report);
    return (
      <Modal title={t('Repair document')} onClose={close} footer={<button className="primary" onClick={close}>{t('Close')}</button>}>
        {applied ? (
          <>
            <p>{tf('The document has been rebuilt: {objects} object(s) and {pages} page(s) recovered.', { objects: report.objects, pages: report.pages })}</p>
            {findings.length > 0 && (
              <ul className="repair-findings">
                {findings.map((f) => <li key={f}>{f}</li>)}
              </ul>
            )}
            <p className="muted small">{t('Save the document to keep the repair. The original file is unchanged until then.')}</p>
          </>
        ) : (
          <p>{t('No damage found: the file’s structure is intact.')}</p>
        )}
      </Modal>
    );
  }

  return (
    <Modal
      title={t('Repair document')}
      onClose={close}
      footer={
        <>
          <button onClick={close}>{t('Cancel')}</button>
          <button className="primary" disabled={busy} onClick={run}>{t('Repair')}</button>
        </>
      }
    >
      <p>{t('Rebuilds the file’s index from the objects it still holds, corrects stream lengths and restores a missing catalog or page tree. Then it reports what it found.')}</p>
      <p className="muted small">{t('Use it when a file opens read-only, misses pages or other programs say it is damaged.')}</p>
      {signed && <p className="warn-text small">{t('This document is digitally signed. Repairing it invalidates the signatures.')}</p>}
    </Modal>
  );
}
