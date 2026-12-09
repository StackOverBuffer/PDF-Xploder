/**
 * After a part of the app crashed: download copies of the open documents, with their unsaved
 * changes, without relying on the part of the interface that failed. Each step falls back
 * to something simpler, down to the document's bytes as last opened, edited or saved.
 * Nothing is uploaded: the copies are plain downloads.
 */
import { annotationsByPage, sessionTabs, useStore, type SessionDoc, type TabSnapshot } from './store';
import { buildFileForSave } from './commands';
import { ops, sec } from '../lib/worker';
import { baseName, downloadBlob } from '../lib/download';
import { zip } from '../lib/zip';

const S = () => useStore.getState();

/** The file name of a rescued copy: "plan (copy).pdf". */
export const copyName = (name: string) => `${baseName(name || 'document.pdf')} (copy).pdf`;

async function firstThatWorks(steps: (() => Promise<Uint8Array | null | undefined> | Uint8Array | null | undefined)[]): Promise<Uint8Array | null> {
  for (const step of steps) {
    try {
      const out = await step();
      if (out?.length) return out;
    } catch (e) {
      console.warn('Saving a copy: one way failed, trying a simpler one', e);
    }
  }
  return null;
}

/** A document in another tab: built from what the tab keeps (no viewer or live state needed). */
function parkedCopy(doc: SessionDoc, protection: TabSnapshot['protection']): Promise<Uint8Array | null> {
  const build = async () => {
    const withForms = Object.keys(doc.formValues ?? {}).length ? await ops.setFormValues(doc.bytes!, doc.formValues) : doc.bytes!;
    return ops.exportWithAnnotations(withForms, annotationsByPage(doc), { author: S().author });
  };
  return firstThatWorks([
    // Unchanged and encrypted: the opened file, still protected by its password.
    () => (doc.encryption?.encrypted && !doc.dirty ? doc.originalBytes : null),
    // Changed: protected as Save would (the working copy is decrypted).
    async () => {
      const { keepEncryption, security, securityChanged } = protection;
      if (securityChanged) return security ? sec.encrypt(await build(), security) : null;
      if (keepEncryption && doc.originalBytes) return sec.reencryptLike(await build(), doc.originalBytes, keepEncryption.password);
      return null;
    },
    build,
    () => doc.bytes,
  ]);
}

/** The active document, as Save would write it, else without its security settings, else its bytes. */
function activeCopy(): Promise<Uint8Array | null> {
  return firstThatWorks([
    () => buildFileForSave(),
    async () => ops.exportWithAnnotations(S().bytes!, annotationsByPage(S()), { author: S().author }),
    () => S().bytes,
  ]);
}

/** Download a copy of the active document. Returns false when there is nothing to save. */
export async function saveActiveCopy(): Promise<boolean> {
  if (!S().bytes) return false;
  const out = await activeCopy();
  if (!out) return false;
  downloadBlob(out, copyName(S().fileName));
  return true;
}

/**
 * Download copies of every open document: one PDF, or a ZIP of them when there are several
 * (browsers block a burst of downloads). Returns how many documents were saved.
 */
export async function saveAllCopies(): Promise<number> {
  const s = S();
  const files: { name: string; data: Uint8Array }[] = [];
  const used = new Set<string>();
  for (const t of sessionTabs().tabs) {
    const data = t.id === s.activeTab ? await activeCopy() : await parkedCopy(t.doc, t.protection);
    if (!data) continue;
    let name = copyName(t.doc.fileName);
    for (let i = 2; used.has(name); i++) name = `${baseName(copyName(t.doc.fileName))} ${i}.pdf`;
    used.add(name);
    files.push({ name, data });
  }
  if (files.length === 1) downloadBlob(files[0].data, files[0].name);
  else if (files.length > 1) downloadBlob(zip(files), 'PDF-Xploder documents.zip', 'application/zip');
  return files.length;
}
