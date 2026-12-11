import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import * as THREE from 'three';
import { sampleChannels, screenToSourceFrame } from '../web/choreography.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
let loading;
async function engine() {
  loading ??= (async () => {
    const folder = await mkdtemp(join(tmpdir(), 'low-poly-story-test-'));
    const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js'; export { auditChoreography } from './web/choreography.js';", resolveDir: root },
      bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
    const file = join(folder, 'engine.mjs'); await writeFile(file, bundle.outputFiles[0].text);
    const module = await import(pathToFileURL(file).href); await rm(folder, { recursive: true, force: true });
    return module;
  })();
  return loading;
}
function box(center, size) {
  const vertices = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) vertices.push(center.map((v, i) => v + [x, y, z][i] * size[i] / 2));
  return { vertices, faces: [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]] };
}
const close = (actual, expected, message) => actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-6, message + ': ' + actual));

test('sparse source-frame channels hold endpoints and do not reset omitted or null channels', () => {
  const track = { keys: [{ frame: 1, angle: 0, lens: null }, { frame: 11, location: [0, 0, 0], angle: null }, { frame: 21, angle: 90, location: [2, 4, 6] }] };
  assert.deepEqual(sampleChannels(track, 11), { angle: 45, location: [0, 0, 0] });
  assert.deepEqual(sampleChannels(track, 16), { angle: 67.5, location: [1, 2, 3] });
  assert.deepEqual(sampleChannels(track, -5), { angle: 0, location: [0, 0, 0] });
  assert.deepEqual(sampleChannels(track, 100), { angle: 90, location: [2, 4, 6] });
});

test('shifted hinge, transformed object and camera share slow motion and random scrub exactly', async () => {
  const { buildScene } = await engine();
  const spec = { preset: 'studio', animation: { frames: 49, fps: 12, speed_windows: [{ start: 1, end: 2, rate: .25 }] },
    camera: { location: [0, -8, 3], target: [0, 0, 1], lens: 28 }, objects: [
      { id: 'door', kind: 'mesh', location: [5, 7, 2], rotation_z: 90, scale: [2, 2, 2], parts: [box([2, 0, 1], [2, .1, 2])],
        articulations: [{ id: 'leaf', parts: [0], pivot: [1, 0, 0], axis: [0, 0, 1], angle: 0, limits: [-120, 120] }] },
      { id: 'background', kind: 'cube', location: [-4, 0, 0] },
    ], choreography: { version: 'choreography/1', plan: {}, tracks: [
      { target: 'joint:door:leaf', keys: [{ frame: 1, angle: 0 }, { frame: 16, angle: 90 }] },
      { target: 'camera', keys: [{ frame: 1, location: [0, -8, 3] }, { frame: 16, location: [4, -8, 3] }] },
      { target: 'object:background', keys: [{ frame: 1, location: [-4, 0, 0] }, { frame: 49, location: [4, 0, 0] }] },
    ] } };
  assert.equal(screenToSourceFrame(2, spec), 16);
  const view = buildScene(spec); view.draw(25); view.scene.updateMatrixWorld(true);
  let part; view.scene.getObjectByName('door').traverse(node => { if (node.userData.partIndex === 0) part = node; });
  const center = part.geometry.boundingBox ?? (part.geometry.computeBoundingBox(), part.geometry.boundingBox);
  close(center.getCenter(new THREE.Vector3()).applyMatrix4(part.matrixWorld).toArray(), [3, 4, -9], 'hinge rotates around its own shifted local pivot');
  close(view.getCameraPose().location, [4, -8, 3], 'same global clock');
  const snapshot = () => { view.scene.updateMatrixWorld(true); return [part.matrixWorld.toArray(), view.getCameraPose(), view.scene.getObjectByName('background').position.toArray()]; };
  const expected = new Map();
  for (const frame of [1, 7, 25, 37, 49]) { view.draw(frame); expected.set(frame, snapshot()); }
  for (const frame of [37, 1, 49, 25, 7, 37]) { view.draw(frame); assert.deepEqual(snapshot(), expected.get(frame)); }
  view.draw(25); const at = view.scene.getObjectByName('background').position.x;
  view.draw(49); assert.ok(view.scene.getObjectByName('background').position.x > at, 'aftermath keeps moving after decisive cue');
});

