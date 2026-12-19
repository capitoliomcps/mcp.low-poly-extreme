import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { simulateDrop } from '../scripts/simulate-drop.mjs';
import { build } from 'esbuild';

async function loadEngine(t) {
  const bundle = await build({
    stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js'; export { carryPose } from './web/carry-motion.js';",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' },
  });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-drop-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const module = join(folder, 'engine.mjs');
  await writeFile(module, bundle.outputFiles[0].text);
  return import(pathToFileURL(module).href);
}

test('drop poses are deterministic and follow source time on sequential and reverse seeks', async t => {
  const { buildScene } = await loadEngine(t);
  const scene = JSON.parse(await readFile(new URL('../examples/extreme-queda.json', import.meta.url), 'utf8'));
  const track = await simulateDrop(scene);
  assert.deepEqual(await simulateDrop(scene), track);
  assert.ok(Math.abs(track.impact_tick / track.hz - Math.sqrt(2 / 9.81)) <= 1 / track.hz);
  assert.ok(Math.abs(track.poses.at(-1)[1] - 0.2) <= 0.002);

  const camera = buildScene({ ...scene, physics_poses: track });
  const slow = buildScene({
    ...scene, physics_poses: track,
    animation: { ...scene.animation, speed_windows: [{ start: 0, end: 1, rate: 0.5 }] },
  });
  const pose = (view, frame) => {
    view.draw(frame);
    const object = view.getDropObject();
    return [...object.position, ...object.quaternion];
  };
  const poseAtTwelve = pose(camera, 12);
  assert.deepEqual(pose(slow, 23), poseAtTwelve);
  pose(camera, 72);
  assert.deepEqual(pose(camera, 12), poseAtTwelve);
  assert.ok(poseAtTwelve[1] < pose(camera, 1)[1]);
});

test('UAL mannequin plants its feet, holds the box and releases it into the recorded physics track', async t => {
  const { buildScene, preloadRiders } = await loadEngine(t);
  const spec = JSON.parse(await readFile(new URL('../examples/extreme-transporte.json', import.meta.url), 'utf8'));
  const action = spec.physics_carry;
  spec.physics_poses = await simulateDrop(spec);
  const gap = ({ actual, expected }) => Math.hypot(...actual.map((value, axis) => value - expected[axis]));
  const at = seconds => 1 + seconds * spec.animation.fps;
  for (const model of ['male', 'female']) {
    spec.objects[0].actor.model = model;
    await preloadRiders(spec);
    const view = buildScene(spec);
    const box = () => view.getDropObject().position.toArray();
    let planted = new Map();
    for (let tick = 0; tick <= action.stop_at * 240; tick++) {
      view.draw(at(tick / 240));
      const { hand, supports } = view.inspectCarry();
      if (hand) assert.ok(gap(hand) < .02, 'the palm must meet its attachment point');
      for (const support of supports) {
        assert.ok(gap(support) < .02, 'support stays on its target');
        const previous = planted.get(support.side);
        if (previous) {
          assert.ok(gap({ actual: support.actual, expected: previous }) * 240 < .02,
            'the planted foot must not slide between ticks');
        }
      }
      planted = new Map(supports.map(foot => [foot.side, foot.actual]));
    }

    const tick = 1 / spec.physics_poses.hz;
    view.draw(at(action.release_at - 0.000001));
    const before = box();
    view.draw(at(action.release_at));
    const released = box();
    assert.ok(gap({ actual: released, expected: before }) < .00001, 'the pose must match across release');
    view.draw(at(action.release_at + tick));
    const after = box();
    assert.ok(Math.abs((after[0] - released[0]) / tick - spec.physics_poses.release_velocity[0]) < .001);
    assert.ok(after[1] < released[1]);
    view.draw(at(action.stop_at + .7));
    assert.ok(box()[1] < .002);
    view.draw(at(action.release_at));
    assert.deepEqual(box(), released, 'seek after impact returns the original release pose');
  }
});


test('saved carry actions without a lift keep the original release height and lead', async t => {
  const { carryPose } = await loadEngine(t);
  const spec = JSON.parse(await readFile(new URL('../examples/extreme-transporte.json', import.meta.url), 'utf8'));
  const action = spec.physics_carry;
  delete action.lift;
  const actor = spec.objects.find(object => object.id === action.actor);
  const box = spec.objects.find(object => object.id === spec.physics_drop);
  box.location[2] = 0.98;
  const { center, distance } = carryPose(action, actor, box, action.release_at);
  assert.ok(Math.abs(center[0] - actor.location[0] - distance - 0.34) < 1e-9);
  assert.ok(Math.abs(center[1] - box.location[2] - box.scale[2] / 2 - 0.16) < 1e-9);
});
