import { expect, it } from 'vitest';
import { zip } from '../src/lib/zip';
import { readZip } from '../src/lib/office/zipRead';

const enc = new TextEncoder();
const u8 = (s: string) => enc.encode(s);
const decoder = new TextDecoder();

it('reads stored entries written by our own zip writer', async () => {
  const m = await readZip(zip([{ name: 'a.txt', data: u8('hello') }, { name: 'dir/b.txt', data: u8('welt') }]));
  expect(decoder.decode(m.get('a.txt'))).toBe('hello');
  expect(decoder.decode(m.get('dir/b.txt'))).toBe('welt');
});

it('rejects an archive whose entry is flagged encrypted', async () => {
  const z = zip([{ name: 'a.txt', data: u8('x') }]);
  const view = new DataView(z.buffer);
  for (let i = 0; i < z.length - 4; i++) if (view.getUint32(i, true) === 0x04034b50) view.setUint16(i + 6, view.getUint16(i + 6, true) | 1, true);
  await expect(readZip(z)).rejects.toThrow('encrypted');
});

it('rejects an entry that declares an implausible uncompressed size', async () => {
  const z = zip([{ name: 'a.txt', data: u8('x') }]);
  const view = new DataView(z.buffer);
  for (let i = 0; i < z.length - 4; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 0xffffffff, true);
  await expect(readZip(z)).rejects.toThrow('implausible');
});

/** A minimal ZIP with one entry of the given compression method, for the inflate test. */
function zipWith(method: number, name: string, data: Uint8Array): Uint8Array {
  const nameBytes = u8(name);
  const out = (n: number) => new Uint8Array(n);
  const put = (into: Uint8Array, at: number, bytes: Uint8Array) => into.set(bytes, at);
  const u16 = (v: number) => new Uint8Array([v & 255, (v >> 8) & 255]);
  const u32 = (v: number) => new Uint8Array([v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255]);
  const localLength = 30 + nameBytes.length + data.length;
  const local = out(localLength);
  put(local, 0, u32(0x04034b50)); put(local, 4, u16(20)); put(local, 6, u16(0)); put(local, 8, u16(method));
  put(local, 10, u16(0)); put(local, 12, u16(0)); put(local, 14, u32(0)); put(local, 18, u32(data.length));
  put(local, 22, u32(data.length)); put(local, 26, u16(nameBytes.length)); put(local, 28, u16(0));
  put(local, 30, nameBytes); put(local, 30 + nameBytes.length, data);
  const centralLength = 46 + nameBytes.length;
  const central = out(centralLength);
  put(central, 0, u32(0x02014b50)); put(central, 4, u16(20)); put(central, 6, u16(20)); put(central, 8, u16(0));
  put(central, 10, u16(method)); put(central, 12, u16(0)); put(central, 14, u16(0)); put(central, 16, u32(0));
  put(central, 20, u32(data.length)); put(central, 24, u32(data.length)); put(central, 28, u16(nameBytes.length));
  put(central, 30, u16(0)); put(central, 32, u16(0)); put(central, 34, u16(0)); put(central, 36, u16(0));
  put(central, 38, u32(0)); put(central, 42, u32(0)); put(central, 46, nameBytes);
  const eocd = out(22);
  put(eocd, 0, u32(0x06054b50)); put(eocd, 8, u16(1)); put(eocd, 10, u16(1)); put(eocd, 12, u32(centralLength));
  put(eocd, 16, u32(localLength)); put(eocd, 20, u16(0));
  const all = out(localLength + centralLength + 22);
  put(all, 0, local); put(all, localLength, central); put(all, localLength + centralLength, eocd);
  return all;
}

const hasCompression = typeof CompressionStream !== 'undefined';

it.skipIf(!hasCompression)('inflates a deflate entry', async () => {
  const stream = new Blob([u8('compressed payload')]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const deflated = new Uint8Array(await new Response(stream).arrayBuffer());
  const m = await readZip(zipWith(8, 'c.bin', deflated));
  expect(decoder.decode(m.get('c.bin'))).toBe('compressed payload');
});

import { blocksToMarkdown, type Block } from '../src/lib/office/blocks';

it('renders headings, lists, paragraphs and tables to Markdown', () => {
  const blocks: Block[] = [
    { kind: 'heading', level: 2, text: 'Terms' },
    { kind: 'para', text: 'Payment net 30.' },
    { kind: 'list', marker: 'bullet', text: 'first' },
    { kind: 'list', marker: 'bullet', text: 'second' },
    { kind: 'table', rows: [['a|b', '2'], ['c', '3']] },
  ];
  const md = blocksToMarkdown(blocks);
  expect(md).toContain('## Terms');
  expect(md).toContain('Payment net 30.');
  expect(md).toContain('- first');
  expect(md).toContain('- second');
  expect(md).toContain('a\\|b | 2');
  expect(md).toContain('| --- |');
});

it('renders an empty block list as an empty document', () => {
  expect(blocksToMarkdown([])).toBe('');
});
