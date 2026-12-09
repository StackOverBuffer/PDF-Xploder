/**
 * Session backup, like PDF-XChange's "restore last session": the open tabs, with
 * their unsaved changes, are kept in this browser's storage (IndexedDB) and
 * reopened at the next start. Plus a list of recently opened files.
 *
 * Every window (browser tab) of the app keeps its own backup, in a slot of its own, and only
 * ever deletes documents it stored itself: two windows open at once no longer overwrite or
 * delete each other's backup. A window holds a Web Lock named after its slot while it is open;
 * a new window takes over (restores, then deletes) the backups whose lock nobody holds, i.e.
 * of windows that were closed or crashed. Reloading a window keeps its slot (sessionStorage).
 *
 * Password-protected documents are not kept (their decrypted content and the
 * passwords would end up in browser storage); they appear only in the recent list.
 */
import { create } from 'zustand';
import { blobKeys, clearAll, deleteBlobs, deleteValue, getBlob, getValue, setValue, valueKeys } from '../lib/sessionDb';
import { db } from '../lib/worker';
import { tf, tr } from '../lib/i18n';
import { sessionTabs, useStore, type SessionDoc } from './store';

const S = () => useStore.getState();
const SETTING = 'pdf-xploder.restore-session';
/** The backup of the only window, before windows had slots; also the slot used without Web Locks. */
const LEGACY_KEY = 'session';
/** Backups of the windows: `session:<slot>`. */
const SLOT_PREFIX = 'session:';
const LOCK_PREFIX = 'pdf-xploder-window:';
/** This window's slot, kept across reloads of the same browser tab. */
const SLOT_STORAGE = 'pdf-xploder.window-slot';
const RECENT_KEY = 'recent';
const MAX_RECENT = 12;
/** Pause after the last change before writing the backup. */
const DEBOUNCE_MS = 1500;

interface StoredTab {
  doc: Omit<SessionDoc, 'bytes' | 'originalBytes'>;
  bytes: string;
  original: string | null;
  scroll?: { top: number; left: number };
}

interface StoredSession {
  version: 1;
  tabs: StoredTab[];
  active: number;
  savedAt: number;
}

export interface RecentFile {
  name: string;
  openedAt: number;
  /** Where the file is (Chrome, Edge): it can be reopened from the list. */
  handle?: FileSystemFileHandle;
  pages?: number;
}

function readSetting(): boolean {
  try {
    return localStorage.getItem(SETTING) !== '0';
  } catch {
    return true;
  }
}

/** Why the last backup failed: the browser's storage for this site is full, or another error. */
export type BackupProblem = 'full' | 'failed';

export const useSession = create<{ enabled: boolean; recent: RecentFile[]; lastSaved: number | null; problem: BackupProblem | null }>(() => ({
  enabled: readSetting(),
  recent: [],
  lastSaved: null,
  problem: null,
}));

/** The browser refused a write because this site's storage quota is used up. */
export function isQuotaError(e: unknown): boolean {
  const err = e as { name?: string; code?: number } | null;
  return err?.name === 'QuotaExceededError' || err?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err?.code === 22 || err?.code === 1014;
}

let persistAsked = false;
/**
 * Ask the browser to keep this site's storage when space runs low (otherwise it may evict the
 * backup without asking). Asked once, when there are unsaved changes worth keeping: Firefox
 * shows a prompt for it, Chrome and Edge decide by themselves.
 */
async function askPersistentStorage() {
  if (persistAsked) return;
  persistAsked = true;
  try {
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (!storage?.persist || (await storage.persisted?.())) return;
    await storage.persist();
  } catch {
    /* not supported: the backup still works, it can only be evicted */
  }
}

// ---------------------------------------------------------------- window slots

/** This window's slot id ('' without Web Locks: then all windows share the legacy backup, as before). */
let slot = '';
/** kv key of this window's backup. */
const ownKey = () => (slot ? SLOT_PREFIX + slot : LEGACY_KEY);
/** Backups of closed windows restored here: deleted once this window's own backup holds their documents. */
let adopted: string[] = [];
/** Lock names this window holds (its own slot and the slots it took over). */
const heldHere = new Set<string>();

type Locks = {
  request(name: string, opts: { ifAvailable?: boolean; signal?: AbortSignal }, cb: (lock: unknown) => unknown): Promise<unknown>;
  query?(): Promise<{ held?: { name?: string }[] }>;
};
const webLocks = (): Locks | undefined => (typeof navigator !== 'undefined' ? (navigator as unknown as { locks?: Locks }).locks : undefined);

const slotOfKey = (key: string) => (key === LEGACY_KEY ? 'legacy' : key.slice(SLOT_PREFIX.length));
const lockName = (slotId: string) => LOCK_PREFIX + slotId;
/** The slot that stored a document version (ids are `<slot>~…`; older ids have none). */
const ownerOf = (blob: string) => (blob.includes('~') ? blob.slice(0, blob.indexOf('~')) : null);

