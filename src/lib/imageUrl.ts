/**
 * Images from a web address (Insert › Image › From web address, or a pasted link).
 *
 * The app runs in the browser, so it can read an image from another website only if
 * that server allows it (CORS: `Access-Control-Allow-Origin`). Many image hosts and
 * CDNs do (Wikimedia, GitHub, Unsplash…), many ordinary websites do not. The browser
 * does not tell a page why such a request failed, so a refusal, a typo in the host
 * name and a missing connection look alike; `fetchImageFromUrl` names what it can
 * tell apart and the dialog suggests copying the image instead. Nothing goes through
 * a server of ours: the address is only requested by the user's own browser.
 */

export type ImageUrlProblem =
  /** Not a web address (or not an image data URL). */
  | 'invalid'
  /** An http:// address the page may not load from https:// (and the https:// one failed too). */
  | 'insecure'
  /** No answer the page may read: the server does not allow it (CORS), or it could not be reached. */
  | 'blocked'
  /** The browser is offline. */
  | 'offline'
  /** The server answered with an error status (404 and the like). */
  | 'status'
  /** The address leads to something that is not an image, e.g. a web page. */
  | 'notImage'
  /** The address leads to something that is not a PDF file, e.g. a web page (File › Open from web address). */
  | 'notPdf'
  /** Larger than the most that is downloaded (MAX_IMAGE_BYTES, or MAX_PDF_BYTES for a PDF). */
  | 'tooLarge';

export class ImageUrlError extends Error {
  constructor(readonly problem: ImageUrlProblem, readonly status?: number) {
    super(problem);
    this.name = 'ImageUrlError';
  }
}

/** The largest download accepted (a huge photo, not a whole video by mistake). */
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;

/**
 * The web address in some text, if it is one: http(s) (scheme optional, as typed in an
 * address bar) or an image data URL. Surrounding spaces, angle brackets and quotes go.
 */
