/**
 * Preferences › Offline use: which of the parts downloaded on first use (OCR, fonts for
 * Chinese, Japanese and Korean, spelling dictionaries) are on this device, and a
 * "Make available offline" button that downloads them now, each file checked against
 * its pinned hash (lib/offline).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { allPacks, isAvailable, isOffline, makeAvailable, offlineSupported, packSize, sizeLabel, type Pack, type PackGroup } from '../lib/offline';
import { tf, useT } from '../lib/i18n';

const GROUPS: { group: PackGroup; label: string }[] = [
  { group: 'ocr', label: 'Text recognition (OCR)' },
  { group: 'fonts', label: 'Fonts' },
  { group: 'spelling', label: 'Spelling' },
];

const NOFLEX = { flex: 'none' } as const;

export function OfflinePrefs() {
  const t = useT();
  const [packs, setPacks] = useState<Pack[]>([]);
  const [ready, setReady] = useState<Record<string, boolean>>({});
  /** The download under way: what it covers and how far it got (0–1). */
  const [busy, setBusy] = useState<{ ids: string[]; progress: number } | null>(null);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);
  const supported = offlineSupported();

  const refresh = useCallback(async () => {
    const list = await allPacks();
    const flags = await Promise.all(list.map(isAvailable));
    setPacks(list);
    setReady(Object.fromEntries(list.map((p, i) => [p.id, flags[i]])));
  }, []);

  useEffect(() => {
    void refresh();
    return () => abort.current?.abort();
  }, [refresh]);

  const download = async (list: Pack[]) => {
    if (isOffline()) return setError(t('There is no internet connection. Connect and try again.'));
    abort.current = new AbortController();
    setError('');
    setBusy({ ids: list.map((p) => p.id), progress: 0 });
    try {
      await makeAvailable(list, (done, total) => setBusy({ ids: list.map((p) => p.id), progress: total ? done / total : 1 }), abort.current.signal);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError(e instanceof Error ? e.message : String(e));
    } finally {
      abort.current = null;
      setBusy(null);
      await refresh();
    }
  };

  const missing = packs.filter((p) => !ready[p.id]);
  const missingBytes = missing.reduce((s, p) => s + packSize(p), 0);

  return (
    <>
      <p className="muted small">
        {t('These parts are downloaded the first time they are used. Download them now to use them without an internet connection.')}
      </p>
      {!supported && <p className="muted small">{t('Offline use becomes available once the app has been set up for offline use in this browser (after the first visit, reload the page once).')}</p>}
      {GROUPS.map(({ group, label }) => {
        const list = packs.filter((p) => p.group === group);
        if (!list.length) return null;
        return (
          <div key={group} className="offline-group">
            <div className="offline-group-label">{t(label)}</div>
            {list.map((p) => (
              <div key={p.id} className="row offline-row">
                <span style={{ flex: 1 }}>{t(p.label)} <span className="muted small">· {sizeLabel(packSize(p))}</span></span>
                {ready[p.id] ? (
                  <span className="muted small offline-ready"><Check size={12} /> {t('Available offline')}</span>
                ) : busy?.ids.includes(p.id) ? (
                  <progress style={NOFLEX} value={busy.progress} max={1} aria-label={t('Downloading…')} />
                ) : (
                  <button className="small-btn" style={NOFLEX} disabled={!!busy || !supported} onClick={() => void download([p])}>{t('Download')}</button>
                )}
              </div>
            ))}
          </div>
        );
      })}
      <div className="row">
        <span className="muted small" style={{ flex: 1 }}>
          {missing.length ? tf('{size} still to download', { size: sizeLabel(missingBytes) }) : packs.length ? t('Everything is available offline.') : ''}
        </span>
        {busy ? (
          <button style={NOFLEX} onClick={() => abort.current?.abort()}>{t('Cancel')}</button>
        ) : (
          <button style={NOFLEX} disabled={!missing.length || !supported} onClick={() => void download(missing)}>{t('Make all available offline')}</button>
        )}
      </div>
      {error && <p className="error-text small" role="alert">{error}</p>}
    </>
  );
}
