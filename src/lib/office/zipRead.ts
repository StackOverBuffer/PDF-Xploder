/**
 * A ZIP reader for OOXML containers (.docx/.xlsx): parses the central directory and
 * returns entry name → decompressed bytes. Stored entries pass through; deflate entries
 * inflate through the platform's DecompressionStream (no dependency). Written for
 * document files, so it refuses what those files never contain: encryption and
 * implausible entry sizes.
 */

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const MAX_ENTRY = 512 * 1024 * 1024;

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function readZip(data: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // The end-of-central-directory record sits in the last 64 KiB (its comment may be that long).
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 64 * 1024 - 22); i--) {
    if (view.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  const nameDecoder = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (view.getUint32(at, true) !== CENTRAL) throw new Error('corrupt central directory');
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const compressedSize = view.getUint32(at + 20, true);
    const uncompressedSize = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localOffset = view.getUint32(at + 42, true);
    const name = nameDecoder.decode(data.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (uncompressedSize > MAX_ENTRY || uncompressedSize > data.length * 100) throw new Error('implausible entry size');
    if (flags & 1) throw new Error('encrypted archive');
    // The local header repeats the name and may carry its own extra field with a different length.
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('corrupt local header');
    if (view.getUint16(localOffset + 6, true) & 1) throw new Error('encrypted archive');
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const raw = data.subarray(start, start + compressedSize);
    if (method === 0) out.set(name, raw.slice());
    else if (method === 8) out.set(name, await inflate(raw));
    else throw new Error(`unsupported compression method ${method}`);
  }
  return out;
}
