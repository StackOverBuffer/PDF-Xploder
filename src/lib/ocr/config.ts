/**
 * Where the OCR engine comes from. tesseract.js itself is bundled (and loaded
 * lazily); its worker script, WebAssembly core and language data are fetched
 * from jsDelivr with pinned versions and checked against pinned hashes
 * (lib/offline/pinned.ts). Everything is configurable here, e.g. to self-host the
 * files or to serve them from node_modules in tests.
 */
import { OCR_CORE_DIR, OCR_WORKER_URL, ocrLangUrl } from '../offline/pinned';

export { TESSERACT_VERSION, TESSERACT_CORE_VERSION, TESSDATA_VERSION } from '../offline/pinned';

export interface OcrPaths {
  /** tesseract.js worker script. */
  workerUrl: string;
  /** Directory with the tesseract-core*.wasm.js variants (SIMD is picked automatically). */
  coreUrl: string;
  /** URL of the gzipped LSTM ("best_int") traineddata of a language. */
  langUrl: (lang: string) => string;
}

export const DEFAULT_PATHS: OcrPaths = {
  workerUrl: OCR_WORKER_URL,
  coreUrl: OCR_CORE_DIR,
  langUrl: ocrLangUrl,
};

let paths: OcrPaths = DEFAULT_PATHS;

export const ocrPaths = () => paths;

/** Override some or all locations (tests, self-hosting). */
export function setOcrPaths(p: Partial<OcrPaths>) {
  paths = { ...paths, ...p };
}

// The probes tesseract.js itself runs (wasm-feature-detect 1.x, MIT): tiny modules that only
// validate where the engine supports SIMD, or relaxed SIMD.
const SIMD = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];
const RELAXED_SIMD = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11];
const supports = (bytes: number[]) => {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(new Uint8Array(bytes));
  } catch {
    return false;
  }
};

/**
 * The WebAssembly core this device runs (the LSTM-only build in its fastest variant),
 * picked the way tesseract.js picks it. The app loads exactly this file, so it is
 * also the one "Make available offline" downloads.
 */
export function coreFile(): string {
  const variant = supports(RELAXED_SIMD) ? 'relaxedsimd-' : supports(SIMD) ? 'simd-' : '';
  return `${paths.coreUrl.replace(/\/$/, '')}/tesseract-core-${variant}lstm.wasm.js`;
}

/** Languages offered in the dialog (tesseract codes). */
export const OCR_LANGUAGES: { code: string; label: string }[] = [
  { code: 'deu', label: 'German' },
  { code: 'eng', label: 'English' },
  { code: 'fra', label: 'French' },
  { code: 'ita', label: 'Italian' },
  { code: 'spa', label: 'Spanish' },
  { code: 'nld', label: 'Dutch' },
  { code: 'pol', label: 'Polish' },
];

export const DEFAULT_THREADS = () => Math.max(1, Math.min(typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2, 4));
