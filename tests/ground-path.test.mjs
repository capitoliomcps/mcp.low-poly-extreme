// Bézier ground paths in JavaScript: oracle geometry, editor operations and the real engine (web/scene.js).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

import { arcTable, autoHandles, bakeGroundPath, compilePath, cubic, parameterAt, pathPolyline, sampleGroundPath } from '../web/ground-path.js';
import { moveAnchor, moveHandle, nodesToPath, pathToNodes } from '../web/path-editor.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = async (name) => JSON.parse(await readFile(new URL('./fixtures/' + name, import.meta.url), 'utf8'));
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

test('arc length and distance inversion match the independent oracle', async () => {
  const oracle = await fixture('bezier-oracle.json');
  for (const curve of oracle.curves) {
    const table = arcTable(curve.controls);
    assert.ok(Math.abs(table.at(-1) - curve.length) < 1e-5, curve.name);
    for (const sample of curve.samples) {
      const point = cubic(curve.controls, parameterAt(curve.controls, table, sample.fraction * curve.length));
      assert.ok(distance(point, sample.position) < oracle.tolerance_m / 100, `${curve.name} @ ${sample.fraction}`);
    }
  }
});

test('equal time steps move equal distances, across segment joints and fractional frames', () => {
  const points = [[0, 0], [4, 3], [8, -3], [12, 0]];
  const handles = autoHandles(points);
  const path = { interpolation: 'bezier', keyframes: points.map((position, index) => ({ frame: 0, position, ...handles[index] })) };
  const lengths = compilePath({ ...path, keyframes: path.keyframes.map((key, index) => ({ ...key, frame: index + 1 })) }).segments.map((s) => s.length);
  const total = lengths.reduce((a, b) => a + b);
  let travelled = 0;
  path.keyframes.forEach((key, index) => { key.frame = 1 + 48 * travelled / total; travelled += lengths[index] ?? 0; });
  const samples = Array.from({ length: 97 }, (_, k) => sampleGroundPath(path, 1 + k * 0.5));
  const steps = samples.slice(1).map((sample, k) => sample.travelled - samples[k].travelled);
  for (const step of steps) assert.ok(Math.abs(step - total / 96) < 1e-9);
  const chords = samples.slice(1).map((sample, k) => distance(sample.position, samples[k].position));
  assert.ok(Math.max(...chords) - Math.min(...chords) < (total / 96) * 0.02);
  assert.deepEqual(sampleGroundPath(path, -5).position, [0, 0]);
  assert.deepEqual(sampleGroundPath(path, 500).position, [12, 0]);
});

test('editor: an anchor carries its handles; smooth keeps them aligned, corner does not', () => {
  const smooth = { p: [5, 0], in: [3, 0], out: [7, 0], mode: 'smooth' };
  moveAnchor(smooth, [5, 2]);
  assert.deepEqual(smooth, { p: [5, 2], in: [3, 2], out: [7, 2], mode: 'smooth' });
  moveHandle(smooth, 'out', [5, 5]);
  assert.deepEqual(smooth.out, [5, 5]);
  assert.ok(distance(smooth.in, [5, 0]) < 1e-12, 'opposite handle mirrored, length kept');
  const corner = { p: [5, 0], in: [3, 0], out: [7, 0], mode: 'corner' };
  moveHandle(corner, 'out', [5, 4]);
  assert.deepEqual(corner.in, [3, 0]);
});

