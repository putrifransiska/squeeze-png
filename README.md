# squeeze-png

An entry for make.fun's `png-squeeze-01-run-20261127`: rewrite each screenshot as the smallest PNG that
decodes to exactly the same pixels.

`main.ts` reads every `/input/<id>/image.png` and writes `/output/<id>/image.png`.

## What it does

1. **Forms.** The image is analysed once (opaque or not, grey or not, how many distinct colours). Every
   colour type the checker accepts is derived from it: palette (colour type 3, four index orders, a `tRNS`
   only when the transparency is one key with alpha 0), grey (0, or 4 with alpha), and channels (2, or 6).
2. **Filters.** Each form is encoded behind every filter strategy that can pay: a fixed filter, the
   smallest sum of absolute residuals, and `rr` (Up where a row repeats the one above, None elsewhere).
   A palette prices its index order with one filter first, then tries the rest of its filters.
3. **A real cost per row.** For the strongest form, each row takes the filter that adds least to a real
   deflate stream built from the rows already chosen (32 KiB dictionary), and narrow streams then run a
   block descent on the whole stream's own size, so a block of rows moves to whatever filter makes the
   file smaller, not the one with the smallest residuals.
4. **The finalists.** The closest candidates are priced at libdeflate level 12; the winner is also tried
   with zopfli (2 passes, block splitting on) where the raw stream is small enough to afford it, and the
   smaller of the two zlib streams is what the PNG carries.

Chunks are written by hand (IHDR, PLTE, tRNS, one IDAT, IEND, CRCs computed here), so the file holds
nothing the checker does not read.

## Budget and determinism

The work is a fixed plan — no clock is read, no environment is consulted, no file outside `/input` and
`/output` is opened — so two runs on the same set write the same bytes. On the practice set the whole run
takes about 40 s of the 60 s wall on one core, and about 250 MB of the 512 MB.

## Third-party code

`vendor/libdeflate` (libdeflate, MIT) and `vendor/zopfli` (Zopfli, Apache-2.0, plus base64-js, MIT) are
WebAssembly builds of those compressors, committed here because the entry runs with nothing installed.
See `NOTICE` for the full attribution and `vendor/*/LICENSE*` for the licence texts.

Licence: MIT (`LICENSE`).
