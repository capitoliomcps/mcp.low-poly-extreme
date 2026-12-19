// Bake the 0.18 pair interaction of a scene: node scripts/simulate-pair.mjs scene.json > track.json
// The scene carries body_interaction; stdout receives {tracks, samples, metrics} (see scripts/pair-physics.mjs).
import { readFile } from 'node:fs/promises';
import { simulatePair } from './pair-physics.mjs';

try {
  const spec = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const simulate = spec.body_interaction?.locomotion
    ? (await import('./locomotion.mjs')).simulateLocomotion : simulatePair;
  process.stdout.write(JSON.stringify(await simulate(spec)));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
