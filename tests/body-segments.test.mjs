import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { engine } from '../scripts/node-scene.mjs';
import {
  NOMINAL_MASS_KG, SEGMENTS, applySegmentPoses, captureSegments, segmentTransition,
} from '../web/body-segments.js';

const MODELS = ['male', 'female'];
const templates = {};
for (const model of MODELS) {
  const bytes = await readFile(new URL(`../web/assets/universal-mannequin${model === 'female' ? '-female' : ''}.glb`, import.meta.url));
  templates[model] = (await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '')).scene;
}

// The instance web/rider.js builds: a clone of the rig, turned to face +X, inside its own group.
function rig(model) {
  const frame = clone(templates[model]);
  frame.rotation.y = Math.PI / 2;
  const group = new THREE.Group();
  group.add(frame);
  frame.traverse(node => { if (node.isSkinnedMesh) node.userData.massProfile = model; });
  group.updateMatrixWorld(true);
  const mesh = group.getObjectByProperty('isSkinnedMesh', true);
  return { group, frame, mesh, bones: new Map(mesh.skeleton.bones.map((bone) => [bone.name, bone])) };
}

// Deterministic noise on the local position and rotation of the named bones (every bone by default).
function scramble({ group, mesh }, seed, names) {
  let state = seed >>> 0;
  const random = () => ((state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0) / 2 ** 32);
  for (const bone of mesh.skeleton.bones) {
    if (names && !names.includes(bone.name)) continue;
    bone.position.add(new THREE.Vector3(random() - .5, random() - .5, random() - .5).multiplyScalar(.04));
    bone.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(random() - .5, random() - .5, random() - .5)));
  }
  group.updateMatrixWorld(true);
}

const vec = (values) => new THREE.Vector3(...values);
const quat = (values) => new THREE.Quaternion(...values);
// Angle of the relative rotation, robust near zero (acos of a dot product is not).
function angle(a, b) {
  const q = a.clone().invert().multiply(b);
  return 2 * Math.atan2(Math.hypot(q.x, q.y, q.z), Math.abs(q.w));
}
const firstBones = SEGMENTS.map(({ bones }) => bones[0]);
const index = new Map(SEGMENTS.map(({ name }, i) => [name, i]));
const owner = new Map(SEGMENTS.flatMap(({ bones }, i) => bones.map((bone) => [bone, i])));

// Every vertex as drawn, in the world, with the segment its bone belongs to.
function vertices({ group }) {
  group.updateMatrixWorld(true);
  const out = [];
  for (const mesh of group.getObjectsByProperty('isSkinnedMesh', true)) {
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    for (let i = 0; i < skinIndex.count; i++) {
      const weights = new THREE.Vector4().fromBufferAttribute(skinWeight, i).toArray();
      const main = weights.indexOf(Math.max(...weights));
      const segmentAt = k => owner.get(mesh.skeleton.bones[skinIndex.getComponent(i,k)].name);
      const segment = segmentAt(main);
      const rigid = weights.every((w,k) => w === 0 || segmentAt(k) === segment);
      out.push({ segment, rigid, point: mesh.getVertexPosition(i, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld) });
    }
  }
  return out;
}
const inFrame = ({ position, quaternion }, point) => point.clone().sub(vec(position)).applyQuaternion(quat(quaternion).invert());
const worldMatrices = ({ mesh }) => mesh.skeleton.bones.flatMap((bone) => bone.matrixWorld.elements);
const maxGap = (a, b) => a.reduce((worst, value, i) => Math.max(worst, Math.abs(value - b[i])), 0);