test('editor: nodes and the scene format round-trip without losing handles or modes', () => {
  const nodes = [
    { p: [0, 0], in: null, out: [1, 2], mode: 'smooth', lookYaw: 0, lookPitch: -50, heightOffset: 6 },
    { p: [4, 0], in: [3, -1], out: [6, 2], mode: 'corner', lookYaw: 20, lookPitch: 0, heightOffset: -1.4 },
    { p: [8, 1], in: [7, 3], out: null, mode: 'smooth', lookYaw: -15, lookPitch: 30, heightOffset: 0 },
  ];
  const path = nodesToPath(nodes, 'bezier');
  assert.deepEqual(path.keyframes.map((key) => [key.handle_in, key.handle_out]), [[null, [1, 2]], [[3, -1], [6, 2]], [[7, 3], null]]);
  assert.deepEqual(path.keyframes.map((key) => key.height_offset), [6, -1.4, undefined], 'a zero height is omitted, as in the server');
  const back = pathToNodes({ interpolation: 'bezier', keyframes: path.keyframes.map((key, index) => ({ ...key, node_mode: nodes[index].mode })) });
  assert.deepEqual(back, nodes);
  assert.equal(pathPolyline(path).length, 1 + 2 * 24);
});

test('camera look keys interpolate per anchor and yaw takes the short turn', () => {
  const path = { aim: 'path', keyframes: [
    { frame: 1, position: [0, 0], look_yaw: 170, look_pitch: -60 },
    { frame: 11, position: [10, 0], look_yaw: -170 },
    { frame: 21, position: [20, 0], look_pitch: 30 },
  ] };
  const look = frame => { const { lookYaw, lookPitch } = sampleGroundPath(path, frame); return { lookYaw, lookPitch }; };
  assert.deepEqual(look(1), { lookYaw: 170, lookPitch: -60 });
  assert.deepEqual(look(6), { lookYaw: 180, lookPitch: -30 });
  assert.deepEqual(look(11), { lookYaw: -170, lookPitch: 0 });
  assert.deepEqual(look(21), { lookYaw: 0, lookPitch: 30 });
  const baked = bakeGroundPath(path.keyframes.map((key) => ({ position: key.position, look_yaw: key.look_yaw, look_pitch: key.look_pitch })),
    { animation: { frames: 21, fps: 24 }, aim: 'path' });
  assert.deepEqual(baked.keyframes.map(({ look_yaw = 0, look_pitch = 0 }) => [look_yaw, look_pitch]), [[170, -60], [-170, 0], [0, 30]]);
});

async function engine() {
  const result = await build({
    stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: root, sourcefile: 'engine-test.js', loader: 'js' },
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-ground-'));
  const file = join(folder, 'engine.mjs');
  await writeFile(file, result.outputFiles[0].text);
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function snapshot(view, spec, frames) {
  return frames.map((frame) => {
    view.draw(frame);
    return {
      frame,
      objects: Object.fromEntries(spec.objects.map((entry) => {
        const node = view.scene.getObjectByName(entry.id);
        return [entry.id, { position: node.position.toArray(), rotation: node.rotation.toArray(), scale: node.scale.toArray() }];
      })),
      camera: { position: view.camera.position.toArray(), quaternion: view.camera.quaternion.toArray(), focalLength: view.camera.getFocalLength() },
    };
  });
}

test('the engine reproduces scenes without curves exactly as before', async () => {
  const { buildScene } = await engine();
  for (const name of ['legacy', 'authored']) {
    const spec = await fixture(`bezier-${name}-spec.json`);
    const before = await fixture(`bezier-${name}-engine.json`);
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot(buildScene(spec), spec, before.map((s) => s.frame)))), before, name);
  }
});

