import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json')));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
if (manifest.version !== lock.version || manifest.version !== lock.packages[''].version) {
  throw new Error('As versões do pacote e do lock precisam coincidir.');
}
for (const directory of ['web', 'scripts']) {
  for (const name of readdirSync(join(root, directory))) {
    if (name.endsWith('.js') || name.endsWith('.mjs')) {
      execFileSync(process.execPath, ['--check', join(root, directory, name)], { stdio: 'inherit' });
    }
  }
}
const panel = execFileSync(process.execPath, ['scripts/build-app.mjs'], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
if (panel.includes('<!-- DIRECTOR_JS -->') || !panel.includes('path-controls')) {
  throw new Error('O painel não foi empacotado corretamente.');
}
execFileSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', 'tests', '-q'], { cwd: root, stdio: 'inherit' });
execFileSync(process.execPath, ['--test', 'tests/appearance-render.test.mjs', 'tests/appearance-controls.test.mjs', 'tests/camera-cards.test.mjs', 'tests/ground-path.test.mjs', 'tests/path-editor.test.mjs', 'tests/camera-markers.test.mjs', 'tests/walking.test.mjs', 'tests/vegetation.test.mjs', 'tests/choreography.test.mjs', 'tests/choreography-controls.test.mjs', 'tests/depth.test.mjs', 'tests/depth-controls.test.mjs', 'tests/seated-action.test.mjs', 'tests/seated-actors.test.mjs', 'tests/universal-assets.test.mjs'], { cwd: root, stdio: 'inherit' });
process.stdout.write('LOW POLY DIRECTOR ' + manifest.version + ' validado.\n');