test('original male and female riders crouch and rise with deterministic mounted hands and feet', async () => {
  const { buildScene, preloadRiders } = await engine();
  for (const model of ['male', 'female']) {
    const spec = { preset: 'studio', animation: { frames: 25, fps: 12 }, objects: [{ id: 'bike', kind: 'motorcycle', rider: { model },
      location: [5, 7, 1], rotation_z: 73, scale: [1.3, 1.3, 1.3] }], choreography: { plan: {}, tracks: [
      { target: 'rider:bike', keys: [{ frame: 1, crouch: 0, rise: 0, lean: 0 }, { frame: 13, crouch: 1, rise: 0, lean: 0 }, { frame: 25, crouch: 0, rise: 1, lean: 12 }] },
    ] } };
    await preloadRiders(spec); const view = buildScene(spec);
    let rider; view.scene.getObjectByName('bike').traverse(node => { if (node.userData.lowPolyRider) rider = node; });
    const snapshot = () => { const result = []; rider.traverse(node => { if (node.isBone) result.push(...node.position.toArray(), ...node.quaternion.toArray()); }); return result; };
    view.draw(1); const base = snapshot(); const headHeight = rider.getObjectByName('head').getWorldPosition(new THREE.Vector3()).y;
    view.draw(13); assert.ok(rider.getObjectByName('head').getWorldPosition(new THREE.Vector3()).y < headHeight);
    const crouched = snapshot();
    for (const anchor of rider.userData.riderAnchors) assert.ok(anchor.error_m < .025, `${model} ${anchor.name} preserves mount: ${anchor.error_m}`);
    view.draw(25); const raised = snapshot();
    for (const anchor of rider.userData.riderAnchors) assert.ok(anchor.error_m < .025, `${model} ${anchor.name} preserves mount: ${anchor.error_m}`);
    assert.notDeepEqual(raised, crouched);
    view.draw(1); assert.deepEqual(snapshot(), base);
    view.draw(13); assert.deepEqual(snapshot(), crouched);
    view.draw(25); assert.deepEqual(snapshot(), raised);
  }
});

test('real-engine audit catches occlusion, tiny subjects, overlap, camera clipping, lens and excessive motion', async () => {
  const { buildScene, auditChoreography } = await engine();
  const spec = { preset: 'studio', animation: { frames: 25, fps: 12 }, camera: { location: [0, -10, 1], target: [0, 3, 1], lens: 24 }, objects: [
    { id: 'wall', kind: 'mesh', parts: [box([0, 0, 1.5], [8, .3, 3])] },
    { id: 'subject', kind: 'cube', location: [0, 3, 0] }, { id: 'other', kind: 'cube', location: [.2, 3, 0] },
    { id: 'tiny', kind: 'cube', location: [3, 3, 0], scale: [.01, .01, .01] },
  ], choreography: { plan: {
    continuity: { continuous_take: true, camera: 'camera', fixed_lens: 24, max_camera_speed: .1, max_camera_turn_rate: 1 },
    visibility: [{ target: 'object:subject', at: 0, min_screen_fraction: .0001, require_unoccluded: true },
      { target: 'object:tiny', at: 0, min_screen_fraction: .01, require_unoccluded: false }],
    clearances: [{ a: 'object:subject', b: 'object:other', at: .5, minimum: .1 },
      { a: 'part:wall:0', b: 'camera', at: 1, minimum: .1 }],
  }, tracks: [{ target: 'camera', keys: [{ frame: 1, location: [0, -10, 1], lens: 24 }, { frame: 25, location: [0, 10, 1], look_at: [10, 20, 1], lens: 35 }] }] } };
  const report = auditChoreography(buildScene(spec), spec);
  assert.equal(report.status, 'review');
  assert.ok(report.checks.find(check => check.kind === 'visibility' && check.target === 'object:subject').occluded_fraction > .9);
  assert.ok(report.checks.find(check => check.kind === 'visibility' && check.target === 'object:tiny').screen_fraction < .01);
  for (const kind of ['clearance', 'camera_clearance', 'fixed_lens', 'camera_speed', 'camera_turn']) assert.ok(report.checks.some(check => check.kind === kind && !check.ok), kind);
});

