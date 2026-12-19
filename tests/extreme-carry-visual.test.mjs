import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { simulateDrop } from '../scripts/simulate-drop.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

async function loadEngine(t) {
  const bundle = await build({
    stdin: {
      contents: [
        "export * as THREE from 'three';",
        "export { buildScene } from './web/scene.js';",
        "export { preloadRiders } from './web/rider.js';",
        "export { carryHandle, carryPose } from './web/carry-motion.js';",
      ].join('\n'),
      resolveDir: root,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    loader: { '.glb': 'binary' },
  });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-carry-visual-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const module = join(folder, 'engine.mjs');
  await writeFile(module, bundle.outputFiles[0].text);
  return import(pathToFileURL(module).href);
}

async function makeCarrySpec(mutate = () => {}) {
  const spec = JSON.parse(await readFile(join(root, 'examples/extreme-transporte.json'), 'utf8'));
  mutate(spec);
  spec.physics_poses = await simulateDrop(spec);
  return spec;
}

function updateSkinned(scene) {
  scene.updateMatrixWorld(true);
  scene.traverse((node) => {
    if (node.isSkinnedMesh) node.skeleton.update();
  });
}

function bonesByName(actorNode) {
  const map = new Map();
  actorNode.traverse((node) => {
    if (node.isBone) map.set(node.name, node);
  });
  return map;
}

function actorCubePenetration(THREE, actorNode, cubeNode) {
  let worst = -Infinity;
  const vertex = new THREE.Vector3();
  const inverse = cubeNode.matrixWorld.clone().invert();
  const transform = new THREE.Matrix4();
  const scale = cubeNode.scale;
  actorNode.traverse((mesh) => {
    if (!mesh.isSkinnedMesh) return;
    transform.multiplyMatrices(inverse, mesh.matrixWorld);
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
      mesh.getVertexPosition(i, vertex).applyMatrix4(transform);
      worst = Math.max(worst, Math.min(
        (0.5 - Math.abs(vertex.x)) * scale.x,
        Math.min(vertex.y, 1 - vertex.y) * scale.y,
        (0.5 - Math.abs(vertex.z)) * scale.z,
      ));
    }
  });
  return worst;
}

test('planted feet stay above the floor and the hand meets its anchor (male + female)', async (t) => {
  const { THREE, buildScene, preloadRiders } = await loadEngine(t);
  for (const model of ['male', 'female']) {
    const spec = await makeCarrySpec((s) => {
      s.objects[0].actor.model = model;
    });
    await preloadRiders(spec);
    const view = buildScene(spec);
    const actorNode = view.scene.children.find((c) => c.name === spec.physics_carry.actor);
    const fps = spec.animation.fps;
    const hz = 240;
    const at = (seconds) => 1 + seconds * fps;
    let planted = new Map();
    let minSkinY = Infinity;
    const v = new THREE.Vector3();

    for (let tick = 0; tick <= Math.round(((spec.animation.frames - 1) / fps) * hz); tick++) {
      view.draw(at(tick / hz));
      updateSkinned(view.scene);
      const { hand, supports } = view.inspectCarry();
      if (hand) {
        const err = Math.hypot(...hand.actual.map((val, i) => val - hand.expected[i]));
        assert.ok(err < 0.02, `${model}: palm attachment error ${(err * 1000).toFixed(2)} mm >= 20 mm`);
      }
      for (const s of supports) {
        const prev = planted.get(s.side);
        if (prev) {
          const slideSpeed = Math.hypot(...s.actual.map((val, i) => val - prev[i])) * hz;
          assert.ok(slideSpeed < 0.02, `${model}: planted foot ${s.side} skated at ${slideSpeed.toFixed(4)} m/s`);
        }
      }
      planted = new Map(supports.map((s) => [s.side, s.actual]));

      if (tick % 8 === 0) {
        actorNode.traverse((mesh) => {
          if (!mesh.isSkinnedMesh) return;
          for (let i = 0; i < mesh.geometry.attributes.position.count; i += 4) {
            v.fromBufferAttribute(mesh.geometry.attributes.position, i);
            mesh.applyBoneTransform(i, v);
            v.applyMatrix4(mesh.matrixWorld);
            minSkinY = Math.min(minSkinY, v.y);
          }
        });
      }
    }
    assert.ok(minSkinY >= -0.002, `${model}: skinned foot penetrated floor (${(minSkinY * 1000).toFixed(2)} mm)`);
  }
});

