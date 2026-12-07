/**
 * Opening and saving protected and signed documents through the store: what Save writes
 * (the original bytes, the same encryption, new passwords), what it asks first, and what a
 * permissions-restricted file allows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
const downloads = vi.hoisted(() => [] as { name: string; data: Uint8Array }[]);
vi.mock('../src/lib/download', async (orig) => ({
  ...(await orig<typeof import('../src/lib/download')>()),
  downloadBlob: (data: Uint8Array, name: string) => void downloads.push({ name, data }),
}));

import { PDFDocument } from '@cantoo/pdf-lib';
import { useAsk } from '../src/lib/ask';
import { tr } from '../src/lib/i18n';
import * as sec from '../src/lib/security';
import { createTestCertificate, readP12, signPdf, verifySignatures } from '../src/lib/signature';
import * as cmd from '../src/store/commands';
import { can } from '../src/store/permissions';
import { hasSignatures, useStore } from '../src/store/store';
import { lastMessage, makeDoc, nodePdfjs, openFresh, rectAnnot, S } from './storeHarness';

await nodePdfjs();

/** The answers to give the app's questions, in order (true/false, or text for a password). */
const answers: (boolean | string | null)[] = [];
const asked: string[] = [];
useAsk.subscribe((s) => {
  for (const q of s.queue) {
    asked.push(q.message);
    q.resolve(answers.length ? answers.shift()! : null);
  }
});

beforeEach(() => {
  downloads.length = 0;
  answers.length = 0;
  asked.length = 0;
});

const last = () => downloads[downloads.length - 1].data;

describe('saving', () => {
  it('writes an unchanged document back byte for byte', async () => {
    const original = await makeDoc(2);
    await openFresh(original, 'same.pdf');
    await cmd.save();
    expect(downloads[0].name).toBe('same.pdf');
    expect(last()).toBe(S().originalBytes);
    expect(S()).toMatchObject({ dirty: false, savedOnce: true });
    // Saved once, the next save rebuilds the file.
    S().addAnnotation(0, rectAnnot('x'));
    await cmd.save();
    expect(last()).not.toBe(S().originalBytes);
    expect((await PDFDocument.load(last())).getPage(0).node.Annots()?.size()).toBeGreaterThan(0);
  });

  it('keeps the encryption and both passwords of a protected file it was opened with', async () => {
    const enc = await sec.encrypt(await makeDoc(1), { userPassword: 'open', ownerPassword: 'owner', algorithm: 'AES-256', permissions: sec.ALL_PERMISSIONS });
    answers.push('wrong', 'open');
    await openFresh(enc, 'secret.pdf');
    expect(asked).toHaveLength(2);
    expect(S().encryption?.encrypted).toBe(true);
    S().addAnnotation(0, rectAnnot('note'));
    await cmd.save();
    const out = last();
    expect((await sec.inspectEncryption(out)).encrypted).toBe(true);
    expect(await sec.opensWith(out, 'open')).toBe(true);
    expect(await sec.opensWith(out, 'owner')).toBe(true);
    expect(await sec.opensWith(out, '')).toBe(false);
  });

  it('does not open a protected file when the password question is cancelled', async () => {
    const enc = await sec.encrypt(await makeDoc(1), { userPassword: 'open', ownerPassword: 'owner', algorithm: 'AES-128', permissions: sec.ALL_PERMISSIONS });
    await openFresh(await makeDoc(1), 'first.pdf');
    const before = S().bytes;
    answers.push(null);
    await S().openDocument(enc, 'secret.pdf');
    expect(S().bytes).toBe(before);
    expect(S().fileName).toBe('first.pdf');
  });

  it('applies new security settings, and removing them saves without encryption', async () => {
    await openFresh(await makeDoc(1), 'plain.pdf');
    S().setSecurity({ userPassword: 'new', ownerPassword: 'boss', algorithm: 'AES-256', permissions: { ...sec.ALL_PERMISSIONS, printing: false } });
    await cmd.save();
    const info = await sec.inspectEncryption(last());
    expect(info.encrypted).toBe(true);
    expect(info.permissions.printing).toBe(false);
    expect(await sec.opensWith(last(), 'new')).toBe(true);
    S().setSecurity(null);
    await cmd.save();
    expect((await sec.inspectEncryption(last())).encrypted).toBe(false);
  });
});

