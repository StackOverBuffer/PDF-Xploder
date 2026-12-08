/**
 * While a command runs: a thin bar at the top, a layer that keeps clicks and drops from
 * starting another command, and (for one that takes a moment) a panel with its name, how
 * far it is and a Cancel button that stops it (see cancelRun). Dialogs stay usable.
 */
import { useEffect, useState } from 'react';
import { cancelRun, useStore } from '../store/store';
import { useT } from '../lib/i18n';

/** Quick commands finish before the panel would show: no flicker. */
const PANEL_DELAY = 400;

export function BusyShield() {
  const busy = useStore((s) => !!s.busy);
  const progress = useStore((s) => s.progress);
  if (!busy) return null;
  return (
    <>
      {progress ? (
        <div className="busy-bar determinate">
          <div style={{ width: `${(100 * progress.done) / progress.total}%` }} />
        </div>
      ) : (
        <div className="busy-bar" />
      )}
      <div
        className="busy-shield"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => e.preventDefault()}
        onContextMenu={(e) => e.preventDefault()}
        onWheel={(e) => e.ctrlKey && e.preventDefault()}
      />
      <ProgressPanel />
    </>
  );
}

export function ProgressPanel() {
  const t = useT();
  const label = useStore((s) => s.busy);
  const progress = useStore((s) => s.progress);
  const cancellable = useStore((s) => s.cancellable);
  const cancelling = useStore((s) => s.cancelling);
  const ownProgress = useStore((s) => s.ownProgress);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), PANEL_DELAY);
    return () => clearTimeout(timer);
  }, []);
  if (!shown || !label || ownProgress) return null;
  const pct = progress ? Math.round((100 * progress.done) / progress.total) : null;
  return (
    <div className="progress-panel" role="status" aria-live="polite" data-progress-panel>
      <div className="progress-panel-head">
        <span className="progress-panel-label">{cancelling ? t('Cancelling…') : label}</span>
        {progress && <span className="muted small">{progress.done + 1} / {progress.total}</span>}
      </div>
      {pct !== null ? (
        <progress value={progress!.done} max={progress!.total} aria-label={label} />
      ) : (
        <progress aria-label={label} />
      )}
      {cancellable && (
        <button onClick={cancelRun} disabled={cancelling} title={t('Stop this action. The document stays as it was. (Esc)')}>
          {t('Cancel')}
        </button>
      )}
    </div>
  );
}