test('17 segments share all weighted bones of the two UAL rigs, once each', () => {
  assert.equal(SEGMENTS.length, 17);
  assert.equal(index.size, 17);
  for (const { name, parent } of SEGMENTS) {
    if (parent === null) assert.equal(name, 'pelvis');
    else assert.ok(index.get(parent) < index.get(name), `${parent} comes before ${name}`);
  }
  const listed = SEGMENTS.flatMap(({ bones }) => bones);
  assert.equal(listed.length, 60);
  assert.equal(owner.size, 60);
  for (const model of MODELS) {
    const { group, bones } = rig(model);
    const carrying = new Set();
    for (const mesh of group.getObjectsByProperty('isSkinnedMesh', true)) {
      const { skinIndex, skinWeight } = mesh.geometry.attributes;
      for (let i = 0; i < skinIndex.count; i++) {
        for (let j = 0; j < 4; j++) if (skinWeight.getComponent(i, j) > 0) carrying.add(mesh.skeleton.bones[skinIndex.getComponent(i, j)].name);
      }
    }
    const weighted = model === 'female' ? listed : listed.filter(n => !n.includes('_04_leaf'));
    assert.deepEqual([...carrying].sort(), [...weighted].sort(), `${model}: the segments hold exactly the bones with vertices`);
    for (const { name, parent, bones: [first, ...rest] } of SEGMENTS) {
      // One connected piece hanging from its first bone, whose parent bone belongs to the parent segment.
      for (const bone of rest) assert.equal(SEGMENTS[owner.get(bones.get(bone).parent.name)].name, name);
      assert.equal(SEGMENTS[owner.get(bones.get(first).parent.name)]?.name ?? null, parent);
    }
  }
});

test('masses follow de Leva (1996) for each model and add up to the nominal actor', (t) => {
  const [male, female] = MODELS.map((model) => captureSegments(rig(model).group));
  assert.deepEqual([male.model, female.model], MODELS);
  assert.deepEqual([male.rig.armature, female.rig.armature], ['Armature', 'Armature']);
  assert.notEqual(male.rig.bind, female.rig.bind);
  const kg = (state, name) => state.segments[index.get(name)].mass_kg;
  for (const state of [male, female]) {
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, 'plain JSON, exact');
    assert.equal(state.mass_kg, NOMINAL_MASS_KG);
    assert.ok(Math.abs(state.segments.reduce((sum, { mass_kg: mass }) => sum + mass, 0) - NOMINAL_MASS_KG) < 1e-9);
    for (const { name, mass_kg: mass } of state.segments) {
      if (name.endsWith('L')) assert.equal(mass, kg(state, `${name.slice(0, -1)}R`), 'symmetric sides');
    }
  }
  assert.ok(Math.abs(kg(male, 'thighL') - .1416 * 70) < 1e-12);
  assert.ok(Math.abs(kg(female, 'thighL') - 70 * 14.78 / 99.99) < 1e-12, 'the female table adds to 99.99 %');
  assert.ok(Math.abs(kg(male, 'head') + kg(male, 'neck') - .0694 * 70) < 1e-12, "de Leva's head reaches C7");
  assert.ok(Math.abs(kg(female, 'pelvis') - 70 * 12.47 / 99.99) < 1e-12);
  assert.ok(kg(female, 'pelvis') > kg(male, 'pelvis') && kg(female, 'thorax') < kg(male, 'thorax'));
  // The whole-body centre of mass of the rest pose, from the masses and the boxes: a human height ratio, centred.
  for (const [model, state] of [['male', male], ['female', female]]) {
    const body = rig(model);
    const center = state.segments.reduce((sum, s) => sum.addScaledVector(vec(s.center_of_mass), s.mass_kg), new THREE.Vector3())
      .divideScalar(NOMINAL_MASS_KG);
    const top = Math.max(...vertices(body).map(({ point }) => point.y));
    assert.ok(center.y / top > .54 && center.y / top < .6, `${model}: ${center.y / top}`);
    assert.ok(Math.abs(center.z) < .01, 'centred between the sides');
    t.diagnostic(`${model}: ${state.segments.map((s) => `${s.name} ${s.mass_kg.toFixed(2)}`).join(', ')} kg; `
      + `body centre of mass at ${(center.y / top).toFixed(3)} of the height`);
  }
});

