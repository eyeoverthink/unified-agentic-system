// Dependency-free TAR writer/reader (ustar + GNU longname) with optional gzip via node:zlib.
// No external packages: the format is 512-byte header blocks + padded data + zero end blocks.
import zlib from 'node:zlib';

const BLOCK = 512;

function writeString(buf, str, offset, length) {
  const bytes = Buffer.from(str, 'utf8');
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function writeOctal(buf, value, offset, length) {
  // octal digits padded with leading zeros, terminated by null/space per ustar convention
  const str = Math.floor(value).toString(8).padStart(length - 1, '0');
  writeString(buf, str, offset, length - 1);
  buf[offset + length - 1] = 0;
}

function splitUstarName(name) {
  // returns { name, prefix } fitting ustar fields, or null when GNU longname is required
  if (Buffer.byteLength(name, 'utf8') <= 100) return { name, prefix: '' };
  const parts = name.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join('/');
    const rest = parts.slice(i).join('/');
    if (Buffer.byteLength(rest, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name: rest, prefix };
    }
  }
  return null;
}

function buildHeader({ name, size, mtime, type = '0', mode = 0o644, prefix = '' }) {
  const buf = Buffer.alloc(BLOCK, 0);
  writeString(buf, name, 0, 100);
  writeOctal(buf, mode, 100, 8);
  writeOctal(buf, 0, 108, 8); // uid
  writeOctal(buf, 0, 116, 8); // gid
  writeOctal(buf, size, 124, 12);
  writeOctal(buf, Math.floor(mtime / 1000), 136, 12);
  buf[156] = type.charCodeAt(0);
  writeString(buf, 'ustar', 257, 6);
  writeString(buf, '00', 263, 2);
  writeString(buf, 'vaughn', 265, 32);
  writeString(buf, 'vaughn', 297, 32);
  if (prefix) writeString(buf, prefix, 345, 155);
  // checksum: chksum field counts as 8 spaces
  for (let i = 148; i < 156; i++) buf[i] = 0x20;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += buf[i];
  const chk = sum.toString(8).padStart(6, '0');
  writeString(buf, chk, 148, 6);
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function pad512(n) {
  return n % BLOCK === 0 ? 0 : BLOCK - (n % BLOCK);
}

// entries: [{ name, data: Buffer, mtime?, type? }] — type '0' file, '5' directory
export function createTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, '/').replace(/^\.?\//, '');
    const data = entry.type === '5' ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8');
    const mtime = entry.mtime ?? Date.now();
    const split = splitUstarName(normalized);
    if (split) {
      chunks.push(buildHeader({ name: split.name, prefix: split.prefix, size: data.length, mtime, type: entry.type || '0', mode: entry.mode ?? 0o644 }));
    } else {
      // GNU longname extension: an 'L' entry whose data is the real name
      const nameData = Buffer.from(normalized + '', 'utf8');
      chunks.push(buildHeader({ name: '././@LongLink', size: nameData.length + 1, mtime, type: 'L' }));
      chunks.push(nameData, Buffer.alloc(1), Buffer.alloc(pad512(nameData.length + 1)));
      chunks.push(buildHeader({ name: normalized.slice(0, 100), size: data.length, mtime, type: entry.type || '0', mode: entry.mode ?? 0o644 }));
    }
    if ((entry.type || '0') !== '5') {
      chunks.push(data);
      const pad = pad512(data.length);
      if (pad) chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(BLOCK * 2)); // end-of-archive zero blocks
  return Buffer.concat(chunks);
}

function readOctal(buf, offset, length) {
  let str = '';
  for (let i = offset; i < offset + length; i++) {
    const c = buf[i];
    if (c === 0 || c === 0x20) { if (str) break; continue; }
    str += String.fromCharCode(c);
  }
  return str ? parseInt(str, 8) : 0;
}

function readString(buf, offset, length) {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buf[end] !== 0) end++;
  return buf.toString('utf8', offset, end);
}

function verifyChecksum(header) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i];
  return sum === readOctal(header, 148, 8);
}

// returns [{ name, data, size, mtime, type }]
export function readTar(buf) {
  const entries = [];
  let pos = 0;
  let pendingLongName = null;
  while (pos + BLOCK <= buf.length) {
    const header = buf.subarray(pos, pos + BLOCK);
    if (header.every((b) => b === 0)) break; // zero block = end
    if (!verifyChecksum(header)) throw new Error(`tar header checksum mismatch at offset ${pos}`);
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156]);
    const mtime = readOctal(header, 136, 12) * 1000;
    const prefix = readString(header, 345, 155);
    let name = readString(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    pos += BLOCK;
    const data = buf.subarray(pos, pos + size);
    pos += size + pad512(size);
    if (type === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (pendingLongName) { name = pendingLongName; pendingLongName = null; }
    entries.push({ name, data: Buffer.from(data), size, mtime, type });
  }
  return entries;
}

export function createTarGz(entries) {
  return zlib.gzipSync(createTar(entries), { level: 6 });
}

export function readTarGz(buf) {
  return readTar(zlib.gunzipSync(buf));
}
