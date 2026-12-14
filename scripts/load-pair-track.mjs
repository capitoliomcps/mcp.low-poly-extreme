import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Standalone commands may receive an example directly. Published scenes already
// carry the authoritative joint track, including the original clock at cuts.
export function loadPairTrack(scene, source) {
  const pair = scene.body_interaction;
  if (!pair || pair.track) return;
  if (pair.captured_seconds) throw Error('A continuação perdeu a trilha original da dupla.');
  const solver = fileURLToPath(new URL('./simulate-pair.mjs', import.meta.url));
  pair.track = JSON.parse(execFileSync(process.execPath, [solver, source], {
    maxBuffer: 12 * 1024 * 1024, timeout: 120000,
  }));
}
