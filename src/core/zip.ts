// Minimal ZIP reader and writer on node:zlib. Reads what common tools write, and refuses the rest by name.

import zlib from 'node:zlib';

export interface ArchiveFile {
  path: string;
  content: Buffer;
}

export interface ArchiveLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const END_SIZE = 22;
const UTF8_FLAG = 0x800;
/** 1 January 1980, the first date ZIP can hold. A fixed date makes equal content give equal bytes. */
const DOS_DATE = 0x21;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** zlib.crc32 needs Node.js 20.15, and korsa supports 20.0. */
export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function writeZip(files: readonly ArchiveFile[]): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { path, content } of files) {
    const name = Buffer.from(path, 'utf8');
    const deflated = zlib.deflateRawSync(content);
    const [method, data] = deflated.length < content.length ? [8, deflated] : [0, content];
    // Both headers share the fields from "version needed" to "extra length".
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(UTF8_FLAG, 2);
    shared.writeUInt16LE(method, 4);
    shared.writeUInt16LE(DOS_DATE, 8);
    shared.writeUInt32LE(crc32(content), 10);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(content.length, 18);
    shared.writeUInt16LE(name.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL, 0);
    parts.push(local, shared, name, data);

    const start = Buffer.alloc(6);
    start.writeUInt32LE(CENTRAL, 0);
    start.writeUInt16LE((3 << 8) | 20, 4);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    rest.writeUInt32LE(offset, 10);
    directory.push(start, shared, rest, name);
    offset += 30 + name.length + data.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(END_SIZE);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

function findEnd(zip: Buffer): number {
  // The end record is last, followed only by a comment of up to 65,535 bytes.
  for (let i = zip.length - END_SIZE; i >= Math.max(0, zip.length - END_SIZE - 0xffff); i--) {
    if (zip.readUInt32LE(i) === END && i + END_SIZE + zip.readUInt16LE(i + 20) === zip.length) return i;
  }
  throw new Error('This is not a complete ZIP file');
}

/** Reads every file of a ZIP. `limits` are checked against real output, not against what the ZIP claims. */
export function readZip(zip: Buffer, limits: ArchiveLimits): ArchiveFile[] {
  try {
    return readEntries(zip, limits);
  } catch (err) {
    if (err instanceof RangeError && (err as NodeJS.ErrnoException).code === 'ERR_OUT_OF_RANGE') throw new Error('This ZIP file is damaged');
    throw err;
  }
}

function readEntries(zip: Buffer, limits: ArchiveLimits): ArchiveFile[] {
  const end = findEnd(zip);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  if (count > limits.files) throw new Error(`The ZIP holds ${count} entries, and the most allowed is ${limits.files}`);

  const out: ArchiveFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== CENTRAL) throw new Error('This ZIP file is damaged');
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const local = zip.readUInt32LE(at + 42);
    // Older Windows tools write backslashes.
    const path = zip.toString('utf8', at + 46, at + 46 + nameLength).replaceAll('\\', '/');
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (path.endsWith('/')) continue;

    if (flags & 1) throw new Error(`"${path}" is encrypted. Export the ZIP without a password`);
    if ((mode & 0o170000) === 0o120000) throw new Error(`"${path}" is a symbolic link, which korsa never follows`);
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error('ZIP64 archives are not supported');
    if (method !== 0 && method !== 8) throw new Error(`"${path}" uses a compression method korsa cannot read`);
    if (seen.has(path)) throw new Error(`The ZIP holds "${path}" twice`);
    seen.add(path);
    if (size > limits.fileBytes) throw new Error(`"${path}" is larger than ${limits.fileBytes} bytes`);
    total += size;
    if (total > limits.totalBytes) throw new Error(`The ZIP unpacks to more than ${limits.totalBytes} bytes`);

    if (zip.readUInt32LE(local) !== LOCAL) throw new Error('This ZIP file is damaged');
    const dataAt = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(dataAt, dataAt + packed);
    let content: Buffer;
    try {
      // One byte more than declared is enough to catch an entry that lies about its size.
      content = method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data, { maxOutputLength: size + 1 });
    } catch {
      throw new Error(`"${path}" in the ZIP is damaged`);
    }
    if (content.length !== size || crc32(content) !== crc) throw new Error(`"${path}" in the ZIP is damaged`);
    out.push({ path, content });
  }
  return out;
}
