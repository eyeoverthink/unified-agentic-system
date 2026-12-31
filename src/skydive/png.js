// Exact dependency-free PNG codec — 8-bit RGB/RGBA non-interlaced only.
// Exactness argument: unfiltering is integer arithmetic mod 256 — every byte exact by
// construction, no approximation anywhere in the pipeline. Everything outside the exact
// class (16-bit, palette, grayscale, interlaced) refuses honestly rather than decoding wrong.
import { inflateSync, deflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// CRC-32 (PNG variant) — exact table-driven integer arithmetic
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}


/**
 * Decode a PNG buffer into exact pixels. Returns { width, height, bpp, pixels } —
 * pixels interleaved in scanline order, bpp 3 (RGB) or 4 (RGBA), no alpha expansion,
 * no color conversion: the bytes are exactly what the encoder wrote.
 */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('not a PNG file — signature mismatch');
  }
  let pos = 8;
  let width = 0; let height = 0; let bitDepth = 0; let colorType = 0; let interlace = 0;
  const idat = [];
  let sawIend = false;
  while (pos + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    if (dataStart + len + 4 > buffer.length) throw new Error(`truncated PNG chunk ${type}`);
    // exact integrity: every chunk CRC verified — corrupted input refuses honestly, never decodes wrong
    const crcExpected = buffer.readUInt32BE(dataStart + len);
    const crcActual = crc32(buffer.subarray(pos + 4, dataStart + len));
    if (crcActual !== crcExpected) throw new Error(`PNG chunk ${type} CRC mismatch — corrupt file refuses honestly`);
    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      interlace = buffer[dataStart + 12];
    } else if (type === 'IDAT') {
      idat.push(buffer.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    pos = dataStart + len + 4; // data + crc
  }
  if (!sawIend) throw new Error('PNG missing IEND — truncated file');
  if (!width || !height) throw new Error('PNG missing IHDR');
  if (bitDepth !== 8) throw new Error(`PNG bit depth ${bitDepth} — only 8-bit decodes exactly here, refusing honestly`);
  if (interlace !== 0) throw new Error('interlaced PNG — Adam7 is outside the exact class, refusing honestly');
  const bpp = { 2: 3, 6: 4 }[colorType];
  if (!bpp) throw new Error(`PNG color type ${colorType} — only RGB(2)/RGBA(6) decode exactly here, refusing honestly`);
  if (!idat.length) throw new Error('PNG has no image data');

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) {
    throw new Error(`PNG data length ${raw.length} != exactly ${height * (stride + 1)} — corrupt stream`);
  }
  const pixels = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const src = rowStart + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? pixels[dst + x - bpp] : 0;
      const b = y > 0 ? pixels[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[dst - stride + x - bpp] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = (v + a) & 0xff;
      else if (filter === 2) out = (v + b) & 0xff;
      else if (filter === 3) out = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (v + paeth(a, b, c)) & 0xff;
      else throw new Error(`PNG filter type ${filter} at row ${y} — invalid stream`);
      pixels[dst + x] = out;
    }
  }
  return { width, height, bpp, pixels };
}

/** Encode exact pixels as a filter-0 PNG — byte-exact roundtrip for decode(encode(x)) == x. */
export function encodePng({ width, height, bpp, pixels }) {
  if (![3, 4].includes(bpp)) throw new Error('encode supports bpp 3/4 exactly');
  const stride = width * bpp;
  if (pixels.length !== height * stride) throw new Error('pixel buffer size mismatch');
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw, { level: 9 });
  const chunk = (type, data) => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13); // zero-filled: compression/filter/interlace MUST be exact zeros, never uninitialized memory
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = bpp === 4 ? 6 : 2;
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Exact crop — integer-index sub-image copy, no interpolation anywhere. */
export function cropPixels({ width, height, bpp, pixels }, { x, y, width: w, height: h }) {
  if (![x, y, w, h].every((v) => Number.isInteger(v))) throw new Error('crop rectangle must be exact integers');
  if (w <= 0 || h <= 0) throw new Error('crop dimensions must be positive');
  if (x < 0 || y < 0 || x + w > width || y + h > height) {
    throw new Error(`crop ${x},${y} ${w}x${h} outside the ${width}x${height} frame — refusing honestly`);
  }
  const out = Buffer.allocUnsafe(w * h * bpp);
  for (let row = 0; row < h; row++) {
    pixels.copy(out, row * w * bpp, ((y + row) * width + x) * bpp, ((y + row) * width + x + w) * bpp);
  }
  return { width: w, height: h, bpp, pixels: out };
}
