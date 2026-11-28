// PNG read/write and the five filters, bit depth 8, non-interlaced.
import { inflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
export const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function u32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

// Reads a PNG the contest accepts (8 bit, not interlaced, colour types 0/2/3/4/6) as RGBA.
export function readPng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80) throw new Error('not a PNG');
  let at = 8;
  let width = 0, height = 0, depth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = u32(bytes, at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = u32(data, 0); height = u32(data, 4); depth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error(`unsupported PNG depth ${depth} interlace ${interlace}`);
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error('unsupported colour type ' + colourType);
  const stride = width * ch;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const rgba = new Uint8Array(width * height * 4);
  const line = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  let hasPrev = false;
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[pos++];
    const src = raw.subarray(pos, pos + stride);
    pos += stride;
    unfilterRow(ft, src, hasPrev ? prev : null, ch, line);
    const o = y * width * 4;
    if (colourType === 6) rgba.set(line, o);
    else if (colourType === 2) {
      for (let x = 0, s = 0, d = o; x < width; x++, s += 3, d += 4) {
        rgba[d] = line[s]; rgba[d + 1] = line[s + 1]; rgba[d + 2] = line[s + 2]; rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = o; x < width; x++, d += 4) {
        rgba[d] = line[x]; rgba[d + 1] = line[x]; rgba[d + 2] = line[x]; rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = o; x < width; x++, s += 2, d += 4) {
        rgba[d] = line[s]; rgba[d + 1] = line[s]; rgba[d + 2] = line[s]; rgba[d + 3] = line[s + 1];
      }
    } else {
      for (let x = 0, d = o; x < width; x++, d += 4) {
        const i = line[x];
        rgba[d] = plte[i * 3]; rgba[d + 1] = plte[i * 3 + 1]; rgba[d + 2] = plte[i * 3 + 2];
        rgba[d + 3] = trns !== null && i < trns.length ? trns[i] : 255;
      }
    }
    prev.set(line);
    hasPrev = true;
  }
  return { width, height, rgba };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function unfilterRow(type, src, prev, bpp, out) {
  const n = src.length;
  if (type === 0) { out.set(src); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (src[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(src); return; }
    for (let i = 0; i < n; i++) out[i] = (src[i] + prev[i]) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = (src[i] + ((a + b) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = (src[i] + paeth(a, b, c)) & 0xff;
  }
}

export function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return out; }
  const up = prev === null ? null : prev;
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = up === null ? 0 : up[i];
    let pred;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, up !== null && i >= bpp ? up[i - bpp] : 0);
    out[i] = (cur[i] - pred) & 0xff;
  }
  return out;
}

export function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

export function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    out[at] = data.length >>> 24; out[at + 1] = (data.length >>> 16) & 0xff;
    out[at + 2] = (data.length >>> 8) & 0xff; out[at + 3] = data.length & 0xff;
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    const crc = crc32(out, at + 4, at + 8 + data.length);
    out[at + 8 + data.length] = crc >>> 24;
    out[at + 9 + data.length] = (crc >>> 16) & 0xff;
    out[at + 10 + data.length] = (crc >>> 8) & 0xff;
    out[at + 11 + data.length] = crc & 0xff;
    at += 12 + data.length;
  }
  return out;
}

export function ihdrOf(width, height, colourType) {
  return Uint8Array.of(
    width >>> 24, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
    height >>> 24, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
    8, colourType, 0, 0, 0,
  );
}

export function assemblePng(width, height, form, zlibStream) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', zlibStream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