test('rigid vertices follow their segment, blended vertices follow the skin; box, centre of mass and inertia sit in that frame', (t) => {
  for (const model of MODELS) {
    const body = rig(model);
    scramble(body, 11);
    const state = captureSegments(body.group);
    const drawn = vertices(body);
    const before = drawn.map(({ segment, point }) => inFrame(state.segments[segment], point));
    for (const [i, s] of state.segments.entries()) {
      const bone = body.bones.get(s.bones[0]);
      assert.ok(vec(s.position).distanceTo(bone.getWorldPosition(new THREE.Vector3())) < 1e-12, 'origin at the first bone');
      assert.ok(angle(quat(s.quaternion), bone.getWorldQuaternion(new THREE.Quaternion())) < 1e-6, 'axes of the first bone, to the float32 skew');
      const own = before.filter((_, k) => drawn[k].segment === i);
      const [center, half] = [vec(s.box.center), vec(s.box.half_extents)];
      for (const axis of ['x', 'y', 'z']) {
        const values = own.map((point) => point[axis] - center[axis]);
        assert.ok(Math.abs(Math.max(...values) - half[axis]) < 1e-9 && Math.abs(Math.min(...values) + half[axis]) < 1e-9, 'tight box');
      }
      assert.ok(vec(s.center_of_mass).distanceTo(center.clone().applyQuaternion(quat(s.quaternion)).add(vec(s.position))) < 1e-12);
      const m = s.mass_kg / 3;
      assert.ok(maxGap(s.inertia_kgm2, [m * (half.y ** 2 + half.z ** 2), m * (half.x ** 2 + half.z ** 2), m * (half.x ** 2 + half.y ** 2)]) < 1e-15);
    }
    scramble(body, 12, firstBones);
    const moved = captureSegments(body.group);
    const now = vertices(body);
    const drift = now.map(({ segment, point }, k) => inFrame(moved.segments[segment], point).distanceTo(before[k]));
    assert.ok(now.some((v,k) => !v.rigid && drift[k] > .001));
    assert.ok(now.some(v => v.rigid));
    assert.ok(now.every((v,k) => !v.rigid || drift[k] < 1e-6));
    for (const {segment, point} of now) {
      const f = moved.segments[segment], v = inFrame(f, point).sub(vec(f.box.center));
      assert.ok(v.toArray().every((n,k) => Math.abs(n) <= f.box.half_extents[k]+1e-9));
    }
  }
});

