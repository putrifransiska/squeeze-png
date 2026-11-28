// Analysis of a screenshot and the search for its smallest lossless PNG.
import { constants, deflateSync } from 'node:zlib';
import { zlib as libdeflateZlib } from './vendor/libdeflate/index.js';
import { BPP, assemblePng, filterRow, signedSum } from './pngio.mjs';

const SCREEN_LEVEL = 9;
const FINAL_LEVEL = 12;
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const ZOPFLI_MAX_RAW = 1300000;

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

export function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

function mortonKey(c) {
  const spread = (v) => {
    let x = v & 0xff;
    x = (x | (x << 4)) & 0x0f0f;
    x = (x | (x << 2)) & 0x3333;
    x = (x | (x << 1)) & 0x5555;
    return x;
  };
  return spread(c.rgba[0]) | (spread(c.rgba[1]) << 1) | (spread(c.rgba[2]) << 2);
}

function nnOrder(colours) {
  const rest = [...colours].sort((x, y) => y.count - x.count || x.word - y.word);
  const out = [rest.shift()];
  while (rest.length > 0) {
    const last = out[out.length - 1].rgba;
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const c = rest[i].rgba;
      const d = (c[0] - last[0]) ** 2 + (c[1] - last[1]) ** 2 + (c[2] - last[2]) ** 2 + ((c[3] - last[3]) ** 2 << 2);
      if (d < bd) { bd = d; bi = i; }
    }
    out.push(rest.splice(bi, 1)[0]);
  }
  return out;
}

const ORDERS = {
  count: (cs) => [...cs].sort((x, y) => y.count - x.count || x.word - y.word),
  lum: (cs) => [...cs].sort((x, y) => lum(x) - lum(y) || x.word - y.word),
  morton: (cs) => [...cs].sort((x, y) => mortonKey(x) - mortonKey(y) || x.word - y.word),
  nn: nnOrder,
};

function paletteEntries(colours, order) {
  const sorted = ORDERS[order](colours);
  const transparent = sorted.filter((c) => c.rgba[3] !== 255);
  const solid = sorted.filter((c) => c.rgba[3] === 255);
  transparent.sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  const entries = transparent.concat(solid);
  const plte = new Uint8Array(entries.length * 3);
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
  });
  const trns = transparent.length === 0 ? null : Uint8Array.from(transparent, (c) => c.rgba[3]);
  return { entries, plte, trns };
}

export function paletteForm(rgba, colours, order) {
  const { entries, plte, trns } = paletteEntries(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const u32 = wordsOf(rgba);
  const n = rgba.length >>> 2;
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) samples[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples, plte, trns, filters: PALETTE_FILTERS, name: `palette/${order}` };
}

const PALETTE_FILTERS = [0, 1, 2, 4, 'minsum'];
const CHANNEL_FILTERS = [0, 1, 2, 3, 4, 'minsum'];

export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of Object.keys(ORDERS)) forms.push(paletteForm(rgba, colours, order));
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  if (grey) {
    const ct = opaque || key !== null ? 0 : 4;
    forms.push({
      colourType: ct, bpp: BPP[ct], samples: samplesOf(rgba, ct),
      plte: null, trns: key !== null ? Uint8Array.of(0, key) : null,
      filters: CHANNEL_FILTERS, name: 'grey' + ct,
    });
  } else {
    const ct = opaque || key !== null ? 2 : 6;
    forms.push({
      colourType: ct, bpp: BPP[ct], samples: samplesOf(rgba, ct),
      plte: null,
      trns: key !== null ? Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff) : null,
      filters: CHANNEL_FILTERS, name: 'channels' + ct,
    });
  }
  return forms;
}