test('the engine moves camera and objects along the curve, keeping height, lens and wheels turning', async () => {
  const { buildScene } = await engine();
  const points = [[0, 0], [10, 0], [10, 10]];
  const handles = autoHandles(points);
  const curve = (frames) => ({ interpolation: 'bezier', keyframes: points.map((position, index) => ({ frame: frames[index], position, ...handles[index] })) });
  const objectPath = curve([1, 25, 49]);
  const cameraPath = curve([1, 30, 49]);
  const spec = {
    name: 'curva', preset: 'studio', lighting: 'clay', width: 320, height: 180, animation: { frames: 49, fps: 24 },
    camera: { location: [-6, -10, 4], target: [0, 0, 0.5], lens: 32, keyframes: [{ frame: 49, location: [-6, -10, 9], target: [0, 0, 0.5], lens: 45 }] },
    objects: [{ id: 'carro', kind: 'car', location: [0, 0, 0], keyframes: [{ frame: 49, location: [0, 0, 2] }] }],
    ground_paths: { carro: objectPath, camera: cameraPath },
  };
  const view = buildScene(spec);
  const car = view.scene.getObjectByName('carro');
  const axle = car.children.flatMap((child) => child.userData.axles ?? [])[0];
  let previousTurn = 0;
  for (const frame of [1, 7, 13.5, 25, 31, 37, 49]) {
    view.draw(frame);
    const expected = sampleGroundPath(objectPath, frame).position;
    assert.ok(Math.abs(car.position.x - expected[0]) < 1e-9 && Math.abs(-car.position.z - expected[1]) < 1e-9, `car at ${frame}`);
    assert.ok(Math.abs(car.position.y - 2 * (frame - 1) / 48) < 1e-9, 'height still follows its keyframes');
    const cameraExpected = sampleGroundPath(cameraPath, frame).position;
    assert.ok(Math.abs(view.camera.position.x - cameraExpected[0]) < 1e-9 && Math.abs(-view.camera.position.z - cameraExpected[1]) < 1e-9);
    assert.ok(Math.abs(view.camera.position.y - (4 + 5 * (frame - 1) / 48)) < 1e-9, 'camera height still follows its keyframes');
    assert.ok(Math.abs(view.camera.getFocalLength() - (32 + 13 * (frame - 1) / 48)) < 1e-6, 'lens untouched');
    const turn = -axle.group.rotation.z;
    if (frame > 1) assert.ok(turn > previousTurn, `wheels keep turning on the curve at ${frame}`);
    previousTurn = turn;
  }
});

test('the engine directs pitch independently at camera markers', async () => {
  const { buildScene } = await engine();
  const route = { aim: 'path', aim_pitch: 5, keyframes: [
    { frame: 1, position: [0, 0], look_pitch: -50 },
    { frame: 25, position: [5, 0], look_pitch: -5 },
    { frame: 49, position: [10, 0], look_pitch: 25 },
  ] };
  const spec = {
    name: 'olhar-por-ponto', preset: 'studio', lighting: 'clay', width: 320, height: 180,
    animation: { frames: 49, fps: 24 }, camera: { location: [0, 0, 4], target: [8, 0, 4], lens: 35 },
    objects: [], ground_paths: { camera: route },
  };
  const view = buildScene(spec), direction = new view.camera.position.constructor();
  for (const [frame, degrees] of [[1, -45], [25, 0], [49, 30]]) {
    view.draw(frame); view.camera.getWorldDirection(direction);
    assert.ok(Math.abs(direction.y - Math.sin(degrees * Math.PI / 180)) < 1e-9, `pitch at marker ${frame}`);
  }
});

test('height cues interpolate on the segment clock, hold at the ends and survive the bake in either look mode', () => {
  for (const interpolation of ['linear', 'bezier']) {
    const path = { interpolation, keyframes: [
      { frame: 5, position: [0, 0], height_offset: 4 },
      { frame: 15, position: [10, 0], height_offset: -2.6 },
      { frame: 35, position: [10, 10] },
    ] };
    const at = (frame) => sampleGroundPath(path, frame).heightOffset;
    assert.equal(at(1), 4, 'held before the first anchor');
    assert.equal(at(5), 4);
    assert.ok(Math.abs(at(10) - .7) < 1e-12, 'halfway in time is halfway in height');
    assert.equal(at(15), -2.6);
    assert.ok(Math.abs(at(25) + 1.3) < 1e-12);
    assert.equal(at(35), 0);
    assert.equal(at(99), 0, 'held after the last anchor');
  }
  const nodes = [{ position: [0, 0], height_offset: 3, look_pitch: -30 }, { position: [0, 0], height_offset: 99, look_pitch: 80 },
    { position: [5, 0], height_offset: -1, look_yaw: 20 }];
  const keep = bakeGroundPath(nodes, { animation: { frames: 25, fps: 24 }, aim: 'keep' });
  assert.deepEqual(keep.keyframes.map(({ height_offset, look_pitch, look_yaw }) => [height_offset, look_pitch, look_yaw]),
    [[3, undefined, undefined], [-1, undefined, undefined]], 'keep: height stays, look is dropped, duplicate cue goes');
  const look = bakeGroundPath(nodes, { animation: { frames: 25, fps: 24 }, aim: 'path' });
  assert.deepEqual(look.keyframes.map(({ height_offset, look_pitch, look_yaw }) => [height_offset, look_pitch, look_yaw]),
    [[3, -30, undefined], [-1, undefined, 20]]);
});