describe('permissions of a restricted file', () => {
  it('opens owner-protected restrictions as such until the permissions password lifts them', async () => {
    const enc = await sec.encrypt(await makeDoc(2), {
      userPassword: '', ownerPassword: 'owner', algorithm: 'AES-256',
      permissions: { ...sec.ALL_PERMISSIONS, modifying: false, documentAssembly: false, copying: false },
    });
    await openFresh(enc, 'locked.pdf');
    expect([can('assemble'), can('copy'), can('annotate'), can('print'), can('security')]).toEqual([false, false, true, true, false]);
    await cmd.rotate(90, [0]);
    expect(lastMessage()?.kind).toBe('error');
    expect(S().past).toHaveLength(0);

    expect(await S().unlock('not it')).toBe(false);
    expect(can('assemble')).toBe(false);
    expect(await S().unlock('owner')).toBe(true);
    expect([can('assemble'), can('copy'), can('security')]).toEqual([true, true, true]);
    await cmd.rotate(90, [0]);
    expect((await PDFDocument.load(S().bytes!, { ignoreEncryption: true })).getPage(0).getRotation().angle).toBe(90);
  });
});

describe('saving a signed document', () => {
  async function signed(): Promise<Uint8Array> {
    const id = await readP12(await createTestCertificate({ name: 'Signer', password: 'pw' }), 'pw');
    return signPdf(await makeDoc(1), { identity: id });
  }

  /** Open it and wait for the signature check, which runs after opening. */
  async function openSigned() {
    await openFresh(await signed(), 'signed.pdf');
    await vi.waitFor(() => expect(S().signatures).toHaveLength(1));
    expect(S().sidebar).toBe('signatures');
  }

  it('asks before breaking the signature; cancelled, nothing is written', async () => {
    await openSigned();
    S().addAnnotation(0, rectAnnot('late change'));
    answers.push(false);
    await cmd.save();
    expect(asked).toHaveLength(1);
    expect(downloads).toHaveLength(0);
    expect(S().dirty).toBe(true);
  });

  it('confirmed, saves without the broken signature', async () => {
    await openSigned();
    S().addAnnotation(0, rectAnnot('late change'));
    answers.push(true);
    await cmd.save();
    expect(downloads).toHaveLength(1);
    expect(await verifySignatures(last())).toEqual([]);
  });

  it('asks, and drops the signature, even when saving before the signature check has ended', async () => {
    await openFresh(await signed(), 'signed.pdf');
    // Straight after opening: the check is still running.
    expect(S().signatures).toHaveLength(0);
    S().addAnnotation(0, rectAnnot('quick change'));
    answers.push(true);
    await cmd.save();
    expect(asked).toHaveLength(1);
    expect(await verifySignatures(last())).toEqual([]);
  });

  it('counts a signature in a file whose check did not run here (restored from the session backup)', async () => {
    const bytes = await signed();
    expect(await hasSignatures({ signatures: [], originalBytes: bytes })).toBe(true);
    expect(await hasSignatures({ signatures: [], originalBytes: await makeDoc(1) })).toBe(false);
  });

  it('writes an unchanged signed document back untouched, so the signature stays valid', async () => {
    await openSigned();
    await cmd.save();
    expect(asked).toHaveLength(0);
    const [v] = await verifySignatures(last());
    expect(v.status).toBe('valid');
  });
});

describe('the PDF/A-1 warning', () => {
  it('warns when a file claiming PDF/A-1 is saved with see-through comments', async () => {
    await openFresh(await makeDoc(1));
    useStore.setState({ pdfA: '1' });
    S().addAnnotation(0, { ...rectAnnot('x'), opacity: 0.5 });
    await cmd.save();
    expect(S().toasts.some((t) => t.kind === 'error' && t.msg === tr('This file claims PDF/A-1, which does not allow transparency: its highlights and see-through comments make it fail PDF/A-1 validation.'))).toBe(true);
    expect(downloads).toHaveLength(1);
  });
});
