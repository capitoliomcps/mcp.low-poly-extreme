// Compare two paths on the same prebuilt scene, including Chromium startup.
// Run outside CI so that unrelated load does not dominate the wall clock.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./render.mjs', import.meta.url));
const [input, count = '3', mode = 'color'] = process.argv.slice(2);
if (!input || !/^[1-9]\d?$/.test(count) || !['color', 'clay'].includes(mode)) {
  throw Error('Uso: node scripts/benchmark-render.mjs scene.html [repetições] [color|clay]');
}

const times = { disk: [], stream: [] };
const hashes = {};
for (let i = 0; i < Number(count); i++) {
  for (const transport of i % 2 ? ['stream', 'disk'] : ['disk', 'stream']) {
    const out = await mkdtemp(join(tmpdir(), 'extreme-benchmark-'));
    try {
      const start = performance.now();
      await run(process.execPath, [script, '--input', resolve(input), '--out', out,
        '--video', '--mode', mode, '--transport', transport]);
      const elapsed = (performance.now() - start) / 1000;
      times[transport].push(elapsed);
      for (const file of ['scene.mp4', 'inspection.json']) {
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(join(out, file))) hash.update(bytes);
        const digest = hash.digest('hex');
        hashes[file] ??= digest;
        if (hashes[file] !== digest) throw Error(`Divergência em ${file} (${transport}, rodada ${i + 1}).`);
      }
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
const disk = median(times.disk), stream = median(times.stream);
console.log(JSON.stringify({ mode, seconds: times, median_seconds: { disk, stream },
  reduction_percent: 100 * (1 - stream / disk), sha256: hashes }, null, 2));
