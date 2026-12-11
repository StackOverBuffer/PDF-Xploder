import { describe, expect, it } from 'vitest';
import { ImageUrlError } from '../src/lib/imageUrl';
import { fetchPdfFromUrl, fileNameFromDisposition, isPdfBytes, looksLikePdfUrl, parsePdfUrl, pdfNameFromUrl, pdfUrlMessage } from '../src/lib/pdfUrl';

const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ImageUrlError ? e.problem : `other: ${(e as Error).name}`;
  }
  return 'resolved';
};
/** A Response as fetch gives it, with the final address after redirects. */
const res = (body: BodyInit | null, init: ResponseInit = {}, url = '') => {
  const r = new Response(body, init);
  if (url) Object.defineProperty(r, 'url', { value: url });
  return r;
};

describe('parsePdfUrl', () => {
  it('takes web addresses, with or without the scheme, and nothing else', () => {
    expect(parsePdfUrl(' https://example.com/a.pdf ')?.href).toBe('https://example.com/a.pdf');
    expect(parsePdfUrl('example.com/docs/a.pdf')?.href).toBe('https://example.com/docs/a.pdf');
    for (const s of ['', 'report', 'data:image/png;base64,iVBORw0KGgo=', 'file:///C:/a.pdf', 'javascript:alert(1)']) expect(parsePdfUrl(s), s).toBeNull();
  });
  it('tells PDF links from other links', () => {
    expect(looksLikePdfUrl(new URL('https://a.example/x/Report.PDF'))).toBe(true);
    expect(looksLikePdfUrl(new URL('https://a.example/x.png?f=a.pdf'))).toBe(false);
  });
});

describe('file names', () => {
  it('reads Content-Disposition, preferring filename*', () => {
    expect(fileNameFromDisposition('attachment; filename="Bericht 2026.pdf"')).toBe('Bericht 2026.pdf');
    expect(fileNameFromDisposition("attachment; filename=a.pdf; filename*=UTF-8''%C3%9Cbersicht.pdf")).toBe('Übersicht.pdf');
    expect(fileNameFromDisposition('inline')).toBeNull();
    expect(fileNameFromDisposition(null)).toBeNull();
  });
  it('names the document after the address and always ends in .pdf', () => {
    expect(pdfNameFromUrl(new URL('https://a.example/docs/Gesch%C3%A4ftsbericht.pdf'))).toBe('Geschäftsbericht.pdf');
    expect(pdfNameFromUrl(new URL('https://a.example/download/123'))).toBe('123.pdf');
    expect(pdfNameFromUrl(new URL('https://a.example/'))).toBe('a.example.pdf');
    expect(pdfNameFromUrl(new URL('https://a.example/x'), 'attachment; filename="../../etc/a?.pdf"')).toBe('a_.pdf');
  });
});

describe('isPdfBytes', () => {
  it('finds the header, also after a little junk', () => {
    expect(isPdfBytes(PDF)).toBe(true);
    expect(isPdfBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...PDF]))).toBe(true);
    expect(isPdfBytes(new TextEncoder().encode('<!doctype html><title>Login</title>'))).toBe(false);
  });
});

describe('fetchPdfFromUrl', () => {
  const url = new URL('https://docs.example/files/report.pdf');
  it('returns the bytes and the name, also when the server calls it octet-stream', async () => {
    const file = await fetchPdfFromUrl(url, { fetch: async () => res(PDF, { headers: { 'content-type': 'application/octet-stream' } }), online: true });
    expect(file.bytes.length).toBe(PDF.length);
    expect(file.name).toBe('report.pdf');
  });
  it('asks without cookies or referrer', async () => {
    let init: RequestInit | undefined;
    await fetchPdfFromUrl(url, { fetch: async (_, i) => ((init = i), res(PDF)), online: true });
    expect(init).toMatchObject({ mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
  });
  it('names the file after the address it was redirected to, or the server’s file name', async () => {
    const dl = new URL('https://docs.example/download?id=7');
    expect((await fetchPdfFromUrl(dl, { fetch: async () => res(PDF, {}, 'https://cdn.example/x/Plan.pdf'), online: true })).name).toBe('Plan.pdf');
    expect((await fetchPdfFromUrl(dl, { fetch: async () => res(PDF, { headers: { 'content-disposition': 'attachment; filename="Antrag.pdf"' } }), online: true })).name).toBe('Antrag.pdf');
  });
  it('says what went wrong', async () => {
    expect(await problem(fetchPdfFromUrl(url, { fetch: async () => res('<html>', { headers: { 'content-type': 'text/html' } }), online: true }))).toBe('notPdf');
    expect(await problem(fetchPdfFromUrl(url, { fetch: async () => res(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), online: true }))).toBe('notPdf');
    expect(await problem(fetchPdfFromUrl(url, { fetch: async () => res(null, { status: 404 }), online: true }))).toBe('status');
    expect(await problem(fetchPdfFromUrl(url, { fetch: async () => Promise.reject(new TypeError('Failed to fetch')), online: true }))).toBe('blocked');
    expect(await problem(fetchPdfFromUrl(url, { online: false }))).toBe('offline');
    expect(await problem(fetchPdfFromUrl(new URL('http://docs.example/a.pdf'), { fetch: async () => Promise.reject(new TypeError('x')), pageProtocol: 'https:', online: true }))).toBe('insecure');
    expect(await problem(fetchPdfFromUrl(url, { fetch: async () => res(PDF, { headers: { 'content-length': String(600 * 1024 * 1024) } }), online: true }))).toBe('tooLarge');
  });
  it('tries https:// for an http:// address on an https page', async () => {
    let asked = '';
    await fetchPdfFromUrl(new URL('http://docs.example/a.pdf'), { fetch: async (u) => ((asked = u), res(PDF)), pageProtocol: 'https:', online: true });
    expect(asked).toBe('https://docs.example/a.pdf');
  });
  it('passes a cancel through', async () => {
    const abort = new DOMException('Aborted', 'AbortError');
    expect(await problem(fetchPdfFromUrl(url, { fetch: async () => Promise.reject(abort), online: true }))).toBe('other: AbortError');
  });
  it('has a message for every problem, with {status} where it is needed', () => {
    for (const p of ['invalid', 'insecure', 'blocked', 'offline', 'status', 'notPdf', 'tooLarge'] as const) expect(pdfUrlMessage(new ImageUrlError(p)).length).toBeGreaterThan(20);
    expect(pdfUrlMessage(new ImageUrlError('status'))).toContain('{status}');
    expect(pdfUrlMessage(new Error('?'))).toBe(pdfUrlMessage(new ImageUrlError('blocked')));
  });
});
