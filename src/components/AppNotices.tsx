/**
 * Notices that stay until acted on (unlike toasts): a new version is ready, and the session
 * backup has stopped working (browser storage full or unavailable).
 */
import { useState } from 'react';
import { HardDrive, RefreshCw, X } from 'lucide-react';
import { useT } from '../lib/i18n';
import { reloadForUpdate, useUpdate, useUpdateOffered } from '../store/appUpdate';
import { saveSession, useSession } from '../store/session';
import { anyTabDirty, useStore } from '../store/store';

export function AppNotices() {
  const offered = useUpdateOffered();
  // Only worth a lasting notice while there is something to lose.
  const problem = useSession((s) => s.enabled && s.problem);
  const dirty = useStore((s) => s.dirty || (s.tabs.length > 1 && anyTabDirty()));
  const [backupHidden, setBackupHidden] = useState<string | null>(null);
  const showBackup = !!problem && dirty && backupHidden !== problem;
  if (!offered && !showBackup) return null;
  return (
    <div className="app-notices">
      {offered && <UpdateNotice />}
      {showBackup && <BackupNotice full={problem === 'full'} hide={() => setBackupHidden(problem || null)} />}
    </div>
  );
}

function UpdateNotice() {
  const t = useT();
  const missing = useUpdate((u) => u.missing);
  const [busy, setBusy] = useState(false);
  return (
    <div className="app-notice" role="status">
      <RefreshCw size={16} />
      <span>{missing ? t('A new version of PDF-Xploder was published. Reload to keep using every feature.') : t('A new version of PDF-Xploder is ready.')}</span>
      <button
        className="primary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void reloadForUpdate().finally(() => setBusy(false));
        }}
      >
        {t('Reload')}
      </button>
      <button className="icon-btn" title={t('Later')} aria-label={t('Later')} onClick={() => useUpdate.setState({ dismissed: true })}><X size={16} /></button>
    </div>
  );
}

function BackupNotice({ full, hide }: { full: boolean; hide: () => void }) {
  const t = useT();
  return (
    <div className="app-notice warn" role="alert">
      <HardDrive size={16} />
      <span>
        {full
          ? t('Browser storage is full: unsaved changes are not backed up. Save your documents, or close ones you no longer need.')
          : t('The session backup is not working: unsaved changes are not backed up. Save your documents.')}
      </span>
      <button onClick={() => void saveSession()}>{t('Try again')}</button>
      <button className="icon-btn" title={t('Close')} aria-label={t('Close')} onClick={hide}><X size={16} /></button>
    </div>
  );
}
