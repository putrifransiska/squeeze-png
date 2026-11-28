// The search: forms x filter strategies screened at a low level, then a real-cost per-row filter choice
// and a block descent on the whole stream's own deflate size, then the winner written by libdeflate 12
// and (where the stream is narrow enough to afford it) zopfli.
//
// Every choice here is a fixed amount of work: the pipeline never reads the clock, so two runs of the
// same set write the same bytes.
import { deflateSync } from 'node:zlib';
import { zlib as libdeflateZlib } from './vendor/libdeflate/index.js';
import zopfliPkg from './vendor/zopfli/index.js';
import { assemblePng, filterRow, signedSum } from './pngio.mjs';
import { formsOf } from './forms.mjs';

const SCREEN_LEVEL = 9;
const SEARCH_LEVEL = 6;
/** Level the descent prices its trials at: a low level ranks blocks the same way and costs far less. */
const DESCENT_LEVEL = 9;
const FINAL_LEVEL = 12;
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
/** Rows per block in the descent and how many times it may walk the image, and how close a second
 *  candidate must be (in screened bytes) to earn a price at the final level. */
const WIDE_BLOCK = 96;
const DESCENT_PASSES = 2;
/** Raw streams up to this many bytes also get a second walk of the descent. */
const SECOND_PASS_MAX_RAW = 1500000;
const FINALIST_SLACK = 1.003;
/** Raw streams up to this many bytes also get zopfli, at a fixed iteration count. */
const ZOPFLI_MAX_RAW = 1000000;
const ZOPFLI_ITERATIONS = 2;

const zopfliZlib = zopfliPkg.zlibAsync;

