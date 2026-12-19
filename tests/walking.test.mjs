import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { walkingPhase, walkingPose } from '../web/walking.js';

test('distance-driven walking alternates limbs and does not accumulate state', () => {
  const pose = walkingPose(.2, .1);
  assert.equal(pose.left, -pose.right);
  assert.ok(pose.leftKnee <= 0 && pose.rightKnee <= 0);
  assert.notDeepEqual(walkingPose(.2, .1), walkingPose(.2, .6));
  assert.deepEqual(walkingPose(.2, .1), pose);
  assert.deepEqual(walkingPose(10, .9, false), walkingPose(0, 0, false));
  assert.notEqual(walkingPhase('pedestre-001'), walkingPhase('pedestre-002'));
});

test('run uses the same UAL mannequin rig with longer stride and counter-rotation', () => {
  const walk = walkingPose(.35, .05, true, 'walk');
  const run = walkingPose(.35, .05, true, 'run');
  assert.notDeepEqual(run, walk);
  assert.ok(run.armLeft < 0 && run.armRight > 0);
  assert.ok(Math.abs(run.chestTwist) > 0);
  assert.ok(Math.abs(run.pelvisTwist) > 0);
  assert.deepEqual(walkingPose(4, .5, false, 'run'), walkingPose(0, 0, false));
  assert.deepEqual(walkingPose(.35, .05, true, 'run'), run, 'scrubbing a run is deterministic');
});

test('original UAL actors walk independently; scrub, pauses, route removal and legacy standing are stable', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js';", resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-walking-'));
  try {
    const file = join(folder, 'engine.mjs');
    await writeFile(file, bundle.outputFiles[0].text);
    const { buildScene, preloadRiders } = await import(pathToFileURL(file).href);
    const spec = { preset: 'studio', animation: { frames: 97, fps: 24 }, objects: [
      { id: 'male', kind: 'actor', actor: { model: 'male' }, location: [0, 0, 0], keyframes: [
        { frame: 25, location: [1, 0, 0] }, { frame: 49, location: [1, 0, 0] }, { frame: 97, location: [3, 0, 0] }] },
      { id: 'female', kind: 'actor', actor: { model: 'female' }, location: [0, 3, 0], rotation_z: 180,
        keyframes: [{ frame: 97, location: [-2, 3, 0], rotation_z: 180 }] },
      { id: 'standing', kind: 'actor', actor: { model: 'male' }, location: [0, 6, 0] },
    ] };
    await preloadRiders(spec);
    const view = buildScene(spec);
    const body = id => view.scene.getObjectByName(id);
    const pose = id => {
      const result = [];
      body(id).traverse(node => { if (node.isBone) result.push(node.name, ...node.quaternion.toArray(), ...node.position.toArray()); });
      return result;
    };
    view.draw(1); const still = pose('standing');
    const samples = new Map();
    for (const frame of [1, 7, 13, 37, 61, 85]) {
      view.draw(frame);
      samples.set(frame, [pose('male'), pose('female')]);
      assert.equal(pose('standing').length, 65 * 8);
    }
    assert.equal(samples.get(1)[0].filter(v => typeof v === 'string').length, 65);
    assert.notDeepEqual(samples.get(7)[0], samples.get(13)[0]);
    view.draw(37); const stopped = pose('male');
    view.draw(40); assert.notDeepEqual(pose('male'), stopped, 'a pause uses native idle');
    for (const frame of [85, 7, 61, 1, 13, 37]) {
      view.draw(frame);
      assert.deepEqual([pose('male'), pose('female')], samples.get(frame), 'random scrub is exact');
    }
    view.draw(19); const idle19 = pose('standing');
    view.setGroundPath('standing', { keyframes: [{ frame: 1, position: [0, 6] }, { frame: 97, position: [2, 6] }] });
    view.draw(19); assert.notDeepEqual(pose('standing'), still);
    view.setGroundPath('standing', null); view.draw(19); assert.deepEqual(pose('standing'), idle19);
    assert.deepEqual(body('standing').position.toArray(), [0, 0, -6]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('run reaches the original 65-bone UAL mannequin in the rendered scene', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js';", resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-run-'));
  try {
    const file = join(folder, 'engine.mjs');
    await writeFile(file, bundle.outputFiles[0].text);
    const { buildScene, preloadRiders } = await import(pathToFileURL(file).href);
    const spec = gait => ({ preset: 'studio', animation: { frames: 97, fps: 24 }, objects: [
      { id: 'performer', kind: 'actor', actor: { model: 'female', gait }, location: [0, 0, 0],
        keyframes: [{ frame: 97, location: [5, 0, 0] }] },
    ] });
    await preloadRiders(spec('run'));
    const walk = buildScene(spec('walk')), run = buildScene(spec('run'));
    const joints = view => { const values = []; view.scene.getObjectByName('performer').traverse(node => {
      if (node.isBone) values.push(...node.quaternion.toArray(), ...node.position.toArray());
    }); return values; };
    walk.draw(37); run.draw(37);
    assert.equal(joints(run).length, 65 * 7);
    assert.notDeepEqual(joints(run), joints(walk));
    const expected = joints(run);
    run.draw(61); run.draw(37);
    assert.deepEqual(joints(run), expected);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
