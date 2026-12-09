/**
 * A new version of the app was published while this tab was open: say so with a banner,
 * and reload only when the user agrees and the session backup has been written, so the
 * open documents come back after the reload.
 */
import { create } from 'zustand';
import { activateUpdate, usePwa } from '../lib/pwa';
import { ask } from '../lib/ask';
import { tf, tr } from '../lib/i18n';
import { sessionTabs, useStore } from './store';
import { flushSession, useSession } from './session';

interface UpdateState {
  /** Files of the running version are gone from the server: a part of the app failed to load. */
  missing: boolean;
  /** The user chose "Later" for the offered update. */
  dismissed: boolean;
  /** A reload for the update is under way: leaving the page needs no extra warning. */
  reloading: boolean;
}

export const useUpdate = create<UpdateState>(() => ({ missing: false, dismissed: false, reloading: false }));

/** A part of the app could not be loaded (see isChunkLoadError): offer the reload, even after "Later". */
export function markFilesMissing() {
  useUpdate.setState({ missing: true, dismissed: false });
}

/** Whether to show the "new version" banner. */
export const useUpdateOffered = () => {
  const waiting = usePwa((p) => !!p.update);
  return useUpdate((u) => (u.missing || waiting) && !u.dismissed);
};

/**
 * Write the session backup, then reload into the new version. Documents the backup cannot keep
 * (password-protected ones, or all of them when the backup is off or failing) are named first.
 */
export async function reloadForUpdate(): Promise<void> {
  const backedUp = await flushSession().catch(() => false);
  const unprotected = sessionTabs().tabs.filter((t) => t.doc.dirty && (!backedUp || !t.storable));
  if (unprotected.length) {
    const names = unprotected.map((t) => t.doc.fileName || '?').join(', ');
    const go = await ask({
      title: 'Reload',
      message: tf('Unsaved changes in {names} are not kept by the session backup and are lost when the page reloads. Save them first, or reload anyway?', { names }),
      ok: 'Reload anyway',
      danger: true,
    });
    if (!go) return;
  }
  useUpdate.setState({ reloading: true });
  useStore.getState().notify(tr('Loading the new version…'));
  const waiting = usePwa.getState().update;
  if (waiting && 'serviceWorker' in navigator) {
    // Reload once the new version controls this tab; don't wait forever if it does not.
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    activateUpdate(waiting);
    setTimeout(() => location.reload(), 4000);
  } else {
    location.reload();
  }
}

/** The documents in this tab are safe across a reload (for the leave-page warning). */
export const backupIsWorking = () => useSession.getState().enabled && !useSession.getState().problem;