/** The raw stream for a whole image: every row behind its filter byte. */
export function encode(samples, width, height, bpp, filters) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const t = filters[y];
    const at = y * (stride + 1);
    raw[at] = t;
    filterRow(t, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

const sameRow = (cur, prev) => {
  if (prev === null) return false;
  for (let i = 0; i < cur.length; i++) if (cur[i] !== prev[i]) return false;
  return true;
};

/**
 * Rows behind one filter strategy: a fixed one, the smallest sum of absolute residuals, a real deflate
 * cost for each row's own addition to the stream, or `rr` (Up where the row repeats the one above, None
 * otherwise).
 */
export function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    if (choice === 'rr') {
      const t = sameRow(cur, prev) ? 2 : 0;
      raw[at] = t;
      filterRow(t, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = choice === 'minsum'
        ? signedSum(trial[t].subarray(1))
        : deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The filter bytes of a raw stream. */
export const filtersOf = (raw, width, height, bpp) => {
  const stride = width * bpp + 1;
  return Uint8Array.from({ length: height }, (_, y) => raw[y * stride]);
};

/**
 * A descent on the whole stream's own deflate size: one block of rows at a time takes the filter that
 * makes the real file smaller, not the one with the smallest residuals.
 */
export function refine(samples, width, height, bpp, filters, block, passes = DESCENT_PASSES, level = SEARCH_LEVEL) {
  const sizeOf = (f) => libdeflateZlib(encode(samples, width, height, bpp, f), level).length;
  let best = sizeOf(filters);
  for (let pass = 0; pass < passes; pass++) {
    let improved = false;
    for (let y0 = 0; y0 < height; y0 += block) {
      const y1 = Math.min(height, y0 + block);
      const keep = filters.slice(y0, y1);
      let bestType = keep[0];
      let bestBytes = best;
      for (let t = 0; t < 5; t++) {
        if (t === keep[0]) continue;
        filters.fill(t, y0, y1);
        const n = sizeOf(filters);
        if (n < bestBytes) { bestBytes = n; bestType = t; }
      }
      filters.set(keep, y0);
      if (bestType !== keep[0]) {
        filters.fill(bestType, y0, y1);
        if (bestBytes < best) { best = bestBytes; improved = true; }
        else filters.set(keep, y0);
      }
    }
    if (!improved) break;
  }
  return filters;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

export async function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  const records = [];
  for (const form of forms) {
    // A palette first prices its index order with one filter and only then tries its other filters.
    const first = form.colourType === 3 ? [0] : form.filters;
    for (const choice of first) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      records.push({ form, choice, data, bytes: libdeflateZlib(data, SCREEN_LEVEL).length + chunkBytes(form) });
    }
  }
  records.sort((a, b) => a.bytes - b.bytes);
  if (records[0].form.colourType === 3) {
    const form = records[0].form;
    for (const choice of form.filters) {
      if (choice === 0) continue;
      const data = filtered(form.samples, width, height, form.bpp, choice);
      records.push({ form, choice, data, bytes: libdeflateZlib(data, SCREEN_LEVEL).length + chunkBytes(form) });
    }
    records.sort((a, b) => a.bytes - b.bytes);
  }

  const lead = records[0];
  if (lead.form.colourType !== 3) {
    // A real deflate cost for every row of the strongest form, then a block descent on the stream's own
    // size from whichever of the two starts closer: the per-row choice, or the screened winner.
    const brute = filtered(lead.form.samples, width, height, lead.form.bpp, 'brute');
    records.push({
      form: lead.form, choice: 'brute', data: brute,
      bytes: libdeflateZlib(brute, SCREEN_LEVEL).length + chunkBytes(lead.form),
    });
    records.sort((a, b) => a.bytes - b.bytes);
    // The descent pays on the wide streams, where a row's filter changes what the rows after it cost. On a
    // one-sample-a-pixel stream the per-row choice already picks the same rows, and the walk there is the
    // slowest work in the run, so it is skipped.
    if (lead.form.bpp > 1) {
      const passes = lead.data.length <= SECOND_PASS_MAX_RAW ? DESCENT_PASSES : 1;
      const filters = refine(lead.form.samples, width, height, lead.form.bpp,
        filtersOf(lead.data, width, height, lead.form.bpp), WIDE_BLOCK, passes, DESCENT_LEVEL);
      const data = encode(lead.form.samples, width, height, lead.form.bpp, filters);
      records.push({
        form: lead.form, choice: 'refined', data,
        bytes: libdeflateZlib(data, SCREEN_LEVEL).length + chunkBytes(lead.form),
      });
      records.sort((a, b) => a.bytes - b.bytes);
    }
  }

  // A stream narrow enough for zopfli goes straight to it: it beats level 12 by more than the screen's
  // ranking can be wrong. The wide streams are priced at the final level instead, the closest two at most.
  const winner = records[0];
  if (winner.data.length <= ZOPFLI_MAX_RAW) {
    let best = null;
    try {
      const z = await zopfliZlib(winner.data, {
        numiterations: ZOPFLI_ITERATIONS, blocksplitting: true, blocksplittingmax: 15,
      });
      best = { rec: winner, z, bytes: z.length + chunkBytes(winner.form) };
    } catch (err) { /* zopfli is an optional extra */ }
    if (best === null) {
      const z = libdeflateZlib(winner.data, FINAL_LEVEL);
      best = { rec: winner, z, bytes: z.length + chunkBytes(winner.form) };
    }
    const png = assemblePng(width, height, best.rec.form, best.z);
    return { png, bytes: png.length, form: best.rec.form.name, choice: best.rec.choice };
  }
  const cut = winner.bytes * FINALIST_SLACK;
  const finalists = records.filter((r) => r.bytes <= cut).slice(0, 2);
  for (const rec of finalists) {
    rec.final = libdeflateZlib(rec.data, FINAL_LEVEL);
    rec.bytes = rec.final.length + chunkBytes(rec.form);
  }
  finalists.sort((a, b) => a.bytes - b.bytes);
  const best = { rec: finalists[0], z: finalists[0].final, bytes: finalists[0].bytes };
  const png = assemblePng(width, height, best.rec.form, best.z);
  return { png, bytes: png.length, form: best.rec.form.name, choice: best.rec.choice };
}
