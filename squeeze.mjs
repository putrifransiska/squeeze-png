// The candidate search: forms x filter strategies, screened with libdeflate, the finalists at level 12
// and zopfli on the small streams.
import { deflateSync } from 'node:zlib';
import { zlib as libdeflateZlib } from './vendor/libdeflate/index.js';
import zopfliPkg from './vendor/zopfli/index.js';
import { assemblePng, filterRow, signedSum } from './pngio.mjs';
import { formsOf } from './forms.mjs';

const SCREEN_LEVEL = 9;
const FINAL_LEVEL = 12;
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const ZOPFLI_MAX_RAW = 960000;
const FINALIST_SLACK = 1.02;

const zopfliZlib = zopfliPkg.zlibAsync;

export function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

export async function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  const records = [];
  for (const form of forms) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = libdeflateZlib(data, SCREEN_LEVEL);
      records.push({ form, choice, data, bytes: z.length + chunkBytes(form) });
    }
  }
  records.sort((a, b) => a.bytes - b.bytes);

  // A real deflate cost for every row, on the strongest form only.
  const lead = records[0];
  const brute = filtered(lead.form.samples, width, height, lead.form.bpp, 'brute');
  records.push({
    form: lead.form, choice: 'brute', data: brute,
    bytes: libdeflateZlib(brute, SCREEN_LEVEL).length + chunkBytes(lead.form),
  });
  records.sort((a, b) => a.bytes - b.bytes);

  const finalists = records.filter((r) => r.bytes <= records[0].bytes * FINALIST_SLACK).slice(0, 3);
  let best = null;
  for (const rec of finalists) {
    let z = libdeflateZlib(rec.data, FINAL_LEVEL);
    if (rec === finalists[0] && rec.data.length <= ZOPFLI_MAX_RAW) {
      try {
        const zz = await zopfliZlib(rec.data, { numiterations: 1, blocksplitting: true, blocksplittingmax: 15 });
        if (zz.length < z.length) z = zz;
      } catch (err) { /* zopfli is an optional extra */ }
    }
    const bytes = z.length + chunkBytes(rec.form);
    if (best === null || bytes < best.bytes) best = { rec, z, bytes };
  }
  const png = assemblePng(width, height, best.rec.form, best.z);
  return { png, bytes: png.length, form: best.rec.form.name, choice: best.rec.choice };
}