test('the transition carries the velocities of rigid motions of the whole body', (t) => {
  for (const model of MODELS) {
    const body = rig(model);
    scramble(body, 3);
    // Ballistic flight of whatever carries the rig (a vehicle, say), exact for a second-order difference:
    // v + a·t everywhere, no spin.
    const [v, a, at] = [new THREE.Vector3(1.2, 2.5, -.8), new THREE.Vector3(0, -9.81, 0), .7];
    const carrier = new THREE.Group();
    carrier.add(body.group);
    const flight = segmentTransition(body.group, (s) => carrier.position.copy(v).multiplyScalar(s).addScaledVector(a, s * s / 2), at);
    const expected = v.clone().addScaledVector(a, at);
    assert.ok(flight.segments.every((s) => vec(s.linear_velocity).distanceTo(expected) < 1e-9));
    assert.ok(flight.segments.every((s) => vec(s.angular_velocity).length() < 1e-9));
    assert.deepEqual([flight.seconds, flight.step], [at, 1 / 1920]);
    body.group.removeFromParent();

    // Spin about a fixed pivot, rig scaled: at every instant of a whole turn, the same angular velocity for every
    // segment and ω × r at each centre of mass.
    const unscaled = captureSegments(body.group);
    const [pivot, omega] = [new THREE.Vector3(.4, 0, -.3), new THREE.Vector3(.5, 2.4, -1.1)];
    body.group.scale.setScalar(.93);
    const spin = (s) => {
      body.group.quaternion.setFromAxisAngle(omega.clone().normalize(), omega.length() * s);
      body.group.position.copy(pivot).sub(pivot.clone().applyQuaternion(body.group.quaternion));
    };
    const errors = [];
    let turning, bound = 0;
    for (let k = 0; k < 96; k++) {
      turning = segmentTransition(body.group, spin, 1.3 + k * 2 * Math.PI / omega.length() / 96);
      const reach = Math.max(...turning.segments.map((s) => vec(s.center_of_mass).distanceTo(pivot)));
      bound = Math.max(bound, omega.length() ** 3 * reach * turning.step ** 2); // BDF2 on a circle: |ω|³·r·h²/3
      errors.push(...turning.segments.map((s) => [vec(s.angular_velocity).distanceTo(omega),
        vec(s.linear_velocity).distanceTo(omega.clone().cross(vec(s.center_of_mass).sub(pivot)))]));
    }
    assert.ok(errors.every(([w]) => w < 1e-5), 'one angular velocity for the whole body');
    assert.ok(errors.every(([, u]) => u < bound), `ω × r within ${bound}`);
    turning.segments.forEach((s, i) => {
      assert.equal(s.mass_kg, unscaled.segments[i].mass_kg, 'nominal mass whatever the size');
      assert.ok(maxGap(s.box.half_extents, unscaled.segments[i].box.half_extents.map((h) => h * .93)) < 5e-7, 'geometry scales within float32 skin precision');
    });
    t.diagnostic(`${model}: ballistic exact; spin |ω| ${omega.length().toFixed(2)} rad/s → max |Δω| `
      + `${Math.max(...errors.map(([w]) => w)).toExponential(1)} rad/s, max |Δv| ${Math.max(...errors.map(([, u]) => u)).toExponential(1)} m/s `
      + `(bound ${bound.toExponential(1)})`);
  }
});

test('a joint turning at constant rate moves its own branch only', () => {
  for (const model of MODELS) {
    const body = rig(model);
    const knee = body.bones.get('calf_l'), rest = knee.quaternion.clone(), rate = 2;
    const axis = new THREE.Vector3(1, .3, -.2).normalize();
    const state = segmentTransition(body.group, (s) => knee.quaternion.copy(rest).multiply(new THREE.Quaternion().setFromAxisAngle(axis, rate * s)), .4);
    const omega = axis.clone().applyQuaternion(knee.getWorldQuaternion(new THREE.Quaternion())).multiplyScalar(rate);
    const hinge = knee.getWorldPosition(new THREE.Vector3());
    for (const s of state.segments) {
      const moving = s.name === 'shinL' || s.name === 'footL';
      assert.ok(vec(s.angular_velocity).distanceTo(moving ? omega : new THREE.Vector3()) < 1e-5, s.name);
      const expected = moving ? omega.clone().cross(vec(s.center_of_mass).sub(hinge)) : new THREE.Vector3();
      assert.ok(vec(s.linear_velocity).distanceTo(expected) < 1e-4, s.name);
    }
  }
});

test('only the motion up to the transition counts, and the rig is left there', () => {
  for (const model of MODELS) {
    const body = rig(model);
    // The animation turns at the handoff: 2 m/s and 1 rad/s before, -3 m/s and -4 rad/s after.
    const turn = 2;
    const pose = (s) => {
      const [x, a] = s <= turn ? [2 * s, s] : [2 * turn - 3 * (s - turn), turn - 4 * (s - turn)];
      body.group.position.set(x, 0, 0);
      body.group.rotation.set(0, a, 0);
    };
    const state = segmentTransition(body.group, pose, turn);
    for (const s of state.segments) {
      assert.ok(vec(s.angular_velocity).distanceTo(new THREE.Vector3(0, 1, 0)) < 1e-5);
      const expected = new THREE.Vector3(2, 0, 0).add(new THREE.Vector3(0, 1, 0).cross(vec(s.center_of_mass).sub(body.group.position)));
      assert.ok(vec(s.linear_velocity).distanceTo(expected) < 1e-3);
    }
    const here = captureSegments(body.group);
    assert.deepEqual(here.segments.map((s) => [s.position, s.quaternion]), state.segments.map((s) => [s.position, s.quaternion]));
  }
});

