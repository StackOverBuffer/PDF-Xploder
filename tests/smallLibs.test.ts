/**
 * Small helpers that no other test reached: colours, file kinds, CSV cells, review status
 * history, PDF permission bits, the byte search, the DER reader used to check
 * signatures, other programs' annotation keys, and the recent commands list.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import forge from 'node-forge';
import { PDFDict, PDFDocument, PDFName, PDFString } from '@cantoo/pdf-lib';
import { hexToRgbTuple } from '../src/lib/color';
import { csvCell } from '../src/lib/csv';
import { isPdfFile, pdfNameFor, textKind } from '../src/lib/textImport';
import { setStatus, statusHistory } from '../src/lib/reviewStatus';
import { ALL_PERMISSIONS, allPermissionsGranted, containsAscii, decodePermissions, restrictsEditing } from '../src/lib/security';
import { hex, name, oid, parseDer, time } from '../src/lib/der';
import { drawsDifferently, foreignKey, keptAppearance, readKeys, restoreKeys, unchanged } from '../src/lib/foreignKeys';
import { recentCommands, rememberCommand } from '../src/lib/commandSearch';
import type { Annotation } from '../src/lib/types';

describe('colours', () => {
  it('reads #rrggbb, #rgb and bare hex, and falls back to black', () => {
    expect(hexToRgbTuple('#ff8000')).toEqual([1, 128 / 255, 0]);
    expect(hexToRgbTuple(' f80 ')).toEqual([1, 136 / 255, 0]);
    expect(hexToRgbTuple('#FFFFFF')).toEqual([1, 1, 1]);
    expect(hexToRgbTuple('not a colour')).toEqual([0, 0, 0]);
    expect(hexToRgbTuple('')).toEqual([0, 0, 0]);
  });
});

describe('file kinds', () => {
  it('tells Markdown, plain text and PDF apart by name or type', () => {
    expect(textKind({ name: 'README.MD', type: '' })).toBe('markdown');
    expect(textKind({ name: 'notes', type: 'text/x-markdown' })).toBe('markdown');
    expect(textKind({ name: 'a.mkd', type: 'application/octet-stream' })).toBe('markdown');
    expect(textKind({ name: 'list.txt', type: '' })).toBe('text');
    expect(textKind({ name: 'x', type: 'text/plain' })).toBe('text');
    expect(textKind({ name: 'scan.pdf', type: 'application/pdf' })).toBeNull();
    expect(isPdfFile({ name: 'SCAN.PDF', type: '' })).toBe(true);
    expect(isPdfFile({ name: 'download', type: 'application/pdf' })).toBe(true);
    expect(isPdfFile({ name: 'a.pdf.txt', type: 'text/plain' })).toBe(false);
  });

  it('names the PDF made from a text file', () => {
    expect(pdfNameFor('notes.md')).toBe('notes.pdf');
    expect(pdfNameFor('archive.tar.txt')).toBe('archive.tar.pdf');
    expect(pdfNameFor('.md')).toBe('document.pdf');
  });
});

describe('CSV cells', () => {
  it('quotes separators, quotes and line breaks', () => {
    expect(csvCell('plain', ',')).toBe('plain');
    expect(csvCell('a,b', ',')).toBe('"a,b"');
    expect(csvCell('a,b', ';')).toBe('a,b');
    expect(csvCell('say "hi"', ',')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines', ',')).toBe('"two\nlines"');
  });

  it('keeps text that looks like a formula from running, unless the app wrote a number', () => {
    for (const f of ['=SUM(A1)', '+1', '-2', '@cmd', '\t=1', '\r=1']) expect(csvCell(f, ',').startsWith("'") || csvCell(f, ',').startsWith(`"'`)).toBe(true);
    expect(csvCell('=1,2', ',')).toBe(`"'=1,2"`);
    expect(csvCell('-2.5', ',', { formula: false })).toBe('-2.5');
  });
});

describe('review status history', () => {
  const a = { id: 'c1', status: undefined, statusLog: undefined } as Pick<Annotation, 'id' | 'status' | 'statusLog'>;

  it('adds an entry only when the status changes, keeping the file’s own entries', () => {
    expect(statusHistory(a, 'Jo', 1)).toEqual([]);
    const first = setStatus(a, 'Accepted', 'Jo', 10);
    expect(first).toEqual({ status: 'Accepted', statusLog: [{ id: 'state-c1', state: 'Accepted', author: 'Jo', at: 10 }] });
    const same = setStatus({ ...a, ...first }, 'Accepted', 'Kim', 20);
    expect(same.statusLog).toBe(first.statusLog);
    const second = setStatus({ ...a, ...first }, 'Rejected', 'Kim', 30);
    expect(second.statusLog!.map((e) => [e.id, e.state, e.author])).toEqual([
      ['state-c1', 'Accepted', 'Jo'],
      ['state-c1-1', 'Rejected', 'Kim'],
    ]);
    // Back to no status is a change too.
    expect(setStatus({ ...a, ...second }, undefined, 'Jo', 40).statusLog!.at(-1)).toMatchObject({ state: 'None' });
  });
});

describe('permission bits (ISO 32000-1, table 22)', () => {
  it('decodes all bits set, and none', () => {
    expect(decodePermissions(-1)).toEqual(ALL_PERMISSIONS);
    expect(allPermissionsGranted(decodePermissions(-1))).toBe(true);
    const none = decodePermissions(0xfffff0c0 | 0);
    expect(Object.values(none).every((v) => !v)).toBe(true);
    expect(restrictsEditing(none)).toBe(true);
  });

  it('decodes print-only, and treats revision 2 printing as full quality', () => {
    // Bits 7, 8 and 13–32 are reserved and set; bit 3 (print) only.
    // Revision 3: print (bit 3) and fill forms (bit 9), but not bit 12 (high quality).
    const r3PrintLow = decodePermissions(0xfffff0c0 | 0b100 | (1 << 8));
    expect(r3PrintLow).toEqual({ ...decodePermissions(0), printing: true, fillingForms: true });
    expect(decodePermissions(0xfffff0c0 | 0b100 | (1 << 8) | (1 << 11)).highResPrinting).toBe(true);
    const r2Print = decodePermissions(0b100);
    expect(r2Print).toMatchObject({ printing: true, highResPrinting: true });
    expect(restrictsEditing({ ...ALL_PERMISSIONS, documentAssembly: false })).toBe(true);
    expect(restrictsEditing({ ...ALL_PERMISSIONS, copying: false, printing: false })).toBe(false);
  });
});

describe('byte search', () => {
  it('finds a word across the boundary of its 4 MB chunks', () => {
    const CHUNK = 4 * 1024 * 1024;
    const bytes = new Uint8Array(CHUNK + 100).fill(0x20);
    bytes.set(new TextEncoder().encode('/Encrypt'), CHUNK - 3);
    expect(containsAscii(bytes, '/Encrypt')).toBe(true);
    expect(containsAscii(bytes, '/Encrypted')).toBe(false);
    expect(containsAscii(new Uint8Array(), '/Encrypt')).toBe(false);
  });

  it('finds a word at either end, after near misses and among bytes above 0x7f', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(containsAscii(enc('/ByteRange [0 1]'), '/ByteRange')).toBe(true);
    expect(containsAscii(enc('trailer /ByteRange'), '/ByteRange')).toBe(true);
    expect(containsAscii(enc('/Encryp /Encrypt'), '/Encrypt')).toBe(true);
    expect(containsAscii(enc('//Encrypt'), '/Encrypt')).toBe(true);
    expect(containsAscii(enc('/Encryp'), '/Encrypt')).toBe(false);
    expect(containsAscii(enc('/Encrypt'), '/Encrypt')).toBe(true);
    const binary = new Uint8Array(1000).map((_, i) => 0x80 + (i % 128));
    binary.set(enc('/Encrypt'), 990);
    expect(containsAscii(binary, '/Encrypt')).toBe(true);
    expect(containsAscii(binary.subarray(0, 997), '/Encrypt')).toBe(false);
  });
});

describe('DER reader', () => {
  /** A self-signed certificate, as DER. */
  function cert(): Uint8Array {
    const keys = forge.pki.rsa.generateKeyPair({ bits: 512, e: 0x10001 });
    const c = forge.pki.createCertificate();
    c.publicKey = keys.publicKey;
    c.serialNumber = '0a1b';
    c.validity.notBefore = new Date(Date.UTC(2025, 0, 2, 3, 4, 5));
    c.validity.notAfter = new Date(Date.UTC(2055, 0, 2, 3, 4, 5));
    const attrs = [
      { name: 'commonName', value: 'Jo Müller' },
      { name: 'organizationName', value: 'Example GmbH' },
      { name: 'emailAddress', value: 'jo@example.org' },
    ];
    c.setSubject(attrs);
    c.setIssuer(attrs);
    c.sign(keys.privateKey, forge.md.sha256.create());
    // forge writes UTF8String values as raw bytes of the JS string: encode first.
    return Uint8Array.from(forge.asn1.toDer(forge.pki.certificateToAsn1(c)).getBytes(), (ch) => ch.charCodeAt(0));
  }

  it('reads a certificate’s structure, names, dates and algorithm with exact offsets', () => {
    const b = cert();
    const root = parseDer(b);
    expect(root).toMatchObject({ tag: 0x30, start: 0, end: b.length, constructed: true });
    const [tbs, alg] = root.children;
    expect(oid(b, alg.children[0])).toBe('1.2.840.113549.1.1.11'); // sha256WithRSAEncryption
    // tbsCertificate: [0] version, serial, signature, issuer, validity, subject, …
    const [, serial, , issuer, validity] = tbs.children;
    expect(hex(b.subarray(serial.contentStart, serial.end))).toBe('0a1b');
    const n = name(b, issuer);
    expect(n.o).toBe('Example GmbH');
    expect(n.email).toBe('jo@example.org');
    expect(n.dn).toContain('O=Example GmbH');
    expect(n.cn).toBeTruthy();
    expect(time(b, validity.children[0]).toISOString()).toBe('2025-01-02T03:04:05.000Z');
    // Past 2049 the date is a GeneralizedTime, with a four-digit year.
    expect(validity.children[1].tag).toBe(0x18);
    expect(time(b, validity.children[1]).toISOString()).toBe('2055-01-02T03:04:05.000Z');
  });

  it('refuses truncated data and lengths it does not support', () => {
    expect(() => parseDer(new Uint8Array([0x30, 0x05, 0x02, 0x01]))).toThrow(/Truncated/);
    expect(() => parseDer(new Uint8Array([0x30, 0x85, 1, 1, 1, 1, 1]))).toThrow(/Unsupported/);
    expect(() => parseDer(new Uint8Array([0x30, 0x80]))).toThrow(/Unsupported/);
  });
});

