/**
 * The files the fuzz test damages: small documents made here with the app's own code, so the
 * test needs nothing from outside. Between them they hold what opening and saving touch:
 * comments of each kind, a form, bookmarks, an attachment, images, fonts, both kinds of
 * cross-reference data (a table and a stream with object streams), encryption and a signature.
 *
 * The same on every run and machine: the randomness and the clock that end up in the files
 * (file IDs, encryption keys and salts, dates) are fixed while they are made, and the signature
 * uses a stored test identity (signer.p12, password "pw") instead of a new key each time.
 * Fonts come from disk, never the web (assets.ts). Otherwise seed 1 in CI would damage
 * different bytes than elsewhere, and a failure there could not be replayed.
 */
import { readFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import * as ops from '../../src/lib/pdfOps';
import { saveDoc } from '../../src/lib/pdfSave';
import { writeOutline } from '../../src/lib/outline';
import { addAttachment } from '../../src/lib/attachments';
import { encrypt, ALL_PERMISSIONS } from '../../src/lib/security';
import { readP12, signPdf } from '../../src/lib/signature';
import type { Annotation } from '../../src/lib/types';
import { useLocalAssets } from './assets';

const base = { author: 'Fuzz', createdAt: Date.UTC(2026, 0, 2), opacity: 1, color: '#e53935' };
const comments = (i: number): Annotation[] =>
  [
    { ...base, id: `r${i}`, type: 'rect', rect: { x: 40, y: 40, w: 120, h: 60 }, width: 2, fill: null, comment: 'A rectangle' },
    { ...base, id: `n${i}`, type: 'note', at: { x: 300, y: 700 }, text: 'A note', color: '#fbc02d' },
    { ...base, id: `h${i}`, type: 'highlight', rects: [{ x: 72, y: 600, w: 200, h: 14 }], text: 'marked', color: '#ffeb3b', opacity: 0.4 },
    { ...base, id: `i${i}`, type: 'ink', paths: [[{ x: 100, y: 300 }, { x: 150, y: 350 }, { x: 200, y: 300 }]], width: 3 },
    { ...base, id: `t${i}`, type: 'text', rect: { x: 300, y: 200, w: 200, h: 60 }, text: 'Text box', fontSize: 12, border: true },
    { ...base, id: `l${i}`, type: 'arrow', p1: { x: 50, y: 500 }, p2: { x: 250, y: 450 }, width: 2 },
  ] as Annotation[];

/** Three pages with text, an image, a form, comments, bookmarks and an attachment. */
async function rich(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const png = await doc.embedPng(await readFile('public/icons/icon-192.png'));
  const form = doc.getForm();
  for (let i = 0; i < 3; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Page ${i + 1}: the quick brown fox jumps over the lazy dog.`, { x: 72, y: 760, size: 14, font });
    page.drawImage(png, { x: 72, y: 400, width: 96, height: 96 });
    page.drawRectangle({ x: 300, y: 400, width: 150, height: 80, color: rgb(0.2, 0.5, 0.8), opacity: 0.5 });
    const name = form.createTextField(`name${i}`);
    name.setText(`Value ${i}`);
    name.addToPage(page, { x: 72, y: 100, width: 200, height: 24 });
    const box = form.createCheckBox(`agree${i}`);
    box.addToPage(page, { x: 300, y: 100, width: 16, height: 16 });
    if (i === 0) box.check();
  }
  doc.setTitle('Fuzz seed');
  let bytes = await saveDoc(doc);
  bytes = await ops.exportWithAnnotations(bytes, [comments(0), comments(1), []]);
  bytes = await writeOutline(bytes, [
    { id: 'new-1', title: 'Chapter 1', page: 0, open: true, bold: false, italic: false, children: [{ id: 'new-2', title: 'Section', page: 1, y: 400, open: false, bold: true, italic: false, children: [] }] },
    { id: 'new-3', title: 'Chapter 2', page: 2, open: false, bold: false, italic: true, children: [] },
  ]);
  return addAttachment(bytes, { name: 'notes.txt', type: 'text/plain', bytes: new TextEncoder().encode('attached') });
}

/** The same document rewritten with a classic cross-reference table instead of a stream. */
async function classic(bytes: Uint8Array): Promise<Uint8Array> {
  return saveDoc(await PDFDocument.load(bytes), { useObjectStreams: false });
}

export interface Seed {
  name: string;
  bytes: Uint8Array;
}

/** 2026-01-02, the date written into the seed files. */
const FIXED_TIME = Date.UTC(2026, 0, 2);

/** Runs `make` with crypto.getRandomValues and the clock made reproducible, then restores them. */
async function reproducibly<T>(make: () => Promise<T>): Promise<T> {
  const c = globalThis.crypto;
  const getRandomValues = c.getRandomValues;
  const RealDate = Date;
  // xorshift32: the same bytes on every run.
  let x = 0x2545f491;
  const byte = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 0xff;
  };
  c.getRandomValues = (<A extends ArrayBufferView | null>(a: A): A => {
    if (a) {
      const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      for (let i = 0; i < b.length; i++) b[i] = byte();
    }
    return a;
  }) as Crypto['getRandomValues'];
  class FixedDate extends RealDate {
    constructor(...args: ConstructorParameters<typeof RealDate> | []) {
      if (args.length) super(...(args as ConstructorParameters<typeof RealDate>));
      else super(FIXED_TIME);
    }
    static now() {
      return FIXED_TIME;
    }
  }
  globalThis.Date = FixedDate as DateConstructor;
  try {
    return await make();
  } finally {
    c.getRandomValues = getRandomValues;
    globalThis.Date = RealDate;
  }
}

export function makeSeeds(): Promise<Seed[]> {
  useLocalAssets();
  return reproducibly(seeds);
}

async function seeds(): Promise<Seed[]> {
  const doc = await rich();
  const table = await classic(doc);
  const identity = await readP12(new Uint8Array(await readFile(new URL('./signer.p12', import.meta.url))), 'pw');
  return [
    { name: 'rich-xref-stream', bytes: doc },
    { name: 'rich-xref-table', bytes: table },
    // Opens without a password, so opening decrypts it and saving encrypts it again.
    { name: 'encrypted-aes256', bytes: await encrypt(table, { userPassword: '', ownerPassword: 'owner', permissions: { ...ALL_PERMISSIONS, modifying: false }, algorithm: 'AES-256' }) },
    { name: 'encrypted-aes128', bytes: await encrypt(doc, { userPassword: '', ownerPassword: 'owner', permissions: ALL_PERMISSIONS, algorithm: 'AES-128' }) },
    // An incremental update with a signature: two cross-reference sections and a CMS blob.
    { name: 'signed', bytes: await signPdf(table, { identity, date: new Date(FIXED_TIME) }) },
  ];
}