test('motion audit distinguishes source-world speed from slow screen speed and flags encoded endpoint', async () => {
  const { buildScene, auditChoreography } = await engine();
  const spec = { preset: 'studio', animation: { frames: 49, fps: 12, speed_windows: [{ start: 1, end: 2, rate: .25 }] }, objects: [{ id: 'walker', kind: 'cube' }],
    choreography: { plan: { motions: [{ target: 'object:walker', start: 0, end: 4, min_speed: .999, max_speed: 1.001, clock: 'world' },
      { target: 'object:walker', start: 0, end: 4, min_speed: .999, max_speed: 1.001, clock: 'screen' }], visibility: [{ target: 'object:walker', at: 49 / 12, min_screen_fraction: .001 }] },
      tracks: [{ target: 'object:walker', keys: [{ frame: 1, location: [0, 0, 0] }, { frame: 49, location: [4, 0, 0] }] }] } };
  const report = auditChoreography(buildScene(spec), spec);
  const motions = report.checks.filter(check => check.kind === 'motion');
  assert.equal(motions[0].ok, true); assert.equal(motions[1].ok, false);
  assert.ok(report.checks.some(check => check.kind === 'encoded_endpoint' && check.sampled_at === 4));
});

test('continuous camera audit reports an interpolated zero-length view direction', async () => {
  const { buildScene, auditChoreography } = await engine();
  const spec = { preset: 'studio', animation: { frames: 3, fps: 1 }, camera: { location: [-1, 0, 1], target: [0, 0, 1], lens: 24 },
    choreography: { plan: { continuity: { continuous_take: true, camera: 'camera' } }, tracks: [
      { target: 'camera', keys: [{ frame: 1, location: [-1, 0, 1] }, { frame: 3, location: [1, 0, 1] }] },
    ] } };
  const report = auditChoreography(buildScene(spec), spec);
  assert.ok(report.checks.some(check => check.kind === 'camera_direction' && !check.ok));
  assert.ok(report.checks.find(check => check.kind === 'camera_motion').samples >= 3);
});

test('events-only plans sample each causal phase and resolve objects, camera and joints without semantic certification', async () => {
  const { buildScene, auditChoreography } = await engine();
  const spec = { preset: 'studio', animation: { frames: 13, fps: 12 }, objects: [{ id: 'door', kind: 'mesh', parts: [box([.5, 0, 1], [1, .1, 2])],
    articulations: [{ id: 'leaf', parts: [0], pivot: [0, 0, 0], axis: [0, 0, 1] }] }],
    choreography: { plan: { events: [{ id: 'entry', setup_at: 0, at: .3, resolve_at: .6, participants: ['object:door', 'joint:door:leaf', 'camera'] }] }, tracks: [] } };
  const report = auditChoreography(buildScene(spec), spec);
  assert.equal(report.status, 'ready');
  const phases = report.checks.filter(check => check.kind === 'event_moment');
  assert.deepEqual(phases.map(check => [check.phase, check.at, check.sampled_at]), [['setup', 0, 0], ['action', .3, .3], ['aftermath', .6, .6]]);
  assert.ok(phases.every(check => check.ok && check.participants.length === 3 && check.scope.includes('prosa causal')));
  spec.choreography.plan.events[0].participants.push('rider:door');
  const missing = auditChoreography(buildScene(spec), spec);
  assert.ok(missing.checks.some(check => check.kind === 'event_moment' && !check.ok && check.participants.some(participant => participant.target === 'rider:door' && !participant.resolved)));
});