test('the 17 frames put the rig back; a broken pose is refused before any bone moves', (t) => {
  for (const model of MODELS) {
    const body = rig(model);
    scramble(body, 21);
    const pose = captureSegments(body.group);
    const [world, drawn] = [worldMatrices(body), vertices(body).map(({ point }) => point)];
    scramble(body, 22, firstBones);
    const moved = maxGap(worldMatrices(body), world);
    applySegmentPoses(body.group, JSON.parse(JSON.stringify(pose.segments)));
    const [worldGap, vertexGap] = [maxGap(worldMatrices(body), world),
      Math.max(...vertices(body).map(({ point }, k) => point.distanceTo(drawn[k])))];
    assert.ok(moved > .1);
    assert.ok(worldGap < 1e-6 && vertexGap < 1e-6, `${model}: ${worldGap} ${vertexGap}`);
    t.diagnostic(`${model}: frames moved bone matrices by ${moved.toFixed(3)}; after apply max |Δ| bone world matrices `
      + `${worldGap.toExponential(1)}, vertices ${vertexGap.toExponential(1)} m`);

    const untouched = worldMatrices(body);
    for (const [change, message] of [
      [(segments) => segments.pop(), /segmento footR precisa de posição e quaternion finitos/],
      [(segments) => { segments[3].position[1] = Number.NaN; }, /segmento neck precisa/],
      [(segments) => { delete segments[0].quaternion; }, /segmento pelvis precisa/],
      [(segments) => { segments[8].quaternion = segments[8].quaternion.map((x) => x * 1.01); }, /segmento thighL tem quaternion que não é unitário/],
      [(segments) => { segments[5].name = 'braço'; }, /segmento upper_armL precisa/],
    ]) {
      const broken = structuredClone(pose.segments);
      change(broken);
      assert.throws(() => applySegmentPoses(body.group, broken), message);
    }
    assert.throws(() => applySegmentPoses(body.group, null), /segmento pelvis precisa/);
    assert.equal(maxGap(worldMatrices(body), untouched), 0, 'no refused pose moved a bone');
  }
});

test('refuses anything that is not an original rig with its bones, and a malformed transition', () => {
  assert.throws(() => captureSegments(new THREE.Group()), /duas SkinnedMesh.*encontradas 0/);
  const split = rig('male');
  split.mesh.skeleton = rig('female').mesh.skeleton;
  assert.throws(() => captureSegments(split.group), /compartilhar o mesmo esqueleto/);
  const missing = rig('female');
  missing.bones.get('foot_l').name = 'pe';
  assert.throws(() => captureSegments(missing.group), /não tem o osso foot_l/);
  const body = rig('female');
  assert.throws(() => segmentTransition(body.group, null, 1), /função que posicione/);
  for (const [seconds, step] of [[Number.NaN, .01], [1, 0], [1, -1], [1, Infinity]]) {
    assert.throws(() => segmentTransition(body.group, () => {}, seconds, step), /instante finito e de um passo positivo/);
  }
});