test('guard: handle mesh sits above box top and aligns with carryHandle grip anchor', async (t) => {
  const { THREE, buildScene, preloadRiders, carryHandle } = await loadEngine(t);
  const spec = await makeCarrySpec();
  await preloadRiders(spec);
  const view = buildScene(spec);
  const boxEntry = spec.objects.find((o) => o.id === spec.physics_drop);
  const boxNode = view.getDropObject();
  assert.equal(boxNode.children.length, 4, 'box must include body mesh + 3 handle meshes');
  view.draw(1 + spec.physics_carry.grab_at * spec.animation.fps);
  updateSkinned(view.scene);
  const handle = carryHandle(boxEntry);
  const bounds = new THREE.Box3().setFromObject(boxNode);
  assert.ok(bounds.max.y > boxEntry.location[2] + boxEntry.scale[2] + handle.rise * 0.8,
    'handle rises visibly above the rigid box top');
  const crossbar = boxNode.children[1].getWorldPosition(new THREE.Vector3());
  const { expected } = view.inspectCarry().hand;
  assert.ok(Math.hypot(crossbar.x - expected[0], crossbar.z - expected[2]) < 0.002,
    'grip anchor aligns horizontally with the bar');
  assert.ok(Math.abs(crossbar.y - expected[1]) < 0.025,
    'grip anchor stays within finger reach of the bar');
});

test('arm IK continuity: reach and retreat avoid shoulder singularity and pole-vector elbow snaps (male + female)', async (t) => {
  const { THREE, buildScene, preloadRiders } = await loadEngine(t);
  for (const model of ['male', 'female']) {
    const spec = await makeCarrySpec((s) => {
      s.objects[0].actor.model = model;
    });
    await preloadRiders(spec);
    const view = buildScene(spec);
    const actorNode = view.scene.children.find((c) => c.name === spec.physics_carry.actor);
    const bones = bonesByName(actorNode);
    const fps = spec.animation.fps;
    const hz = 240;
    let prevElbow = null;
    let maxElbowSpeed = 0;
    let worstTime = 0;

    for (let tick = 0; tick <= Math.round(((spec.animation.frames - 1) / fps) * hz); tick++) {
      const seconds = tick / hz;
      view.draw(1 + seconds * fps);
      view.scene.updateMatrixWorld(true);
      const elbow = bones.get('lowerarm_r').getWorldPosition(new THREE.Vector3());
      if (prevElbow) {
        const speed = elbow.distanceTo(prevElbow) * hz;
        if (speed > maxElbowSpeed) {
          maxElbowSpeed = speed;
          worstTime = seconds;
        }
      }
      prevElbow = elbow;
    }
    assert.ok(
      maxElbowSpeed < 3.5,
      `${model}: lowerarm_r snapped at ${maxElbowSpeed.toFixed(2)} m/s near t=${worstTime.toFixed(3)}s (frame ${(1 + worstTime * fps).toFixed(1)})`,
    );
  }
});

test('ergonomics & female rig: carried grip stays below shoulder/head level and recovers upright stance after stop', async (t) => {
  const { THREE, buildScene, preloadRiders } = await loadEngine(t);
  for (const model of ['male', 'female']) {
    const spec = await makeCarrySpec((s) => {
      s.objects[0].actor.model = model;
    });
    await preloadRiders(spec);
    const view = buildScene(spec);
    const actorNode = view.scene.children.find((c) => c.name === spec.physics_carry.actor);
    const bones = bonesByName(actorNode);
    const pos = (name) => bones.get(name).getWorldPosition(new THREE.Vector3());

    view.draw(1);
    view.scene.updateMatrixWorld(true);
    const restPelvisY = pos('pelvis').y;

    view.draw(1 + spec.physics_carry.walk_at * spec.animation.fps);
    view.scene.updateMatrixWorld(true);
    const headY = pos('Head').y;
    const handY = pos('hand_r').y;
    assert.ok(
      handY < headY - 0.12,
      `${model}: hand carries box at Y=${handY.toFixed(3)}m vs head Y=${headY.toFixed(3)}m (overhead carry)`,
    );

    view.draw(spec.animation.frames);
    view.scene.updateMatrixWorld(true);
    const endPelvisDrop = restPelvisY - pos('pelvis').y;
    const endFootSplit = Math.abs(pos('foot_l').x - pos('foot_r').x);
    assert.ok(endPelvisDrop < 0.03, `${model}: remains permanently crouched by ${(endPelvisDrop * 100).toFixed(1)} cm at end of take`);
    assert.ok(endFootSplit < 0.12, `${model}: remains frozen in ${(endFootSplit * 100).toFixed(1)} cm split lunge after stop_at`);
  }
});