describe('other programs’ annotation keys', () => {
  async function dictOf(src: Record<string, unknown>) {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    return { doc, page, dict: doc.context.obj({ Type: 'Annot', P: page.ref, ...src }) as PDFDict };
  }
  const line = { id: 'a', type: 'line', p1: { x: 0, y: 0 }, p2: { x: 10, y: 10 }, width: 1, color: '#000000', opacity: 1, author: 'X', createdAt: 0 } as Annotation;

  it('keeps direct keys in PDF syntax, but not our own, structural or referencing ones', async () => {
    const { doc, dict } = await dictOf({ Subtype: 'Line', LE: ['None', 'Circle'], IT: 'LineDimension', Rect: [0, 0, 1, 1], NM: 'x' });
    dict.set(PDFName.of('Ref'), doc.context.obj([doc.getPage(0).ref]));
    expect(readKeys(dict)).toEqual({ Subtype: '/Line', LE: '[ /None /Circle ]', IT: '/LineDimension' });
  });

  it('writes all kept keys back while unchanged, and only the harmless ones once edited', async () => {
    const { doc, dict } = await dictOf({ LE: ['None', 'Circle'], T: PDFString.of('Jo'), M: PDFString.of('D:20250101') });
    const kept = { ...line, foreign: { of: '', keys: readKeys(dict) } };
    kept.foreign.of = foreignKey(kept);
    expect(unchanged(kept)).toBe(true);
    expect(keptAppearance(kept)).toBeUndefined();

    const fresh = doc.context.obj({ T: PDFString.of('Ours') }) as PDFDict;
    restoreKeys(fresh, kept, doc.context);
    expect(String(fresh.get(PDFName.of('LE')))).toBe('[ /None /Circle ]');
    expect(String(fresh.get(PDFName.of('T')))).toBe('(Jo)');

    const edited = { ...kept, width: 3 };
    expect(unchanged(edited)).toBe(false);
    const ours = doc.context.obj({ T: PDFString.of('Ours') }) as PDFDict;
    restoreKeys(ours, edited, doc.context);
    expect(ours.get(PDFName.of('LE'))).toBeUndefined(); // describes the old drawing
    expect(String(ours.get(PDFName.of('T')))).toBe('(Ours)'); // ours wins
    expect(String(ours.get(PDFName.of('M')))).toBe('(D:20250101)'); // never written by us: kept
  });

  it('a review status or popup change does not count as an edit', () => {
    const kept = { ...line, foreign: { of: '', keys: {} } };
    kept.foreign.of = foreignKey(kept);
    expect(unchanged({ ...kept, status: 'Accepted', popup: { open: true } })).toBe(true);
  });

  it('knows which drawings it would draw differently', async () => {
    const differs = async (src: Record<string, unknown>, a: Annotation = line) => drawsDifferently((await dictOf(src)).dict, a);
    expect(await differs({ Subtype: 'Line' })).toBe(false);
    expect(await differs({ Subtype: 'Line', LE: ['None', 'None'] })).toBe(false);
    expect(await differs({ Subtype: 'Line', LE: ['None', 'OpenArrow'] }, { ...line, type: 'arrow' } as Annotation)).toBe(false);
    expect(await differs({ Subtype: 'Line', LE: ['Circle', 'None'] })).toBe(true);
    expect(await differs({ Subtype: 'Squiggly' })).toBe(true);
    expect(await differs({ Subtype: 'Line', BS: { S: 'D' } })).toBe(true);
    expect(await differs({ Subtype: 'Line', BS: { S: 'S' } })).toBe(false);
    expect(await differs({ Subtype: 'Line', Border: [0, 0, 1, [3, 2]] })).toBe(true);
    expect(await differs({ Subtype: 'Line', LL: 10 })).toBe(true);
    expect(await differs({ Subtype: 'Square', BE: { S: 'C' } }, { ...line, type: 'cloud' } as Annotation)).toBe(false);
    expect(await differs({ Subtype: 'Square', BE: { S: 'C' } })).toBe(true);
    const note = { ...line, type: 'note' } as Annotation;
    expect(await differs({ Subtype: 'Text', Name: 'Comment' }, note)).toBe(false);
    expect(await differs({ Subtype: 'Text', Name: 'Key' }, note)).toBe(true);
    expect(await differs({ Subtype: 'Text' }, note)).toBe(true);
  });
});

describe('recent commands', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the last eight, newest first, without repeats, and survives bad or missing storage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
    expect(recentCommands()).toEqual([]);
    for (const id of ['a', 'b', 'c', 'a']) rememberCommand(id);
    expect(recentCommands()).toEqual(['a', 'c', 'b']);
    for (let i = 0; i < 10; i++) rememberCommand(`x${i}`);
    expect(recentCommands()).toHaveLength(8);
    expect(recentCommands()[0]).toBe('x9');
    for (const k of store.keys()) store.set(k, '{"not": "a list"}');
    expect(recentCommands()).toEqual([]);
    for (const k of store.keys()) store.set(k, '[1, "ok", null]');
    expect(recentCommands()).toEqual(['ok']);
    vi.stubGlobal('localStorage', undefined);
    expect(recentCommands()).toEqual([]);
    expect(() => rememberCommand('y')).not.toThrow();
  });
});
