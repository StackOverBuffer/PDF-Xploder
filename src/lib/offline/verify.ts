/**
 * Downloads checked against a pinned SHA-256 (lib/offline/pinned.ts for jsDelivr files,
 * the build's offline.json for the app's own spelling files). A file that does not
 * match is never used or kept.
 */
import { CDN_PINS, type Pin } from './pinned';

/** Pins learned at run time (the spelling files of this build, see lib/offline/index.ts). */
const extraPins = new Map<string, Pin>();

export function addPins(pins: Record<string, Pin>) {
  for (const [url, p] of Object.entries(pins)) extraPins.set(url, p);
}

export const pinFor = (url: string): Pin | undefined => CDN_PINS[url] ?? extraPins.get(url);

export class IntegrityError extends Error {
  constructor(readonly url: string) {
    super(`The download of ${url} does not match its expected checksum and was discarded.`);
    this.name = 'IntegrityError';
  }
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Throws IntegrityError when `url` has a pin and `data` does not match it. */
export async function checkPinned(url: string, data: ArrayBuffer | Uint8Array, pin = pinFor(url)): Promise<void> {
  if (pin && (data.byteLength !== pin.size || (await sha256Hex(data)) !== pin.sha256)) throw new IntegrityError(url);
}

/**
 * Fetch `url` and check it against its pin. Returns the bytes, and an untouched copy
 * of the answer (for the offline cache, with its headers).
 */
export async function fetchPinned(url: string, pin = pinFor(url), signal?: AbortSignal): Promise<{ bytes: ArrayBuffer; response: Response }> {
  const res = await fetch(url, { signal });
  // The service worker already refused it (pwa/sw.js).
  if (res.headers.get('x-checksum-mismatch')) throw new IntegrityError(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const response = res.clone();
  const bytes = await res.arrayBuffer();
  await checkPinned(url, bytes, pin);
  return { bytes, response };
}
