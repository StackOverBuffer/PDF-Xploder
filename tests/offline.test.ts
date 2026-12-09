/**
 * Offline readiness (lib/offline): every file fetched on demand has a pinned hash
 * that matches the published package, downloads that do not match are refused,
 * and OCR and spelling say so before they start offline without their files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CDN_FONT_URLS, CDN_PINS, OCR_CORE_DIR, OCR_WORKER_URL, ocrLangUrl } from '../src/lib/offline/pinned';
import { checkPinned, fetchPinned, IntegrityError } from '../src/lib/offline/verify';
import { coreFile, DEFAULT_PATHS, OCR_LANGUAGES } from '../src/lib/ocr/config';
import { blockedOffline, FONT_PACKS, makeAvailable, ocrOfflineProblem, ocrPacks, spellOfflineProblem } from '../src/lib/offline';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('pinned files', () => {
  it('covers every file the app fetches from the CDN', () => {
    const urls = [
      DEFAULT_PATHS.workerUrl,
      ...['', 'simd-', 'relaxedsimd-'].map((v) => `${DEFAULT_PATHS.coreUrl}/tesseract-core-${v}lstm.wasm.js`),
      ...OCR_LANGUAGES.map((l) => DEFAULT_PATHS.langUrl(l.code)),
      ...Object.values(CDN_FONT_URLS),
    ];
    for (const u of urls) expect(CDN_PINS[u], u).toBeDefined();
    expect(Object.keys(CDN_PINS).sort()).toEqual([...new Set(urls)].sort());
  });

  it('matches the copies the lockfile installed', () => {
    const local: [string, string][] = [
      [OCR_WORKER_URL, 'node_modules/tesseract.js/dist/worker.min.js'],
      ...['', 'simd-', 'relaxedsimd-'].map((v): [string, string] => [`${OCR_CORE_DIR}/tesseract-core-${v}lstm.wasm.js`, `node_modules/tesseract.js-core/tesseract-core-${v}lstm.wasm.js`]),
      [ocrLangUrl('eng'), 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'],
      [ocrLangUrl('deu'), 'node_modules/@tesseract.js-data/deu/4.0.0_best_int/deu.traineddata.gz'],
    ];
    for (const [url, path] of local) {
      const bytes = readFileSync(path);
      expect({ sha256: sha(bytes), size: bytes.length }, url).toEqual(CDN_PINS[url]);
    }
  });

  it('picks a core this runtime can run', () => {
    // Node supports SIMD (and relaxed SIMD in recent versions).
    expect(coreFile()).toMatch(/\/tesseract-core-(relaxedsimd-|simd-)lstm\.wasm\.js$/);
    expect(CDN_PINS[coreFile()]).toBeDefined();
  });
});

describe('checked downloads', () => {
  const good = new TextEncoder().encode('the real file');
  const pin = { sha256: sha(good), size: good.length };
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a matching file and refuses any other', async () => {
    await expect(checkPinned('x', good, pin)).resolves.toBeUndefined();
    await expect(checkPinned('x', new TextEncoder().encode('the real filE'), pin)).rejects.toBeInstanceOf(IntegrityError);
    await expect(checkPinned('x', new TextEncoder().encode('longer than the real file'), pin)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('checks fetched files against their pin', async () => {
    vi.stubGlobal('fetch', async () => new Response('tampered!'));
    await expect(fetchPinned(OCR_WORKER_URL)).rejects.toBeInstanceOf(IntegrityError);
    vi.stubGlobal('fetch', async () => new Response(good));
    const { bytes } = await fetchPinned('https://example.test/file', pin);
    expect(new Uint8Array(bytes)).toEqual(good);
  });
});

/** A Cache Storage stand-in holding the given URLs. */
function fakeCaches(have: Set<string>) {
  const put = vi.fn(async (url: string) => void have.add(url));
  vi.stubGlobal('caches', {
    match: async (url: string) => (have.has(url) ? new Response('') : undefined),
    open: async () => ({ put }),
  });
  return put;
}

const setOnline = (onLine: boolean) => vi.stubGlobal('navigator', { onLine });

describe('before starting offline', () => {
  beforeEach(() => setOnline(false));
  afterEach(() => vi.unstubAllGlobals());

  it('names what OCR still lacks, and only while offline', async () => {
    const engine = ocrPacks([])[0].files.map((f) => f.url);
    fakeCaches(new Set([...engine, ocrLangUrl('eng')]));
    const msg = await ocrOfflineProblem(['eng', 'deu']);
    expect(msg).toContain('German');
    expect(msg).not.toContain('OCR engine');
    expect(msg).toMatch(/1\.3 MB/);
    expect(await ocrOfflineProblem(['eng'])).toBeNull();

    setOnline(true);
    expect(await ocrOfflineProblem(['eng', 'deu'])).toBeNull();
  });

  it('lists the engine when it is missing', async () => {
    fakeCaches(new Set());
    expect((await blockedOffline(ocrPacks(['eng']))).map((p) => p.id)).toEqual(['ocr-engine', 'ocr-eng']);
  });

  it('lets spelling start where the build lists no dictionaries (dev server)', async () => {
    fakeCaches(new Set());
    expect(await spellOfflineProblem('de')).toBeNull();
  });
});

describe('make available offline', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps only files that match their pin', async () => {
    const put = fakeCaches(new Set());
    const [regular, bold] = FONT_PACKS[1].files;
    vi.stubGlobal('fetch', async () => new Response('not the font'));
    await expect(makeAvailable([FONT_PACKS[1]])).rejects.toThrow(/checksum/);
    expect(put).not.toHaveBeenCalled();

    // A pack whose files are already here downloads nothing.
    fakeCaches(new Set([regular.url, bold.url]));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const progress = vi.fn();
    await makeAvailable([FONT_PACKS[1]], progress);
    expect(fetch).not.toHaveBeenCalled();
    expect(progress).toHaveBeenLastCalledWith(0, 0);
  });

  it('downloads each missing file once and reports progress', async () => {
    const have = new Set<string>();
    const put = fakeCaches(have);
    const files = new Map<string, Uint8Array>();
    // Stand-in packs with their own pins, so no real download is needed.
    const pack = (id: string, names: string[]) => ({
      id, group: 'ocr' as const, label: id,
      files: names.map((n) => {
        const b = new TextEncoder().encode(`file ${n}`);
        files.set(`https://cdn.test/${n}`, b);
        return { url: `https://cdn.test/${n}`, sha256: sha(b), size: b.length };
      }),
    });
    const fetch = vi.fn(async (url: string) => new Response(files.get(url)));
    vi.stubGlobal('fetch', fetch);
    const progress = vi.fn();
    await makeAvailable([pack('a', ['engine', 'eng']), pack('b', ['engine', 'deu'])], progress);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(put).toHaveBeenCalledTimes(3);
    expect([...have].sort()).toEqual(['https://cdn.test/deu', 'https://cdn.test/eng', 'https://cdn.test/engine']);
    const total = [...files.values()].reduce((s, b) => s + b.length, 0);
    expect(progress).toHaveBeenLastCalledWith(total, total);
  });
});