test('gait balance: swing foot steps ahead of pelvis during mid-walk instead of trailing behind CoM', async (t) => {
  const { THREE, buildScene, preloadRiders } = await loadEngine(t);
  const spec = await makeCarrySpec();
  await preloadRiders(spec);
  const view = buildScene(spec);
  const actorNode = view.scene.children.find((c) => c.name === spec.physics_carry.actor);
  const bones = bonesByName(actorNode);
  const pos = (name) => bones.get(name).getWorldPosition(new THREE.Vector3());
  const fps = spec.animation.fps;

  let maxFrontFootLead = -Infinity;
  for (let tick = Math.ceil(spec.physics_carry.walk_at * 60); tick <= Math.floor(spec.physics_carry.stop_at * 60); tick++) {
    view.draw(1 + (tick / 60) * fps);
    view.scene.updateMatrixWorld(true);
    const pelvisX = pos('pelvis').x;
    const frontFootX = Math.max(pos('foot_l').x, pos('foot_r').x);
    maxFrontFootLead = Math.max(maxFrontFootLead, frontFootX - pelvisX);
  }
  assert.ok(
    maxFrontFootLead > 0.05,
    `neither foot ever steps ahead of pelvis (max front-foot lead = ${(maxFrontFootLead * 100).toFixed(1)} cm)`,
  );
});

test('release in walk & odd step count: actor leg never penetrates falling or landed box', async (t) => {
  const { THREE, buildScene, preloadRiders } = await loadEngine(t);
  const spec = await makeCarrySpec((s) => {
    s.physics_carry.distance = 0.90;
  });
  await preloadRiders(spec);
  const view = buildScene(spec);
  const actorNode = view.scene.children.find((c) => c.name === spec.physics_carry.actor);
  const boxNode = view.getDropObject();
  const fps = spec.animation.fps;

  let worstDepth = -Infinity;
  let worstFrame = 1;
  for (let frame = 1; frame <= spec.animation.frames; frame++) {
    view.draw(frame);
    updateSkinned(view.scene);
    const depth = actorCubePenetration(THREE, actorNode, boxNode);
    if (depth > worstDepth) {
      worstDepth = depth;
      worstFrame = frame;
    }
  }
  assert.ok(
    worstDepth <= 0.002,
    `actor penetrated falling/landed box by ${(worstDepth * 1000).toFixed(2)} mm at frame ${worstFrame}`,
  );
});

test('narrow playable corridor: both rigs clear the support frame by frame', async (t) => {
  const { THREE, buildScene, preloadRiders } = await loadEngine(t);
  for (const model of ['male', 'female']) {
    const spec = await makeCarrySpec((s) => {
      s.objects[0].actor.model = model;
      s.objects[1].location[1] = -0.53;
      s.objects[2].location[1] = -0.53;
    });
    await preloadRiders(spec);
    const view = buildScene(spec);
    const actor = view.scene.getObjectByName(spec.physics_carry.actor);
    const support = view.scene.getObjectByName(spec.physics_carry.support);
    let worst = -Infinity;
    for (let frame = 1; frame <= spec.animation.frames; frame++) {
      view.draw(frame);
      updateSkinned(view.scene);
      worst = Math.max(worst, actorCubePenetration(THREE, actor, support));
    }
    assert.ok(worst <= 0.002, `${model}: leg penetrated the nearest playable support by ${(worst * 1000).toFixed(2)} mm`);
  }
});
