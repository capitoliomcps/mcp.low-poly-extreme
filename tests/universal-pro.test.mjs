import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { AnimationMixer } from 'three';
import { engine } from '../scripts/node-scene.mjs';

const runtime = await engine();
const { THREE } = runtime;
const spec = JSON.parse(await readFile(new URL('../examples/manequim-pro.json', import.meta.url)));
const base = spec.objects[0];
const meshes = node => {
  const result = [];
  node.traverse(child => { if (child.isSkinnedMesh) result.push(child); });
  return result;
};
async function cast(objects, animation = spec.animation) {
  const scene = { ...spec, animation, objects };
  await runtime.preloadRiders(scene);
  return runtime.buildScene(scene);
}
function draw(view, frame, id = 'ator') {
  view.draw(frame);
  const actor = view.getSceneObject(id);
  actor.updateMatrixWorld(true);
  return actor;
}
function position(actor, name = 'pelvis') {
  return actor.getObjectByName(name).getWorldPosition(new THREE.Vector3());
}

test('all 24 clips drive the original bone transforms, including translations and toes', async () => {
  const data = await readFile(new URL('../web/assets/universal-animation-1.glb', import.meta.url));
  const library = await new GLTFLoader().parseAsync(data.buffer.slice(data.byteOffset, data.byteOffset+data.byteLength), '');
  library.scene.rotation.y = Math.PI / 2;
  const mixer = new AnimationMixer(library.scene);
  assert.equal(library.animations.length, 24);
  for (const clip of library.animations) {
    const action = mixer.clipAction(clip).play();
    const view = await cast([{ ...base, actor: { model: 'universal_pro', motion: clip.name } }], { frames: 240, fps: 10 });
    for (const phase of [.19, .79, .11]) {
      const t = phase * clip.duration;
      mixer.setTime(t);
      library.scene.updateMatrixWorld(true);
      const body = meshes(draw(view, 1 + 10 * t));
      assert.equal(body.length, 2);
      assert.equal(body[0].skeleton.bones.length, 65);
      for (const bone of body[0].skeleton.bones) {
        const expected = library.scene.getObjectByName(bone.name).matrixWorld.elements;
        assert.ok(bone.matrixWorld.elements.every((v, i) => Math.abs(v - expected[i]) < 1e-6),
          clip.name + ' ' + bone.name);
      }
    }
    action.stop();
  }
});

test('landing compresses and holds the final pose, even when seeking backwards', async () => {
  const view = await cast([base]);
  const start = position(draw(view, 1));
  const actor = draw(view, 7);
  const bottom = position(actor);
  assert.ok(start.y - bottom.y > .49);
  assert.ok(Math.abs(new THREE.Box3().setFromObject(actor, true).min.y) < .001);
  const last = position(draw(view, 40));
  assert.ok(last.distanceTo(position(draw(view, 43))) < 1e-9);
  assert.ok(last.distanceTo(start) > .04);
  assert.ok(bottom.distanceTo(position(draw(view, 7))) < 1e-9);
});

test('multiple actors have independent poses and colors with historical actor IDs', async () => {
  const view = await cast([base, { ...base, id: 'other', actor: { model: 'universal_pro', color: '#66aaff', motion: 'Sprint_Loop' } },
    { ...base, id: 'legacy', actor: { model: 'universal_female' } }]);
  const a = draw(view, 1);
  const b = view.getSceneObject('other');
  const foot = position(b, 'ball_l');
  assert.notEqual(a.getObjectByName('pelvis'), b.getObjectByName('pelvis'));
  draw(view, 7);
  assert.ok(position(b, 'ball_l').distanceTo(foot) > .05);
  const colors = o => Object.fromEntries(meshes(o).map(m => [m.material.name, m.material.color.getHexString()]));
  assert.deepEqual(colors(a), { M_Main: 'f2ae50', M_Joints: '7c98ac' });
  assert.deepEqual(colors(b), { M_Main: '66aaff', M_Joints: '7c98ac' });
  assert.equal(meshes(view.getSceneObject('legacy'))[0].skeleton.bones.length, 65);
});