export function parseImageUrl(text: string): URL | null {
  let s = text.trim().replace(/^[<"']+|[>"']+$/g, '').trim();
  if (!s || /\s/.test(s.replace(/^data:[^,]*,/, ''))) return null;
  if (/^data:image\//i.test(s)) {
    try {
      return new URL(s);
    } catch {
      return null;
    }
  }
  if (/^\/\//.test(s)) s = 'https:' + s;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    // "example.com/a.png" as typed in an address bar; a bare word is not an address.
    if (!/^[^/]+\.[a-z]{2,}(?::\d+)?(\/|$)/i.test(s)) return null;
    s = 'https://' + s;
  }
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? u : null;
  } catch {
    return null;
  }
}

const decodeEntities = (s: string) =>
  s.replace(/&(amp|quot|#39|apos|lt|gt);/g, (_, e: string) => ({ amp: '&', quot: '"', '#39': "'", apos: "'", lt: '<', gt: '>' })[e]!);

/**
 * The address of the first picture in copied web page content (text/html on the
 * clipboard, e.g. a selection that holds an image), made absolute against the page
 * it came from when the HTML says so.
 */
export function imageUrlFromHtml(html: string): URL | null {
  const img = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (!img) return null;
  const src = decodeEntities((img[1] ?? img[2] ?? img[3] ?? '').trim());
  if (/^data:image\//i.test(src)) return parseImageUrl(src);
  const base = /<base\b[^>]*?\shref\s*=\s*["']([^"']+)["']/i.exec(html)?.[1] ?? /SourceURL:(\S+)/.exec(html)?.[1];
  try {
    const u = base ? new URL(src, decodeEntities(base)) : new URL(src);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/** The address names a PDF file (its path ends in .pdf): a pasted link opens it rather than inserting an image (startup code, so here). */
export const looksLikePdfUrl = (url: URL) => /\.pdf$/i.test(url.pathname);

/** The image type from a file's first bytes (servers often send images as application/octet-stream). */
export function sniffImageType(b: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  const ascii = (i: number, s: string) => at(i, ...Array.from(s, (c) => c.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(0, 'GIF8')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(0, 'BM')) return 'image/bmp';
  if (at(0, 0, 0, 1, 0)) return 'image/x-icon';
  if (ascii(4, 'ftyp') && (ascii(8, 'avif') || ascii(8, 'avis'))) return 'image/avif';
  const head = new TextDecoder().decode(b.subarray(0, 512)).trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

/** The file name an address suggests, for the placed image's name. */
export function imageNameFromUrl(url: URL): string {
  if (url.protocol === 'data:') return 'image';
  const last = url.pathname.split('/').filter(Boolean).pop();
  try {
    return (last && decodeURIComponent(last)) || url.hostname;
  } catch {
    return last || url.hostname;
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface FetchOptions {
  fetch?: Fetch;
  signal?: AbortSignal;
  pageProtocol?: string;
  online?: boolean;
}

/**
 * Download a file from a web address in the user's own browser (no cookies, no referrer).
 * Rejects with an ImageUrlError that says what went wrong as far as the page can tell;
 * a web page instead of a file is `wrongType`. Shared by images and PDFs (pdfUrl.ts).
 */
export async function fetchBytesFromUrl(url: URL, o: FetchOptions & { maxBytes: number; wrongType: ImageUrlProblem }): Promise<{ bytes: Uint8Array; res: Response }> {
  const get = o.fetch ?? ((i, init) => fetch(i, init));
  const pageProtocol = o.pageProtocol ?? (typeof location !== 'undefined' ? location.protocol : 'https:');
  const online = o.online ?? (typeof navigator === 'undefined' || navigator.onLine !== false);
  if (url.protocol !== 'data:' && !online) throw new ImageUrlError('offline');
  // An https page may not read http:// (mixed content): ask for the https:// one instead.
  const insecure = url.protocol === 'http:' && pageProtocol === 'https:';
  const target = insecure ? url.href.replace(/^http:/, 'https:') : url.href;
  let res: Response;
  try {
    res = await get(target, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: o.signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ImageUrlError(insecure ? 'insecure' : 'blocked');
  }
  if (!res.ok) throw new ImageUrlError('status', res.status);
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > o.maxBytes) throw new ImageUrlError('tooLarge');
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (/^(text\/html|application\/xhtml|application\/json|text\/plain)/.test(type)) throw new ImageUrlError(o.wrongType);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > o.maxBytes) throw new ImageUrlError('tooLarge');
  return { bytes, res };
}

/**
 * Download an image from a web address. Resolves with a Blob of an image type, or
 * rejects with an ImageUrlError that says what went wrong as far as the page can tell.
 */
export async function fetchImageFromUrl(url: URL, o: FetchOptions = {}): Promise<Blob> {
  const { bytes } = await fetchBytesFromUrl(url, { ...o, maxBytes: MAX_IMAGE_BYTES, wrongType: 'notImage' });
  const sniffed = sniffImageType(bytes);
  if (!sniffed) throw new ImageUrlError('notImage');
  return new Blob([bytes as BlobPart], { type: sniffed });
}

/** The English message (a translation key) for a problem; `{status}` is filled in by the caller. */
export function imageUrlMessage(e: unknown): string {
  const problem = e instanceof ImageUrlError ? e.problem : 'blocked';
  switch (problem) {
    case 'invalid': return 'Enter a web address that starts with https://.';
    case 'insecure': return 'This address uses http://, which the browser does not allow here, and there is no https:// version. Copy the image in your browser and paste it with Ctrl+V instead.';
    case 'offline': return 'You are offline. Connect to the internet to load an image from the web.';
    case 'status': return 'The server did not send the image (error {status}). Check the address.';
    case 'notImage': return 'This address does not lead to an image. In your browser, right-click the image and choose “Copy image address”.';
    case 'tooLarge': return 'The image is larger than 50 MB.';
    case 'blocked':
    default: return 'The website does not allow other pages to load this image, or it could not be reached. Open the image in your browser, right-click it, choose “Copy image” and paste it here with Ctrl+V.';
  }
}

/**
 * An image address in pasted data that holds no image file: copied web content that
 * is just a picture (its HTML), or a copied image link. Text that only looks like an
 * address (no https://) is left alone, as is HTML with more than a picture in it.
 */
export function imageUrlFromClipboard(getData: (type: string) => string): URL | null {
  const html = getData('text/html');
  if (html) {
    const text = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ');
    if (!decodeEntities(text).trim()) {
      const u = imageUrlFromHtml(html);
      if (u) return u;
    }
  }
  const plain = (getData('text/uri-list') || getData('text/plain')).split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  if (plain.length !== 1 || !/^\s*<?["']?(https?:\/\/|data:image\/)/i.test(plain[0])) return null;
  return parseImageUrl(plain[0]);
}
