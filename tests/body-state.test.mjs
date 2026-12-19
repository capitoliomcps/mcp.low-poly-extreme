import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { RIG_BONES, captureBodyState, restoreBodyState } from '../web/body-state.js';

const templates = {};
for (const model of ['male', 'female']) {
  const bytes = await readFile(new URL(`../web/assets/universal-mannequin${model === 'female' ? '-female' : ''}.glb`, import.meta.url));
  templates[model] = (await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '')).scene;
}

// The same instance web/rider.js builds: a clone of the rig, turned to face +X, inside its own group.
function rig(model) {
  const frame = clone(templates[model]);
  frame.rotation.y = Math.PI / 2;
  const group = new THREE.Group();
  group.add(frame);
  group.updateMatrixWorld(true);
  const mesh = group.getObjectByProperty('isSkinnedMesh', true);
  return { group, frame, mesh, bones: mesh.skeleton.bones };
}

// Deterministic pose noise on every bone, scale included (non-uniform), so nothing can pass by staying at rest.
function scramble({ group, bones }, seed) {
  let state = seed >>> 0;
  const random = () => ((state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0) / 2 ** 32);
  for (const bone of bones) {
    bone.position.add(new THREE.Vector3(random() - .5, random() - .5, random() - .5).multiplyScalar(.04));
    bone.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(random() - .5, random() - .5, random() - .5)));
    bone.scale.multiply(new THREE.Vector3(.8 + .4 * random(), .8 + .4 * random(), .8 + .4 * random()));
  }
  group.updateMatrixWorld(true);
}

const worldMatrices = ({ bones }) => bones.flatMap((bone) => bone.matrixWorld.elements);
function skinnedVertices({ group }) {
  const out = [], vertex = new THREE.Vector3();
  for (const mesh of group.getObjectsByProperty('isSkinnedMesh', true)) for (let i = 0; i < mesh.geometry.attributes.position.count; i++) out.push(...mesh.getVertexPosition(i, vertex).toArray());
  return out;
}
const maxGap = (a, b) => a.reduce((worst, value, i) => Math.max(worst, Math.abs(value - b[i])), 0);

test('captures the 65 bones of the native UAL rig with identity and topology', () => {
  const [male, female] = ['male', 'female'].map((model) => captureBodyState(rig(model).group));
  for (const state of [male, female]) {
    assert.equal(state.bones.length, RIG_BONES);
    assert.ok(state.bones.every((values) => values.length === 10 && values.every(Number.isFinite)));
    assert.equal(new Set(state.rig.names).size, RIG_BONES);
    assert.deepEqual(state.rig.parents.filter((parent) => parent === -1).length, 1, 'one root');
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, 'plain JSON, exact');
  }
  assert.deepEqual(male.rig.names, female.rig.names, 'same bone names');
  assert.deepEqual(male.rig.parents, female.rig.parents, 'same hierarchy');
  assert.deepEqual([male.rig.armature, female.rig.armature], ['Armature', 'Armature']);
  assert.notEqual(male.rig.bind, female.rig.bind, 'the UAL2 arms have a different bind pose');
  assert.throws(() => restoreBodyState(rig('female').group, male), /outro rig/);
  // The rest pose itself carries scale: dropping it would deform the body.
  const native = rig('male').bones;
  assert.ok(native.some(b => b.scale.toArray().some(x => x !== 1)));
  assert.deepEqual(male.bones.map(b => b.slice(7)),native.map(b => b.scale.toArray()));
  assert.equal(captureBodyState(rig('male').group).rig.bind, male.rig.bind, 'every clone of one rig shares its identity');
});

test('a capture restored is the capture, bit for bit, scale included', (t) => {
  for (const model of ['male', 'female']) {
    const body = rig(model);
    const before = captureBodyState(body.group);
    const [world, vertices] = [worldMatrices(body), skinnedVertices(body)];
    scramble(body, 7);
    const moved = maxGap(skinnedVertices(body), vertices);
    assert.ok(moved > .05, 'the noise really moved the body');
    restoreBodyState(body.group, before);
    const after = captureBodyState(body.group);
    assert.deepEqual(after, before);
    const [worldGap, vertexGap] = [maxGap(worldMatrices(body), world), maxGap(skinnedVertices(body), vertices)];
    assert.equal(worldGap, 0);
    assert.equal(vertexGap, 0);
    t.diagnostic(`${model}: noise moved vertices up to ${moved.toFixed(4)} m; after restore max |Δ| local 0, `
      + `bone world matrices ${worldGap}, ${body.mesh.geometry.attributes.position.count} skinned vertices ${vertexGap}`);
  }
});

