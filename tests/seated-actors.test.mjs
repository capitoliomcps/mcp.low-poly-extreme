import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

test('seated occupants keep their rig pose during travel, slow motion and random seeking', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js';", resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-seated-'));
  try {
    const file = join(folder, 'engine.mjs');
    await writeFile(file, bundle.outputFiles[0].text);
    const { buildScene, preloadRiders } = await import(pathToFileURL(file).href);
    const spec = { preset: 'studio', animation: { frames: 360, fps: 24, speed_windows: [
      { start: 2, end: 4, rate: .2 }, { start: 8, end: 10, rate: .1 }] }, objects: [
      { id: 'passenger', kind: 'actor', actor: { model: 'male', pose: 'seated', color: '#1679dc' },
        location: [0, 0, .4], scale: [.82, .82, .82], keyframes: [{ frame: 360, location: [0, 55, .4], rotation_z: 90 }] },
      { id: 'driver', kind: 'actor', actor: { model: 'female', pose: 'driving' },
        location: [1, 0, .4], scale: [.78, .78, .78], keyframes: [{ frame: 360, location: [1, 55, .4], rotation_z: 90 }] },
    ] };
    await preloadRiders(spec);
    const view = buildScene(spec);
    const pose = id => {
      const result = [];
      view.scene.getObjectByName(id).traverse(node => {
        if (node.isBone) result.push(node.name, ...node.quaternion.toArray(), ...node.position.toArray());
        assert.equal(node.userData.updateWalk, undefined);
      });
      return result;
    };
    view.draw(1);
    const initial = spec.objects.map(o => pose(o.id));
    for (const values of initial) assert.equal(values.filter(v => typeof v === 'string').length, 65);
    for (const frame of [1, 24, 60, 100, 220, 359, 49, 1, 360]) {
      view.draw(frame);
      assert.deepEqual(spec.objects.map(o => pose(o.id)), initial);
    }
    assert.ok(Math.abs(view.scene.getObjectByName('passenger').position.z) > 30);
    const colors = {};
    view.scene.getObjectByName('passenger').traverse(node => {
      if (node.isSkinnedMesh) colors[node.material.name] = node.material.color.getHexString();
    });
    assert.deepEqual(colors, {M_Main: '1679dc', M_Joints: '7c98ac'});
  } finally { await rm(folder, { recursive: true, force: true }); }
});
