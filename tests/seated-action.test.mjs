import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

test('seated turn and recoil keep both grips attached, preserve legs and support random seeking', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js';", resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-seated-action-'));
  try {
    const file = join(folder, 'engine.mjs');
    await writeFile(file, bundle.outputFiles[0].text);
    const { buildScene, preloadRiders } = await import(pathToFileURL(file).href);
    const spec = { preset: 'studio', animation: { frames: 360, fps: 24, speed_windows: [{ start: 7, end: 9, rate: .15 }] }, objects: [
      { id: 'passenger', kind: 'actor', scale: [.82,.82,.82], rotation_z: 90,
        actor: { model: 'male', pose: 'seated', color: '#1679dc', seated_action: { prop: 'prop', turn_start: 2, aim_at: 4, shot_at: 7.15, recover_at: 10, end: 12 } },
        location: [1, -30, .3], keyframes: [{ frame: 360, location: [1, 25, .3], rotation_z: 90 }] },
      { id: 'prop', kind: 'mesh', scale: [.82,.82,.82], parts: [{vertices:[[0,0,0],[1,0,0],[1,.1,.1]],faces:[[0,1,2]]}] },
    ] };
    await preloadRiders(spec);
    const view = buildScene(spec), actor = view.scene.getObjectByName('passenger');
    const rig = actor.children.find(n => n.userData.updateSeatedAction);
    const prop = view.scene.getObjectByName('prop');
    const names = ['pelvis','thigh_l','thigh_r','calf_l','calf_r','foot_l','foot_r','ball_l','ball_r'];
    const pose = () => names.flatMap(name => {const n=actor.getObjectByName(name);return [...n.position.toArray(),...n.quaternion.toArray()];});
    view.draw(1);const seated=pose(), samples=new Map();let sawRecoil=false,sawTurn=false;
    for(let frame=1;frame<=360;frame++) {
      view.draw(frame);view.scene.updateMatrixWorld(true);
      assert.deepEqual(pose(),seated);
      assert.equal(rig.userData.updateWalk,undefined);
      const state=rig.userData.inspectSeatedAction();
      sawRecoil ||= state.recoil>.8;sawTurn ||= state.amount===1;
      for(const grip of state.grips)assert.ok(grip.error_m<1e-5,JSON.stringify(grip));
      samples.set(frame,[...prop.position.toArray(),...prop.quaternion.toArray()]);
    }
    assert.ok(sawRecoil&&sawTurn);
    for(const frame of [359,51,190,1,220,75,175]) {
      view.draw(frame);
      assert.deepEqual([...prop.position.toArray(),...prop.quaternion.toArray()],samples.get(frame));
      assert.deepEqual(pose(),seated);
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