test('walking and running actors of both models hand over their motion inside a scene', async (t) => {
  const runtime = await engine();
  const spec = JSON.parse(await readFile(new URL('../examples/contato-palmas.json', import.meta.url)));
  delete spec.soft_contact;
  spec.animation = { fps: 24, frames: 97 };
  spec.objects = [
    { id: 'homem', kind: 'actor', actor: { model: 'male' }, location: [-2, -.8, 0],
      keyframes: [{ frame: 1, location: [-2, -.8, 0] }, { frame: 97, location: [3.2, -.8, 0] }] },
    { id: 'mulher', kind: 'actor', actor: { model: 'female', gait: 'run' }, scale: [.95, .95, .95], location: [-4, .8, 0],
      keyframes: [{ frame: 1, location: [-4, .8, 0] }, { frame: 97, location: [8, .8, 0] }] },
  ];
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec, new Set(spec.objects.map(o => o.id)));
  const poseAt = (seconds) => view.draw(1 + seconds * spec.animation.fps);
  for (const [id, model, speed] of [['homem', 'male', 5.2 / 4], ['mulher', 'female', 12 / 4]]) {
    const group = view.getSceneObject(id);
    const state = segmentTransition(group, poseAt, 2);
    assert.equal(state.model, model);
    // Second order: the default step agrees with one eight times finer.
    const fine = segmentTransition(group, poseAt, 2, state.step / 8);
    const gap = (key) => Math.max(...state.segments.map((s, i) => vec(s[key]).distanceTo(vec(fine.segments[i][key]))));
    assert.ok(gap('linear_velocity') < .01 && gap('angular_velocity') < .05, `${id}: ${gap('linear_velocity')} ${gap('angular_velocity')}`);
    // The momentum of the 17 bodies carries the actor along its path.
    const velocity = state.segments.reduce((sum, s) => sum.addScaledVector(vec(s.linear_velocity), s.mass_kg), new THREE.Vector3())
      .divideScalar(NOMINAL_MASS_KG);
    assert.ok(Math.abs(velocity.x - speed) < .2 * speed && Math.hypot(velocity.y, velocity.z) < .25 * speed, `${id}: ${velocity.toArray()}`);
    // The rig is left at the transition: drawing that instant again changes nothing.
    const left = captureSegments(group);
    poseAt(2);
    assert.deepEqual(captureSegments(group), left);
    const fastest = state.segments.reduce((best, s) => (vec(s.linear_velocity).length() > vec(best.linear_velocity).length() ? s : best));
    t.diagnostic(`${id} (${model}, ${speed.toFixed(2)} m/s path): body ${velocity.toArray().map((x) => x.toFixed(2)).join(', ')} m/s; `
      + `fastest ${fastest.name} ${vec(fastest.linear_velocity).length().toFixed(2)} m/s; step 1/1920 vs 1/15360: `
      + `${gap('linear_velocity').toExponential(1)} m/s, ${gap('angular_velocity').toExponential(1)} rad/s`);
  }
});

test('old physics tracks preserve the native joint lengths and replay the root trajectory', () => {
  for (const [profile, length] of [['male', .13478327], ['female', .10075545]]) {
    const { group } = rig(profile);
    const neutral = captureSegments(group).segments;
    const first = neutral.flatMap((_, i) => [0, i * length, 0, 0, 0, 0, 1]);
    const yaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), .32);
    const root = new THREE.Vector3(2, 1, -3);
    const recorded = neutral.map(({ name }, i) => ({
      name, position: [2, 1 + i * length, -3], quaternion: yaw.toArray(),
    }));
    applySegmentPoses(group, recorded, first);
    const start = new THREE.Vector3(...neutral[0].position);
    captureSegments(group).segments.forEach(({ position, name }, i) => {
      const wanted = new THREE.Vector3(...neutral[i].position).sub(start).applyQuaternion(yaw).add(root);
      assert.ok(wanted.distanceTo(new THREE.Vector3(...position)) < 1e-5, name);
    });
  }
});

test('a female actor playing an older Pro track retains both of her own arm lengths', () => {
  const pro = captureSegments(rig('male').group).segments;
  const female = rig('female').group;
  const first = pro.flatMap(segment => [...segment.position, ...segment.quaternion]);
  applySegmentPoses(female, pro, first);
  const replay = captureSegments(female).segments;
  const point = name => vec(replay[index.get(name)].position);
  for (const side of ['L', 'R']) {
    const length = point('upper_arm' + side).distanceTo(point('forearm' + side));
    assert.ok(Math.abs(length - .22141) < 1e-5, side + ' ' + length);
  }
});