// The director's continuous shot: drone approach looking down, under the door lintel, level inside, out with a turn.
// Authored camera at 6 m looking level, so the elevation at a marker is exactly aim_pitch + look_pitch.
const LINTEL = { x: [-.4, .4], height: 2.1 };
const MARKERS = [
  { position: [-14, 0], look_pitch: -38, height_offset: 4 },
  { position: [0, 0], look_pitch: -6, height_offset: -4.7 },
  { position: [5, 1], height_offset: -4.4 },
  { position: [10, 6], look_yaw: 35, look_pitch: 12, height_offset: -3.2 },
];
function droneSpec(route) {
  return {
    name: 'rasante', preset: 'studio', lighting: 'clay', width: 320, height: 180, animation: { frames: 97, fps: 24 },
    camera: { location: [-14, 0, 6], target: [0, 0, 6], lens: 27, roll: 4 }, objects: [], ground_paths: { camera: route },
  };
}

test('drone through a door: XYZ, world direction, lens and roll exact at markers and mid-segments', async () => {
  const { buildScene } = await engine();
  const handles = autoHandles(MARKERS.map((m) => m.position));
  const bake = (cues) => bakeGroundPath(MARKERS.map((m, i) => ({ position: m.position, handle_in: handles[i].handle_in,
    handle_out: handles[i].handle_out, node_mode: handles[i].node_mode,
    ...(cues ? { look_yaw: m.look_yaw, look_pitch: m.look_pitch, height_offset: m.height_offset } : {}) })),
  { interpolation: 'bezier', animation: { frames: 97, fps: 24 }, aim: 'path', aimYaw: -5, aimPitch: 3 });
  const route = bake(true), flat = bake(false);
  assert.deepEqual(route.keyframes.map((k) => k.frame), flat.keyframes.map((k) => k.frame), 'cues never re-time the route');
  const view = buildScene(droneSpec(route)), plain = buildScene(droneSpec(flat));
  const probe = view.camera.clone(), direction = new view.camera.position.constructor(), want = direction.clone();
  const anchors = route.keyframes.map((key) => key.frame);
  const checks = [...anchors, ...anchors.slice(1).map((frame, i) => (frame + anchors[i]) / 2)];
  for (const frame of checks) {
    view.draw(frame); plain.draw(frame);
    const cue = sampleGroundPath(route, frame);
    const expected = [cue.position[0], 6 + cue.heightOffset, -cue.position[1]];
    assert.ok(view.camera.position.toArray().every((v, i) => Math.abs(v - expected[i]) < 1e-9), `XYZ at ${frame}`);
    assert.ok(Math.abs(view.camera.position.x - plain.camera.position.x) < 1e-12 && Math.abs(view.camera.position.z - plain.camera.position.z) < 1e-12,
      'Y never moves the camera horizontally');
    const heading = Math.atan2(cue.tangent[1], cue.tangent[0]) + (-5 + cue.lookYaw) * Math.PI / 180;
    const elevation = (3 + cue.lookPitch) * Math.PI / 180;
    want.set(Math.cos(elevation) * Math.cos(heading), Math.sin(elevation), -Math.cos(elevation) * Math.sin(heading));
    view.camera.getWorldDirection(direction);
    assert.ok(direction.distanceTo(want) < 1e-9, `world direction at ${frame}`);
    probe.position.copy(view.camera.position); probe.lookAt(probe.position.clone().add(want)); probe.rotateZ(4 * Math.PI / 180);
    assert.ok(Math.abs(Math.abs(probe.quaternion.dot(view.camera.quaternion)) - 1) < 1e-12, `roll kept at ${frame}`);
    assert.equal(view.camera.getFocalLength(), 27, 'lens kept');
  }
  // Exactly on the markers the cue is the director's value.
  MARKERS.forEach((m, i) => {
    view.draw(anchors[i]);
    assert.ok(Math.abs(view.camera.position.y - (6 + m.height_offset)) < 1e-12, `C${i + 1} height`);
    view.camera.getWorldDirection(direction);
    assert.ok(Math.abs(Math.asin(direction.y) - (3 + (m.look_pitch ?? 0)) * Math.PI / 180) < 1e-9, `C${i + 1} pitch`);
  });
  // Under the lintel: every frame whose camera is inside the door opening passes below the head.
  let inside = 0;
  for (let frame = 1; frame <= 97; frame += .25) {
    view.draw(frame);
    if (view.camera.position.x >= LINTEL.x[0] && view.camera.position.x <= LINTEL.x[1]) {
      inside++;
      assert.ok(view.camera.position.y < LINTEL.height - .3, `below the lintel at ${frame}`);
      plain.draw(frame);
      assert.ok(plain.camera.position.y > LINTEL.height, 'without the Y cue the same move would hit the lintel');
    }
  }
  assert.ok(inside > 0, 'the move really crosses the door');
});

