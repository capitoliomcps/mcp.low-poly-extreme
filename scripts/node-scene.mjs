import { build } from 'esbuild';
import { readExit } from './ual-seat.mjs';
import { readPilot } from './ual-pilot.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));

export async function engine() {
  const result = await build({
    stdin: {
      contents: [
        "export * as THREE from 'three';",
        "export { OBB } from 'three/addons/math/OBB.js';",
        "export { auditChoreography, choreographyMoments } from './web/choreography.js';",
        "export { buildScene } from './web/scene.js';",
        "export { preloadRiders } from './web/rider.js';",
        "export { setUniversalAssetProvider, resolveDirectedClip, createDirectedSampler } from './web/universal-characters.js';",
      ].join('\n'),
      resolveDir: root, sourcefile: 'contacts-entry.js', loader: 'js',
    },
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
    loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-contacts-'));
  const file = join(folder, 'engine.mjs');
  await writeFile(file, result.outputFiles[0].text);
  try {
    const runtime = await import(pathToFileURL(file).href);
    runtime.setUniversalAssetProvider(name => name === 'pilot' ? readPilot() : name === 'seat_exit' ? readExit() : undefined);
    return runtime;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