test('turning a stationary vehicle cannot rewrite wheel distance already travelled, including a ramp', async () => {
  const { buildScene } = await engine();
  const spec = { preset: 'studio', animation: { frames: 37, fps: 12 }, objects: [{ id: 'car', kind: 'car', variant: 'sedan' }],
    choreography: { plan: {}, tracks: [{ target: 'object:car', keys: [
      { frame: 1, location: [0, 0, 0], rotation_z: 0 }, { frame: 13, location: [3, 0, 0], rotation_z: 90 },
      { frame: 25, location: [3, 4, 3], rotation_z: 90 }, { frame: 37, location: [3, 4, 3], rotation_z: 180 },
    ] }] } };
  const view = buildScene(spec), axles = view.scene.getObjectByName('car').children.flatMap(child => child.userData.axles ?? []);
  const sample = frame => { view.draw(frame); return axles.map(axle => axle.group.rotation.z); };
  const at13 = sample(13), at25 = sample(25), at37 = sample(37);
  at13.forEach((angle, i) => assert.ok(Math.abs(-angle * axles[i].radius - 3) < 1e-8));
  at25.forEach((angle, i) => assert.ok(Math.abs(-angle * axles[i].radius - 8) < 1e-8));
  assert.deepEqual(at37, at25, 'stationary yaw keeps every previous metre');
  sample(1); assert.deepEqual(sample(25), at25, 'random scrub has no accumulated wheel state');
});

test('non-finite requirements and participant state never receive a false green audit', async () => {
  const { buildScene, auditChoreography } = await engine();
  const base = { preset: 'studio', animation: { frames: 13, fps: 12 }, objects: [{ id: 'cube', kind: 'cube' }],
    choreography: { plan: { continuity: { fixed_lens: NaN } }, tracks: [] } };
  const badLens = auditChoreography(buildScene(base), base);
  assert.equal(badLens.status, 'review'); assert.ok(badLens.checks.some(check => check.kind === 'invalid_numeric' && !check.ok));
  for (const rule of [{ visibility: [{ target: 'object:cube', at: NaN }] },
    { clearances: [{ a: 'object:cube', b: 'camera', at: .3, minimum: NaN }] },
    { motions: [{ target: 'object:cube', start: 0, end: .6, max_speed: NaN }] }]) {
    base.choreography.plan = rule;
    assert.equal(auditChoreography(buildScene(base), base).status, 'review');
  }
  base.choreography.plan = { events: [{ id: 'bad', setup_at: 0, at: .3, resolve_at: .6, participants: ['object:cube'] }] };
  base.objects[0].location = [NaN, 0, 0];
  const invalidState = auditChoreography(buildScene(base), base);
  assert.ok(invalidState.checks.filter(check => check.kind === 'event_moment').every(check => !check.ok));
});

test('checker CLI writes portable relative captures, review JSON and numeric-only output', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-story-cli-'));
  try {
    const spec = { name: 'story-test', preset: 'studio', width: 320, height: 180, animation: { frames: 13, fps: 12 }, objects: [{ id: 'box', kind: 'cube' }],
      choreography: { plan: { events: [{ id: 'e', title: 'Test', setup_at: 0, at: .3, resolve_at: .6, participants: ['object:box'] }], visibility: [{ target: 'object:box', at: .3, min_screen_fraction: .001 }] }, tracks: [] } };
    const file = join(folder, 'scene.json'); await writeFile(file, JSON.stringify(spec));
    const numeric = await run(process.execPath, ['scripts/check-choreography.mjs', '--spec', file, '--out', join(folder, 'numeric'), '--numeric'], { cwd: root });
    assert.equal(JSON.parse(numeric.stdout).version, 'choreography-review/1');
    const captured = await run(process.execPath, ['scripts/check-choreography.mjs', '--spec', file, '--out', join(folder, 'captured')], { cwd: root });
    const result = JSON.parse(captured.stdout);
    assert.equal(result.captures.length, 3, JSON.stringify(result.warnings));
    assert.deepEqual(result.captures.map(capture => capture.at), [0, .3, .6]);
    for (const capture of result.captures) { assert.ok(!capture.path.startsWith('/')); assert.ok((await readFile(join(folder, 'captured', capture.path))).length > 100); }
    assert.equal(JSON.parse(await readFile(join(folder, 'captured', 'choreography-review.json'))).version, 'choreography-review/1');
  } finally { await rm(folder, { recursive: true, force: true }); }
});