test('scrubbing in any order gives the same frames as playing, and keeping the direction lifts camera and target together', async () => {
  const { buildScene } = await engine();
  const route = bakeGroundPath(MARKERS.map((m) => ({ position: m.position, look_yaw: m.look_yaw, look_pitch: m.look_pitch,
    height_offset: m.height_offset })), { interpolation: 'linear', animation: { frames: 97, fps: 24 }, aim: 'path' });
  const view = buildScene(droneSpec(route));
  const pose = (frame) => { view.draw(frame); return [...view.camera.position.toArray(), ...view.camera.quaternion.toArray()]; };
  const frames = Array.from({ length: 97 }, (_, i) => i + 1);
  const played = frames.map(pose);
  let seed = 7;
  const shuffled = frames.map((f) => [f, (seed = (seed * 16807) % 2147483647)]).sort((a, b) => a[1] - b[1]).map(([f]) => f);
  for (const frame of shuffled) assert.deepEqual(pose(frame), played[frame - 1], `scrub to ${frame}`);

  const keep = bakeGroundPath(MARKERS.map((m) => ({ position: m.position, height_offset: m.height_offset })),
    { interpolation: 'linear', animation: { frames: 97, fps: 24 }, aim: 'keep' });
  const kept = buildScene(droneSpec(keep)), level = buildScene(droneSpec({ ...keep, keyframes: keep.keyframes.map(({ height_offset, ...key }) => key) }));
  const a = new kept.camera.position.constructor(), b = a.clone();
  for (const frame of [1, 20, 33, 50, 97]) {
    kept.draw(frame); level.draw(frame);
    kept.camera.getWorldDirection(a); level.camera.getWorldDirection(b);
    assert.ok(a.distanceTo(b) < 1e-12, 'keeping the direction, Y does not tilt the view');
    const lift = sampleGroundPath(keep, frame).heightOffset;
    assert.ok(Math.abs(kept.camera.position.y - level.camera.position.y - lift) < 1e-12, `lifted by the cue at ${frame}`);
  }
});