/**
 * Take the lock `name` and keep it while this window is open. Resolves to false when another
 * window holds it (after waiting up to `waitMs`, e.g. for the page this one replaces on reload).
 */
function holdLock(name: string, waitMs = 0): Promise<boolean> {
  const locks = webLocks();
  if (!locks) return Promise.resolve(false);
  return new Promise((resolve) => {
    let opts: { ifAvailable?: boolean; signal?: AbortSignal } = { ifAvailable: true };
    if (waitMs > 0) {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), waitMs);
      opts = { signal: ctl.signal };
    }
    locks
      .request(name, opts, (lock) => {
        if (!lock) return resolve(false);
        heldHere.add(name);
        resolve(true);
        return new Promise(() => {}); // held until the window closes
      })
      .catch(() => resolve(false));
  });
}

const newSlotId = () => `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Pick this window's slot: the one it had before a reload, else a new one. */
async function claimOwnSlot(): Promise<void> {
  if (!webLocks()) return;
  let previous: string | null = null;
  try {
    previous = sessionStorage.getItem(SLOT_STORAGE);
  } catch {
    /* unavailable */
  }
  // A duplicated browser tab copies sessionStorage: the original still holds that slot.
  if (previous && (await holdLock(lockName(previous), 1000))) slot = previous;
  else {
    const id = newSlotId();
    if (!(await holdLock(lockName(id)))) return; // locks refused: share the legacy slot
    slot = id;
  }
  try {
    sessionStorage.setItem(SLOT_STORAGE, slot);
  } catch {
    /* unavailable: a reload starts a new slot and takes this one over */
  }
}

/** Lock names held by other windows (null when unknown). */
async function heldElsewhere(): Promise<Set<string> | null> {
  try {
    const q = await webLocks()?.query?.();
    if (!q) return null;
    return new Set((q.held ?? []).map((h) => h.name ?? '').filter((n) => !heldHere.has(n)));
  } catch {
    return null;
  }
}

/**
 * Delete stored documents no backup refers to any more, except those of windows still open
 * (they may be writing a backup right now). Without Web Locks no window can be told apart,
 * so only documents no backup refers to are deleted, as before.
 */
async function deleteOrphans(): Promise<void> {
  const keys = (await valueKeys()).filter((k) => k === LEGACY_KEY || k.startsWith(SLOT_PREFIX));
  const used = new Set<string>();
  for (const k of keys) {
    const st = await getValue<StoredSession>(k).catch(() => undefined);
    for (const t of st?.tabs ?? []) {
      used.add(t.bytes);
      if (t.original) used.add(t.original);
    }
  }
  for (const id of written) used.add(id);
  const live = webLocks() ? await heldElsewhere() : new Set<string>();
  if (!live) return; // cannot tell which windows are open: delete nothing
  const drop = (await blobKeys()).filter((id) => {
    if (used.has(id)) return false;
    const owner = ownerOf(id);
    return !owner || !live.has(lockName(owner));
  });
  await deleteBlobs(drop);
}

// ---------------------------------------------------------------- writing

/** Ids of stored document versions (one record per distinct byte array). */
const blobIds = new WeakMap<Uint8Array, string>();
const written = new Set<string>();
let blobSeq = 0;
const blobId = (bytes: Uint8Array) => {
  let id = blobIds.get(bytes);
  if (!id) blobIds.set(bytes, (id = `${slot || 'main'}~${Date.now().toString(36)}-${(blobSeq++).toString(36)}`));
  return id;
};

let timer = 0;
let saving: Promise<void> | null = null;
let again = false;
let warned = false;

/** Write the backup now (normally called by the debounce). */
export async function saveSession(): Promise<void> {
  if (!useSession.getState().enabled) return;
  if (saving) {
    again = true;
    return saving;
  }
  saving = (async () => {
    try {
      // Versions deleted behind this window's back are written again. A window still running
      // the version before slots (until it is reloaded after an update) deletes every stored
      // version its own backup does not use, other windows' included.
      if (written.size) {
        const present = new Set(await blobKeys());
        for (const id of [...written]) if (!present.has(id)) written.delete(id);
      }
      const { tabs, active } = sessionTabs();
      const stored: StoredTab[] = [];
      const keep = new Set<string>();
      const pending: [string, Uint8Array][] = [];
      for (const t of tabs) {
        if (!t.storable || !t.doc.bytes) continue;
        const { bytes, originalBytes, ...doc } = t.doc;
        const id = blobId(bytes);
        const orig = originalBytes && originalBytes !== bytes ? blobId(originalBytes) : null;
        for (const [bid, b] of [[id, bytes], [orig, originalBytes]] as const) {
          if (!bid || !b) continue;
          keep.add(bid);
          if (!written.has(bid)) pending.push([bid, b]);
        }
        stored.push({ doc, bytes: id, original: orig, scroll: t.scroll });
      }
      const write = async () => {
        for (const [bid, b] of pending) {
          if (written.has(bid)) continue;
          await db.putBlob(bid, b);
          written.add(bid);
        }
        const activeIndex = Math.max(0, tabs.filter((t) => t.storable).findIndex((t) => t.id === active));
        const session: StoredSession = { version: 1, tabs: stored, active: activeIndex, savedAt: Date.now() };
        // Nothing to keep: no empty backup lying around for the next window to take over.
        if (!stored.length) return deleteValue(ownKey());
        // File handles can be stored in Chrome and Edge; if one cannot, keep the rest without handles.
        await setValue(ownKey(), session).catch((e) => {
          if ((e as Error)?.name !== 'DataCloneError') throw e;
          return setValue(ownKey(), { ...session, tabs: stored.map((t) => ({ ...t, doc: { ...t.doc, fileHandle: null } })) });
        });
      };
      /** Delete this window's own stored versions that the backup no longer needs (never another window's). */
      const pruneOwn = async () => {
        const drop = [...written].filter((id) => !keep.has(id));
        await deleteBlobs(drop);
        for (const id of drop) written.delete(id);
      };
      try {
        await write();
      } catch (e) {
        if (!isQuotaError(e)) throw e;
        // Full: the versions of the last backup are normally deleted only after the new one is
        // written. Delete them first and try once more (the previous backup is lost either way).
        await pruneOwn().catch(() => {});
        // Also what closed windows left behind that no backup refers to.
        await deleteOrphans().catch(() => {});
        await write();
      }
      await pruneOwn();
      // The documents of the windows taken over are in this window's backup now.
      if (adopted.length) {
        const done = adopted;
        adopted = [];
        await Promise.all(done.map((k) => deleteValue(k).catch(() => {})));
      }
      const wasFailing = useSession.getState().problem;
      useSession.setState({ lastSaved: Date.now(), problem: null });
      warned = false;
      if (wasFailing) S().notify(tr('The session backup works again: your open documents are kept in this browser.'));
      if (tabs.some((t) => t.storable && t.doc.dirty)) void askPersistentStorage();
    } catch (e) {
      console.warn('Session backup failed', e);
      const problem: BackupProblem = isQuotaError(e) ? 'full' : 'failed';
      useSession.setState({ problem });
      if (!warned) {
        warned = true;
        S().notify(
          problem === 'full'
            ? tr('Browser storage is full: your open documents are no longer backed up. Save your changes, or close documents you no longer need.')
            : tr('The open documents could not be backed up in this browser (storage may be full or disabled).'),
          'error',
        );
      }
    } finally {
      saving = null;
      if (again) {
        again = false;
        void saveSession();
      }
    }
  })();
  return saving;
}

/**
 * Write any pending backup now and wait for it (before a reload). Returns whether the open
 * documents are backed up: false when the backup is off or the last write failed.
 */
export async function flushSession(): Promise<boolean> {
  if (!useSession.getState().enabled) return false;
  clearTimeout(timer);
  timer = 0;
  await saveSession();
  // A change during that write queued another one: wait for it too.
  while (saving) await saving;
  return !useSession.getState().problem;
}

function schedule() {
  clearTimeout(timer);
  timer = window.setTimeout(() => void saveSession(), DEBOUNCE_MS);
}

/** Start backing up: after each change (once things are quiet) and when the page is hidden. */
export function startAutosave() {
  // Backups taken over from closed windows: move them into this window's own one soon.
  if (adopted.length) schedule();
  // The backup was turned off or on in another window.
  window.addEventListener('storage', (e) => {
    if (e.key !== SETTING) return;
    const enabled = e.newValue !== '0';
    if (enabled === useSession.getState().enabled) return;
    useSession.setState({ enabled, problem: null });
    if (enabled) void saveSession();
    else {
      clearTimeout(timer);
      written.clear();
    }
  });
  useStore.subscribe((s, prev) => {
    if (
      s.bytes !== prev.bytes ||
      s.annotations !== prev.annotations ||
      s.formValues !== prev.formValues ||
      s.tabs !== prev.tabs ||
      s.activeTab !== prev.activeTab ||
      s.dirty !== prev.dirty ||
      s.fileName !== prev.fileName ||
      s.currentPage !== prev.currentPage
    ) {
      schedule();
    }
  });
  // Leaving or hiding the page: write what is pending right away.
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
      void saveSession();
    }
  };
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());
  window.addEventListener('pagehide', flush);
}

// ---------------------------------------------------------------- restoring

/** Read one stored backup's documents (marking their versions as already stored). */
async function loadBackup(session: StoredSession) {
  const docs: { doc: SessionDoc; scroll?: { top: number; left: number } }[] = [];
  let active = session.active;
  for (const [i, t] of session.tabs.entries()) {
    const bytes = await getBlob(t.bytes).catch(() => undefined);
    if (!bytes) {
      if (i < session.active) active--;
      continue;
    }
    const original = t.original ? ((await getBlob(t.original).catch(() => undefined)) ?? bytes) : bytes;
    // These versions are already stored: no need to write them again.
    blobIds.set(bytes, t.bytes);
    written.add(t.bytes);
    if (t.original && original !== bytes) {
      blobIds.set(original, t.original);
      written.add(t.original);
    }
    docs.push({ doc: { ...t.doc, bytes, originalBytes: original }, scroll: t.scroll });
  }
  return { docs, active };
}

/**
 * Reopen the tabs of this window before a reload and of the windows that were closed or crashed
 * since (each window keeps its own backup). Backups of windows still open are left alone.
 * Returns how many documents were restored.
 */
export async function restoreSession(): Promise<number> {
  // Take a slot even with the backup off: turned on later, this window must not write to the
  // shared legacy slot, which the next window would take over while this one is still open.
  await claimOwnSlot().catch(() => {});
  if (!useSession.getState().enabled) return 0;
  const backups: { key: string; session: StoredSession }[] = [];
  try {
    const own = ownKey();
    const keys = (await valueKeys()).filter((k) => k === LEGACY_KEY || k.startsWith(SLOT_PREFIX));
    for (const key of keys) {
      // Another window's backup: only when that window is gone (nobody holds its lock).
      if (key !== own && slot && !(await holdLock(lockName(slotOfKey(key))))) continue;
      const session = await getValue<StoredSession>(key).catch(() => undefined);
      if (key !== own) adopted.push(key);
      if (session?.tabs?.length) backups.push({ key, session });
    }
    // This window's own tabs first, then the others' from the oldest to the latest.
    backups.sort((a, b) => (a.key === own ? -1 : b.key === own ? 1 : (a.session.savedAt ?? 0) - (b.session.savedAt ?? 0)));
    await deleteOrphans().catch(() => {});
  } catch {
    return 0;
  }
  const docs: { doc: SessionDoc; scroll?: { top: number; left: number } }[] = [];
  let active = 0;
  let ownActive = false;
  for (const { key, session } of backups) {
    const loaded = await loadBackup(session);
    // The tab that was active in this window, else in the latest closed one.
    if (loaded.docs.length && !ownActive) {
      active = docs.length + Math.max(0, loaded.active);
      ownActive = key === ownKey();
    }
    docs.push(...loaded.docs);
  }
  if (!docs.length) return 0;
  S().restoreTabs(docs, active);
  const unsaved = docs.filter((d) => d.doc.dirty).length;
  S().notify(
    unsaved
      ? tf('Restored {n} document(s) from your last session, {u} with unsaved changes.', { n: docs.length, u: unsaved })
      : tf('Restored {n} document(s) from your last session.', { n: docs.length }),
  );
  return docs.length;
}

/** Turn the session backup on or off; off also deletes what was kept. */
export async function setSessionEnabled(enabled: boolean) {
  try {
    localStorage.setItem(SETTING, enabled ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  useSession.setState({ enabled, problem: null });
  if (enabled) return saveSession();
  clearTimeout(timer);
  written.clear();
  const recent = useSession.getState().recent;
  await clearAll().catch(() => {});
  // The recent list is separate from the backup: keep it.
  if (recent.length) storeRecent(recent);
}

// ---------------------------------------------------------------- recent files

export async function loadRecent() {
  try {
    const list = (await getValue<RecentFile[]>(RECENT_KEY)) ?? [];
    useSession.setState({ recent: list });
  } catch {
    /* storage unavailable */
  }
}

/** Remember an opened file at the top of the recent list. */
export function rememberRecent(name: string, handle?: FileSystemFileHandle | null) {
  if (!name) return;
  // Entries with the same name count as the same file (handles cannot be compared synchronously).
  const recent = [{ name, openedAt: Date.now(), handle: handle ?? undefined }, ...useSession.getState().recent.filter((r) => r.name !== name)].slice(0, MAX_RECENT);
  useSession.setState({ recent });
  storeRecent(recent);
}

function storeRecent(recent: RecentFile[]) {
  setValue(RECENT_KEY, recent).catch((e) => {
    if ((e as Error)?.name === 'DataCloneError') void setValue(RECENT_KEY, recent.map(({ handle: _h, ...r }) => r)).catch(() => {});
  });
}

export function forgetRecent(name?: string) {
  const recent = name ? useSession.getState().recent.filter((r) => r.name !== name) : [];
  useSession.setState({ recent });
  storeRecent(recent);
}