test('a posed state crosses JSON into another clone of the same rig exactly', (t) => {
  const source = rig('female'), target = rig('female');
  scramble(source, 1234);
  const pose = captureBodyState(source.group);
  const text = JSON.stringify(pose);
  restoreBodyState(target.group, JSON.parse(text));
  assert.deepEqual(captureBodyState(target.group), pose);
  const [worldGap, vertexGap] = [maxGap(worldMatrices(target), worldMatrices(source)), maxGap(skinnedVertices(target), skinnedVertices(source))];
  assert.equal(worldGap, 0);
  assert.equal(vertexGap, 0);
  const scaled = pose.bones.filter(([, , , , , , , sx, sy, sz]) => sx !== sy || sy !== sz).length;
  t.diagnostic(`female → JSON (${text.length} bytes) → other clone: ${scaled} bones with non-uniform scale, `
    + `max |Δ| bone world matrices ${worldGap}, skinned vertices ${vertexGap}`);
});

test('restoring moves only the bones; the frame and attached pieces follow their bone', () => {
  const body = rig('male');
  const hand = body.bones.find((bone) => bone.name === 'hand_l');
  const glove = new THREE.Object3D();
  glove.position.set(.02, .05, 0);
  hand.add(glove);
  const rest = captureBodyState(body.group);
  scramble(body, 99);
  restoreBodyState(body.group, rest);
  assert.equal(body.frame.rotation.y, Math.PI / 2);
  assert.deepEqual(glove.position.toArray(), [.02, .05, 0]);
  const expected = hand.localToWorld(new THREE.Vector3(.02, .05, 0));
  assert.ok(glove.getWorldPosition(new THREE.Vector3()).distanceTo(expected) < 1e-12, 'world matrices are current');
});

test('refuses another rig, another topology, a broken state and a group without one rig', () => {
  const male = rig('male'), female = rig('female');
  const state = captureBodyState(male.group);
  const untouched = captureBodyState(female.group);
  const foreign = structuredClone(state);
  foreign.rig.armature = 'foreign';
  assert.throws(() => restoreBodyState(female.group, foreign), /outro rig/);
  assert.deepEqual(captureBodyState(female.group), untouched, 'a refused restore moves nothing');

  const renamed = structuredClone(state);
  [renamed.rig.names[8], renamed.rig.names[9]] = [renamed.rig.names[9], renamed.rig.names[8]];
  assert.throws(() => restoreBodyState(male.group, renamed), /outra topologia/);
  const reparented = rig('male');
  const elbow = reparented.bones.find((bone) => bone.name === 'lowerarm_l');
  reparented.bones.find((bone) => bone.name === 'spine_03').attach(elbow);
  assert.throws(() => restoreBodyState(reparented.group, state), /outra topologia/);

  for (const [change, message] of [
    [(s) => { delete s.bones[62]; }, /10 números finitos/],
    [(s) => { delete s.bones[62][0]; }, /10 números finitos/],
    [(s) => { s.bones[5][3] = Number.NaN; }, /10 números finitos/],
    [(s) => { s.bones.pop(); }, /10 números finitos/],
    [(s) => { s.bones[5] = s.bones[5].slice(0, 7); }, /10 números finitos/],
    [(s) => { s.bones[5][6] *= 2; }, /quaternion de osso que não é unitário/],
    [(s) => { s.schema = 2; }, /esquema desconhecido/],
    [(s) => { s.rig.bind = '00000000'; }, /outro rig/],
  ]) {
    const broken = structuredClone(state);
    change(broken);
    assert.throws(() => restoreBodyState(male.group, broken), message);
  }
  assert.deepEqual(captureBodyState(male.group), state, 'no refused restore moved a bone');

  assert.throws(() => captureBodyState(new THREE.Group()), /duas SkinnedMesh.*encontradas 0/);
  // Another skeleton (a universal character, a prop rig): not one of the original 65-bone bodies.
  const small = new THREE.Group(), bones = [new THREE.Bone(), new THREE.Bone(), new THREE.Bone()];
  bones[0].add(bones[1]); bones[1].add(bones[2]);
  const strange = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  small.add(bones[0], strange, strange.clone());
  strange.bind(new THREE.Skeleton(bones));
  assert.throws(() => captureBodyState(small), /tem 65 ossos; este esqueleto tem 3/);
  const pair = new THREE.Group();
  pair.add(rig('male').group, rig('female').group);
  assert.throws(() => captureBodyState(pair), /encontradas 4/);
  const borrowed = new THREE.Group();
  borrowed.add(new THREE.SkinnedMesh(male.mesh.geometry, male.mesh.material));
  borrowed.add(borrowed.children[0].clone());
  borrowed.children[1].bind(male.mesh.skeleton);
  borrowed.children[0].bind(male.mesh.skeleton);
  assert.throws(() => restoreBodyState(borrowed, state), /não pertencem a este grupo/);
});