test('a bounded detour moves a car off its route and rejoins with continuous position and heading', async () => {
  const { buildScene } = await engine();
  const spec = {
    name: 'desvio', preset: 'studio', animation: { frames: 97, fps: 24 },
    objects: [{ id: 'carro', kind: 'car', location: [-9, 0, 0] }, { id: 'marco', kind: 'cube', location: [0, 5, 0] }],
    ground_paths: { carro: { keyframes: [{ frame: 1, position: [-9, 0] }, { frame: 97, position: [9, 0] }] } },
  };
  const interval = { start_frame: 25, end_frame: 73, offset: [0, 2] };
  const original = buildScene(spec), draft = buildScene(spec);
  const saved = buildScene({ ...spec, motion_offsets: { carro: [interval] } });
  assert.equal(draft.setMotionDraft('carro', interval), true);
  const frames = [1, 24.999, 25, 25.001, 37, 49, 61, 72.999, 73, 73.001, 97];
  const before = snapshot(original, spec, frames);
  const after = snapshot(saved, spec, frames);
  assert.deepEqual(after, snapshot(draft, spec, frames));
  for (const index of [0, 1, 2, 8, 9, 10]) assert.deepEqual(after[index], before[index]);
  for (const [i, item] of after.entries()) {
    assert.deepEqual(item.camera, before[i].camera);
    assert.deepEqual(item.objects.marco, before[i].objects.marco);
  }
  assert.equal(after[5].objects.carro.position[2], -2, 'maximum offset at the source midpoint');
  assert.notEqual(after[4].objects.carro.rotation[1], 0, 'car turns into the detour');
  for (const index of [3, 7]) {
    assert.ok(Math.abs(after[index].objects.carro.position[2]) < 1e-9, 'distance approaches zero at a join');
    assert.ok(Math.abs(after[index].objects.carro.rotation[1]) < 1e-7, 'heading approaches the original at a join');
  }
  assert.deepEqual(snapshot(saved, spec, [...frames].reverse()).reverse(), after);
  const axle = view => view.getSceneObject('carro').children.flatMap(child => child.userData.axles ?? [])[0];
  for (const view of [original, saved]) view.draw(97);
  assert.notEqual(axle(original).group.rotation.z, axle(saved).group.rotation.z, 'the wheels retain distance travelled through the detour');
  assert.equal(draft.setMotionDraft('carro', null), true);
  assert.deepEqual(snapshot(draft, spec, frames), before);
});

test('the same interval works for a static prop and respects the source clock and overlaps', async () => {
  const { buildScene } = await engine();
  const spec = {
    name: 'tempo-do-desvio', preset: 'studio',
    animation: { frames: 97, fps: 24, speed_windows: [{ start: 1, end: 2, rate: 0 }, { start: 2, end: 3, rate: .5 }] },
    objects: [{ id: 'caixa', kind: 'cube', location: [0, 1, 2] }],
  };
  const view = buildScene(spec);
  assert.equal(view.setMotionDraft('caixa', { start_frame: 25, end_frame: 49, offset: [2, 1] }), false);
  assert.equal(view.setMotionDraft('caixa', { start_frame: 1, end_frame: 3, offset: [2, 1] }), false);
  assert.equal(view.setMotionDraft('caixa', { start_frame: 1, end_frame: 97, offset: [1001, 0] }), false);
  assert.equal(view.setMotionDraft('caixa', { start_frame: 1, end_frame: 97, offset: [2, 1] }), true);
  const center = view.getMotionPreviewFrame(1, 97);
  assert.ok(Math.abs(center - 61) < 1e-6);
  view.draw(center);
  const prop = view.getSceneObject('caixa');
  assert.ok(prop.position.distanceTo(new prop.position.constructor(2, 2, -2)) < 1e-9);
  view.draw(97);
  assert.deepEqual(prop.position.toArray(), [0, 2, -1]);
  const loaded = buildScene({ ...spec, motion_offsets: { caixa: [{ start_frame: 1, end_frame: 49, offset: [2, 1] }] } });
  assert.equal(loaded.setMotionDraft('caixa', { start_frame: 12, end_frame: 85, offset: [1, 0] }), false);
  assert.equal(view.setMotionDraft('caixa', null), true);
  view.draw(center);
  assert.deepEqual(prop.position.toArray(), [0, 2, -1]);
});
