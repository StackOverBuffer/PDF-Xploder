/**
 * PDF files from a web address (File › Open › From web address, or a pasted PDF link).
 *
 * The download is the same as for images (imageUrl.ts): the user's own browser asks the
 * website directly, without cookies or referrer, and can read the answer only if the
 * server allows it (CORS). Many document servers do not, so the messages suggest
 * downloading the file in the browser and opening it here instead.
 */
import { fetchBytesFromUrl, ImageUrlError, looksLikePdfUrl, parseImageUrl, type FetchOptions } from './imageUrl';

export { looksLikePdfUrl };

/** The largest PDF downloaded (a big scan, not a whole video by mistake). */
export const MAX_PDF_BYTES = 500 * 1024 * 1024;

/** A web address (http or https; the scheme may be left out, as in an address bar). */
export function parsePdfUrl(text: string): URL | null {
  const u = parseImageUrl(text);
  return u && u.protocol !== 'data:' ? u : null;
}

/** A PDF file starts with %PDF-, sometimes after a little junk (the standard allows up to 1024 bytes). */
export function isPdfBytes(b: Uint8Array): boolean {
  const head = new TextDecoder('latin1').decode(b.subarray(0, 1024));
  return head.includes('%PDF-');
}

/** The file name from a Content-Disposition header (RFC 6266: filename* first), if the server sends one the page may read. */
export function fileNameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')) || null;
    } catch {
      // Fall back to the plain name.
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  return (plain?.[1] ?? plain?.[2] ?? '').trim() || null;
}

/** The name the opened document gets: the server's file name, else the address's last part, ending in .pdf. */
export function pdfNameFromUrl(url: URL, disposition: string | null = null): string {
  let name = fileNameFromDisposition(disposition);
  if (!name) {
    const last = url.pathname.split('/').filter(Boolean).pop();
    try {
      name = last ? decodeURIComponent(last) : null;
    } catch {
      name = last ?? null;
    }
  }
  // No folders, and nothing a file system refuses.
  name = (name ?? '').split(/[\\/]/).pop()!.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim() || url.hostname || 'document';
  return /\.pdf$/i.test(name) ? name : `${name.replace(/\.[a-z0-9]{1,5}$/i, '')}.pdf`;
}

/**
 * Download a PDF file from a web address. Resolves with its bytes and a file name, or
 * rejects with an ImageUrlError that says what went wrong as far as the page can tell.
 */
export async function fetchPdfFromUrl(url: URL, o: FetchOptions = {}): Promise<{ bytes: Uint8Array; name: string }> {
  const { bytes, res } = await fetchBytesFromUrl(url, { ...o, maxBytes: MAX_PDF_BYTES, wrongType: 'notPdf' });
  if (!isPdfBytes(bytes)) throw new ImageUrlError('notPdf');
  // After a redirect the final address names the file better (…/download?id=3 → …/report.pdf).
  const final = res.url ? new URL(res.url) : url;
  return { bytes, name: pdfNameFromUrl([final, url].find(looksLikePdfUrl) ?? final, res.headers.get('content-disposition')) };
}

/** The English message (a translation key) for a problem; `{status}` is filled in by the caller. */
export function pdfUrlMessage(e: unknown): string {
  const problem = e instanceof ImageUrlError ? e.problem : 'blocked';
  switch (problem) {
    case 'invalid': return 'Enter a web address that starts with https://.';
    case 'insecure': return 'This address uses http://, which the browser does not allow here, and there is no https:// version. Download the file in your browser and open it here instead.';
    case 'offline': return 'You are offline. Connect to the internet to open a file from the web.';
    case 'status': return 'The server did not send the file (error {status}). Check the address.';
    case 'notPdf':
    case 'notImage': return 'This address does not lead to a PDF file but to a web page or another kind of file. Open the PDF in your browser and copy the address from there.';
    case 'tooLarge': return 'The file is larger than 500 MB. Download it in your browser and open it here instead.';
    case 'blocked':
    default: return 'The website does not allow other pages to load this file, or it could not be reached. Download the PDF in your browser and open it here, or drag it from the browser’s downloads into this window.';
  }
}
