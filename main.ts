// png-squeeze-01 entry: rewrites every screenshot as the smallest lossless PNG it can find.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPng } from './pngio.mjs';
import { squeeze } from './squeeze.mjs';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const image = readPng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  const { png } = await squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}