test('automatic gait follows the directed distance exactly once, respecting actor scale', async () => {
  for (const [gait, cycle] of [['walk', 1.30], ['run', 5.50]]) {
    const scale = 1.25;
    const view = await cast([{ ...base, scale: [scale, scale, scale], actor: { model: 'universal_pro', gait },
      keyframes: [{ frame: 31, location: [cycle * scale, 0, 0] }] }]);
    const first = position(draw(view, 1), 'ball_r');
    const mid = position(draw(view, 16), 'ball_r').sub(new THREE.Vector3(cycle * scale / 2, 0, 0));
    const last = position(draw(view, 31), 'ball_r').sub(new THREE.Vector3(cycle * scale, 0, 0));
    assert.ok(mid.distanceTo(first) > .05);
    assert.ok(last.distanceTo(first) < 1e-6);
    assert.ok(position(draw(view, 1), 'ball_r').distanceTo(first) < 1e-6);
  }
});

test('an individual time hold stops both the path and the native gait', async () => {
  const scene = { ...spec, animation: { fps: 30, frames: 91 },
    objects: [{ ...base, actor: { model: 'universal_pro' }, keyframes: [{ frame: 91, location: [3, 0, 0] }] }],
    object_speed_windows: { ator: [{ start: 1, end: 2, rate: 0 }] },
  };
  await runtime.preloadRiders(scene);
  const view = runtime.buildScene(scene);
  const held = position(draw(view, 31), 'ball_l');
  assert.ok(position(draw(view, 59), 'ball_l').distanceTo(held) < 1e-8);
  assert.ok(position(draw(view, 81), 'ball_l').distanceTo(held) > .1);
});

const vertexCount = actor => meshes(actor).reduce((sum, m) => sum + m.geometry.attributes.position.count, 0);

test('all 24 clips preserve the female shoulders and arms while matching the Pro gait and hand orientations', async () => {
  const names = JSON.parse(await readFile(new URL('../web/assets/universal-motions.json', import.meta.url)));
  assert.equal(names.length, 24);
  const orientation = (actor, bone) => actor.getObjectByName(bone).getWorldQuaternion(new THREE.Quaternion()).normalize();
  for (const motion of names) {
    const view = await cast([
      { ...base, actor: { model: 'universal_female', motion } },
      { ...base, id: 'original', actor: { model: 'universal_pro', motion } },
    ], { frames: 240, fps: 24 });
    for (const frame of [4, 11, 3]) {
      const female = draw(view, frame), pro = view.getSceneObject('original');
      assert.equal(vertexCount(female), 25636);
      for (const bone of ['pelvis', 'ball_l', 'ball_r']) {
        assert.ok(position(female, bone).distanceTo(position(pro, bone)) < 1e-5, motion + ' ' + bone);
      }
      for (const side of ['l', 'r']) {
        const arm = actor => position(actor, 'upperarm_' + side).distanceTo(position(actor, 'lowerarm_' + side));
        assert.ok(Math.abs(arm(female) - .22141) < 1e-5, motion + ' female ' + arm(female));
        assert.ok(Math.abs(arm(pro) - .27444) < 1e-5, motion + ' pro ' + arm(pro));
        const hand = 'hand_' + side;
        const angle = orientation(female, hand).angleTo(orientation(pro, hand));
        assert.ok(angle < 1e-4, motion + ' ' + hand + ' ' + angle);
      }
    }
  }
});

test('seated actors and riders use the female mesh with both model names', async () => {
  const view = await cast([
    { ...base, actor: { model: 'female', pose: 'seated' } },
    { id: 'moto', kind: 'motorcycle', location: [0, 0, 0], rider: { model: 'universal_female' } },
  ]);
  assert.equal(vertexCount(draw(view, 1)), 25636);
  assert.equal(vertexCount(view.getSceneObject('moto')), 25636);
});
