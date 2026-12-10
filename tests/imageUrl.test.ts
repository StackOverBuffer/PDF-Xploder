import { describe, expect, it } from 'vitest';
import { fetchImageFromUrl, imageNameFromUrl, imageUrlFromClipboard, imageUrlFromHtml, ImageUrlError, imageUrlMessage, parseImageUrl, sniffImageType } from '../src/lib/imageUrl';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const res = (body: BodyInit | null, init: ResponseInit = {}) => new Response(body, init);
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ImageUrlError ? e.problem : `other: ${(e as Error).name}`;
  }
  return 'resolved';
};

describe('parseImageUrl', () => {
  it('accepts web addresses, with or without the scheme', () => {
    expect(parseImageUrl('  https://example.com/a.png ')?.href).toBe('https://example.com/a.png');
    expect(parseImageUrl('example.com/pics/a.jpg')?.href).toBe('https://example.com/pics/a.jpg');
    expect(parseImageUrl('//cdn.example.org/x.webp')?.href).toBe('https://cdn.example.org/x.webp');
    expect(parseImageUrl('<https://example.com/a.png>')?.href).toBe('https://example.com/a.png');
    expect(parseImageUrl('data:image/png;base64,iVBORw0KGgo=')?.protocol).toBe('data:');
  });
  it('rejects what is not an address', () => {
    for (const s of ['', 'hello', 'hello world', 'ftp://example.com/a.png', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>x</b>']) expect(parseImageUrl(s), s).toBeNull();
  });
});

describe('addresses in pasted data', () => {
  it('finds the picture in copied web content', () => {
    expect(imageUrlFromHtml('<meta charset="utf-8"><img src="https://a.example/x.png?a=1&amp;b=2" alt="">')?.href).toBe('https://a.example/x.png?a=1&b=2');
    expect(imageUrlFromHtml("<img alt='y' src='/i/y.jpg'>")).toBeNull();
    expect(imageUrlFromHtml('Version:0.9\nSourceURL:https://site.example/post/1\n<img src="/i/y.jpg">')?.href).toBe('https://site.example/i/y.jpg');
  });
  it('takes a picture alone or an image link, not a selection with text', () => {
    const data = (d: Record<string, string>) => (t: string) => d[t] ?? '';
    expect(imageUrlFromClipboard(data({ 'text/html': '<!--StartFragment--><img src="https://a.example/x.png"><!--EndFragment-->' }))?.href).toBe('https://a.example/x.png');
    expect(imageUrlFromClipboard(data({ 'text/html': '<p>Some words <img src="https://a.example/x.png"></p>', 'text/plain': 'Some words' }))).toBeNull();
    expect(imageUrlFromClipboard(data({ 'text/plain': 'https://a.example/x.png' }))?.href).toBe('https://a.example/x.png');
    expect(imageUrlFromClipboard(data({ 'text/plain': 'example.com/x.png' }))).toBeNull();
    expect(imageUrlFromClipboard(data({ 'text/plain': 'https://a.example/1.png\nhttps://a.example/2.png' }))).toBeNull();
  });
});

describe('sniffImageType', () => {
  it('recognises image files by their first bytes', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageType(new TextEncoder().encode('GIF89a'))).toBe('image/gif');
    expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageType(new TextEncoder().encode('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml');
    expect(sniffImageType(new TextEncoder().encode('<!doctype html><html>'))).toBeNull();
  });
});

describe('fetchImageFromUrl', () => {
  const url = new URL('https://img.example/a.png');
  it('returns the image with its real type, also when the server calls it octet-stream', async () => {
    const blob = await fetchImageFromUrl(url, { fetch: async () => res(PNG, { headers: { 'content-type': 'application/octet-stream' } }), online: true });
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBe(PNG.length);
  });
  it('asks without cookies or referrer', async () => {
    let init: RequestInit | undefined;
    await fetchImageFromUrl(url, { fetch: async (_, i) => ((init = i), res(PNG)), online: true });
    expect(init).toMatchObject({ mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
  });
  it('names what went wrong', async () => {
    const refused = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await problem(fetchImageFromUrl(url, { fetch: refused, online: true }))).toBe('blocked');
    expect(await problem(fetchImageFromUrl(url, { fetch: refused, online: false }))).toBe('offline');
    expect(await problem(fetchImageFromUrl(url, { fetch: async () => res('nope', { status: 404 }), online: true }))).toBe('status');
    expect(await problem(fetchImageFromUrl(url, { fetch: async () => res('<html></html>', { headers: { 'content-type': 'text/html' } }), online: true }))).toBe('notImage');
    expect(await problem(fetchImageFromUrl(url, { fetch: async () => res('%PDF-1.7'), online: true }))).toBe('notImage');
    expect(await problem(fetchImageFromUrl(url, { fetch: async () => res(PNG, { headers: { 'content-length': String(60 * 1024 * 1024) } }), online: true }))).toBe('tooLarge');
  });
  it('asks for https:// instead of http:// from an https page', async () => {
    const seen: string[] = [];
    await fetchImageFromUrl(new URL('http://img.example/a.png'), { fetch: async (u) => (seen.push(u), res(PNG)), pageProtocol: 'https:', online: true });
    expect(seen).toEqual(['https://img.example/a.png']);
    const refused = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await problem(fetchImageFromUrl(new URL('http://img.example/a.png'), { fetch: refused, pageProtocol: 'https:', online: true }))).toBe('insecure');
  });
  it('passes a cancel through', async () => {
    const aborted = async () => {
      throw new DOMException('aborted', 'AbortError');
    };
    expect(await problem(fetchImageFromUrl(url, { fetch: aborted, online: true }))).toBe('other: AbortError');
  });
  it('has a message for each problem and a name for the image', () => {
    for (const p of ['invalid', 'insecure', 'blocked', 'offline', 'status', 'notImage', 'tooLarge'] as const) expect(imageUrlMessage(new ImageUrlError(p)).length).toBeGreaterThan(10);
    expect(imageNameFromUrl(new URL('https://a.example/pics/M%C3%BCnchen.jpg?w=2'))).toBe('München.jpg');
    expect(imageNameFromUrl(new URL('https://a.example/'))).toBe('a.example');
  });
});
