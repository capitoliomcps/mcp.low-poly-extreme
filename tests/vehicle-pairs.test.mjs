import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);
const fps = 24;
const frames = 97;
const cars = ['carro-ambar', 'carro-azul'];
const restitution = .22; // carRestitution in scripts/simulate-impacts.mjs
const hz = 240;

function fixture({ enabled = true, lateralGap = 0 } = {}) {
  return {
    name: 'dois-carros', preset: 'studio', width: 640, height: 360, lighting: 'overcast',
    sky_color: '#969696', palette: { terrain: '#707070', foliage: '#707070', accent: '#707070' },
    animation: { frames, fps },
    camera: { location: [0, -15, 26], target: [0, 0, 0], lens: 32 },
    vehicle_impact_response: enabled,
    objects: [
      { id: 'carro-azul', kind: 'car', variant: 'taxi', color: '#176bd4', location: [-10, 0, 0],
        keyframes: [{ frame: frames, location: [10, 0, 0], rotation_z: 0 }] },
      { id: 'carro-ambar', kind: 'car', variant: 'taxi', color: '#dd7721', location: [10, lateralGap, 0],
        rotation_z: 180, keyframes: [{ frame: frames, location: [-10, lateralGap, 0], rotation_z: 180 }] },
    ],
  };
}

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'low-poly-vehicle-pairs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function simulate(directory, name, spec) {
  const scene = join(directory, name + '.json');
  await writeFile(scene, JSON.stringify(spec));
  const { stdout } = await run(process.execPath, [join(root, 'scripts/simulate-impacts.mjs'), scene],
    { maxBuffer: 12 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function encounter(report) {
  assert.deepEqual(Object.keys(report.vehicle_tracks ?? {}).sort(), cars, 'both participants must get a physical track');
  const tracks = cars.map(car => report.vehicle_tracks[car]);
  const at = tracks[0].at;
  assert.ok(at > 25 && at < 47, JSON.stringify({ at }));
  assert.equal(tracks[1].at, at);
  assert.deepEqual(report.vehicle_collisions, [{ a: cars[0], b: cars[1], at }]);
  for (const track of tracks) {
    assert.equal(track.hz, 240);
    assert.ok(track.poses.length > 240);
    assert.ok(track.poses.every(pose => pose.length === 7 && pose.every(Number.isFinite)));
  }
  return { tracks, at };
}

async function loadEvaluator(directory) {
  const file = join(directory, 'scene-runtime.mjs');
  await build({
    stdin: { contents: "export { buildScene } from './web/scene.js'; export { buildThreadRehearsal } from './web/path-editor.js'; export { preloadRiders } from './web/rider.js';",
      resolveDir: root },
    bundle: true, outfile: file, format: 'esm', platform: 'node', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  return import(pathToFileURL(file).href);
}

function carMatrices(view, frame) {
  view.draw(frame);
  view.scene.updateMatrixWorld(true);
  return cars.map(id => view.getSceneObject(id).matrixWorld.toArray());
}

test('a head-on encounter hands over both cars in the same source step with reciprocal response', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  const report = await simulate(directory, 'head-on', spec);
  const { tracks, at } = encounter(report);
  const [amber, blue] = tracks.map(track => track.poses);
  assert.ok(amber[0][0] > blue[0][0]);
  for (let frame = 0; frame < amber.length; frame++) {
    assert.ok(amber[frame][0] - blue[frame][0] > 3, `the car shells should not pass through at sample ${frame}`);
  }
  for (const [index, poses] of tracks.map(track => track.poses).entries()) {
    const direction = index === 0 ? -1 : 1;
    const rebound = -direction * (poses[60][0] - poses[5][0]); // 55 ticks (0.229 s) after contact
    // Each car leaves at restitution * closing speed / 2. The fixture closes at 10 m/s (5 m/s each): 0.22 * 10 / 2 = 1.1 m/s,
    // so 1.1 m/s * 55 / 240 s = 0.252 m, less about 3% to rolling friction and damping (0.244 m measured).
    assert.ok(Math.abs(rebound - restitution * 10 / 2 * 55 / hz) < .02, JSON.stringify({ car: cars[index], rebound }));
    assert.ok(-direction * (poses.at(-1)[0] - poses[0][0]) > .08, `${cars[index]} should separate after impact`);
  }
  assert.deepEqual(await simulate(directory, 'repeat', spec), report, `replay differs at the encounter at source frame ${at}`);
});

test('different masses can leave the heavier car moving forward while the lighter one recoils', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  spec.objects[0].scale = [1.45, 1.45, 1.45];
  const { tracks } = encounter(await simulate(directory, 'unequal-mass', spec));
  const [light, heavy] = tracks.map(track => track.poses);
  assert.ok(light[60][0] - light[0][0] > .4, 'the lighter car reverses its incoming direction');
  assert.ok(heavy[60][0] - heavy[0][0] > .4, 'the heavier car keeps its incoming direction');
});

test('the collision preserves the directed prefix and the same baked poses play in rehearsal and saved takes', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  const report = await simulate(directory, 'scene', spec);
  const { at } = encounter(report);
  const { buildScene } = await loadEvaluator(directory);
  const original = buildScene(spec);
  const saved = buildScene({ ...spec, impact_poses: report });
  const rehearsal = buildScene(spec);
  rehearsal.setImpactDraft(report);
  for (const frame of [1, at - .001, 86, 28, frames, at, 44.75, 1]) {
    const played = carMatrices(saved, frame);
    assert.deepEqual(played, carMatrices(rehearsal, frame), `rehearsal at frame ${frame}`);
    for (const [i, id] of cars.entries()) {
      const expected = [played[i][12], -played[i][14]];
      for (const view of [saved, rehearsal]) {
        const xy = view.getRoutePosition(id, frame);
        assert.ok(Math.hypot(xy[0] - expected[0], xy[1] - expected[1]) < 1e-6,
          `the thread must use the displayed car position at frame ${frame}`);
      }
    }
    if (frame < at) assert.deepEqual(played, carMatrices(original, frame), `the collision rewrote frame ${frame}`);
  }
  const before = carMatrices(saved, at - .0001);
  const first = carMatrices(saved, at);
  first.forEach((matrix, i) => {
    const distance = Math.hypot(...matrix.slice(12, 15).map((value, axis) => value - before[i][12 + axis]));
    assert.ok(distance < .03, `${cars[i]} jumps ${distance} m across the handover`);
  });
  const originalAfter = carMatrices(original, 86);
  carMatrices(saved, 86).forEach((matrix, i) => assert.ok(Math.abs(matrix[12] - originalAfter[i][12]) > 5));
  rehearsal.setImpactDraft(null);
  assert.deepEqual(carMatrices(rehearsal, 86), originalAfter);
});

test('slow motion and a freeze-resume preserve the same collision in source time', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  const duration = (frames - 1) / fps;
  const slow = { ...spec, animation: { fps, frames: 2 * (frames - 1) + 1,
    speed_windows: [{ start: 0, end: 2 * duration, rate: .5 }] } };
  const freezeDuration = .5;
  const freeze = { ...spec, animation: { fps, frames: frames + freezeDuration * fps,
    speed_windows: [{ start: 1, end: 1 + freezeDuration, rate: 0 }] } };
  const normalReport = await simulate(directory, 'normal', spec);
  const slowReport = await simulate(directory, 'slow', slow);
  const freezeReport = await simulate(directory, 'freeze', freeze);
  const { at } = encounter(normalReport);
  assert.deepEqual(slowReport, normalReport);
  assert.deepEqual(freezeReport, normalReport);

  const { buildScene } = await loadEvaluator(directory);
  const views = [spec, slow, freeze].map(scene => buildScene({ ...scene, impact_poses: normalReport }));
  for (const frame of [at - .25, at, at + .25, 70]) {
    const expected = carMatrices(views[0], frame);
    assert.deepEqual(carMatrices(views[1], 1 + 2 * (frame - 1)), expected);
    assert.deepEqual(carMatrices(views[2], frame + freezeDuration * fps), expected);
  }
  const start = 1 + fps;
  assert.deepEqual(carMatrices(views[2], start), carMatrices(views[2], start + freezeDuration * fps / 2));
});

test('the same playback clock preserves a pedestrian and a car travelling at different speeds', async t => {
  const { buildScene, preloadRiders } = await loadEvaluator(await workspace(t));
  const participants = [
    { id: 'pedestre', kind: 'actor', actor: { model: 'male' }, speed: 5 / 3.6, lane: 3 },
    { id: 'carro', kind: 'car', speed: 80 / 3.6, lane: 0 },
  ];
  const objects = participants.map(({ speed, lane, ...object }) => ({
    ...object, location: [0, lane, 0],
    keyframes: [{ frame: 49, location: [2 * speed, lane, 0], rotation_z: 0 }],
  }));
  const windows = [{ start: 0, end: .5, rate: .5 }, { start: .5, end: 1, rate: 0 }];
  const spec = { ...fixture({ enabled: false }), animation: { frames: 67, fps, speed_windows: windows }, objects };
  await preloadRiders(spec);
  const view = buildScene(spec);
  for (const [screenFrame, sourceSeconds] of [[67, 2], [13, .25], [19, .25], [25, .25], [5, 2 / 24], [37, .75], [1, 0]]) {
    view.draw(screenFrame);
    for (const { id, speed, lane } of participants) {
      const { x, z } = view.getSceneObject(id).position;
      assert.ok(Math.abs(x - speed * sourceSeconds) < 1e-8, `${id} on screen frame ${screenFrame}: ${x}`);
      assert.ok(Math.abs(z + lane) < 1e-8);
    }
  }
});

test('directed local clocks retime routes, wheels and gait while the camera stays on the global clock', async t => {
  const { buildScene, preloadRiders } = await loadEvaluator(await workspace(t));
  const spec = fixture({ enabled: false });
  spec.animation.speed_windows = [{ start: .5, end: 1, rate: 0 }];
  spec.camera.keyframes = [{ frame: 70, location: [0, -13, 18], target: [0, 0, 0], lens: 35 }];
  spec.objects.push({
    id: 'pedestre', kind: 'actor', actor: { model: 'male' }, location: [-8, 5, 0],
    keyframes: [{ frame: 97, location: [-2, 5, 0], rotation_z: 0 }],
  });
  await preloadRiders(spec);
  const reference = buildScene(spec);
  const windows = [{ start: .25, end: .75, rate: 0 }, { start: 1, end: 1.5, rate: 2 }];
  const localCar = buildScene({ ...spec, object_speed_windows: { 'carro-azul': windows } });
  const localActor = buildScene({ ...spec, object_speed_windows: { pedestre: windows } });
  function snapshot(view, id) {
    const matrices = [];
    view.getSceneObject(id).traverse(node => matrices.push(node.matrixWorld.toArray()));
    return matrices;
  }
  // The last column is the reference's screen frame at the local pose's source instant.
  for (const [screen, carReference] of [[61, 61], [25, 7], [19, 7], [13, 7], [31, 7], [43, 37], [61, 61], [1, 1]]) {
    for (const view of [localCar, localActor, reference]) {
      view.draw(screen);
      view.scene.updateMatrixWorld(true);
      view.camera.updateMatrixWorld();
    }
    assert.deepEqual(snapshot(localCar, 'pedestre'), snapshot(reference, 'pedestre'));
    assert.deepEqual(snapshot(localActor, 'carro-azul'), snapshot(reference, 'carro-azul'));
    for (const view of [localCar, localActor]) {
      assert.deepEqual(view.camera.matrixWorld.toArray(), reference.camera.matrixWorld.toArray());
    }
    reference.draw(carReference);
    reference.scene.updateMatrixWorld(true);
    assert.deepEqual(snapshot(localCar, 'carro-azul'), snapshot(reference, 'carro-azul'), `Tela ${screen}`);
    assert.deepEqual(snapshot(localActor, 'pedestre'), snapshot(reference, 'pedestre'), `Tela ${screen}`);
    assert.deepEqual(localCar.getRoutePosition('carro-azul', screen), reference.getRoutePosition('carro-azul', carReference));
  }
});

test('contact audit measures the rendered trajectories after local clock changes', async t => {
  const directory = await workspace(t);
  const spec = { ...fixture({ enabled: false }), animation: { frames: 73, fps }, objects: [
    { id: 'azul', kind: 'car', variant: 'taxi', location: [-10, 0, 0], rotation_z: 0,
      keyframes: [{ frame: 73, location: [20, 0, 0], rotation_z: 0 }] },
    { id: 'coral', kind: 'car', variant: 'taxi', location: [0, -20, 0], rotation_z: 90,
      keyframes: [{ frame: 73, location: [0, 10, 0], rotation_z: 90 }] },
  ] };
  async function audit(scene, name) {
    const input = join(directory, name + '.json');
    await writeFile(input, JSON.stringify(scene));
    const { stdout } = await run(process.execPath, [join(root, 'scripts/check-contacts.mjs'), '--spec', input]);
    return JSON.parse(stdout);
  }
  const normal = await audit(spec, 'normal');
  assert.deepEqual(normal.contacts, []);
  const retimed = await audit({ ...spec, object_speed_windows: {
    azul: [{ start: 0, end: 1, rate: 0 }],
  } }, 'retimed');
  assert.ok(retimed.contacts.some(({ a, b }) => a === 'azul' && b === 'coral'), JSON.stringify(retimed.contacts));
});

test('opt-out or parallel clearance leaves the cars on their authored routes', async t => {
  const directory = await workspace(t);
  for (const [name, spec] of [
    ['directed', fixture({ enabled: false })],
    ['parallel-clearance', fixture({ lateralGap: 3 })],
  ]) {
    const report = await simulate(directory, name, spec);
    assert.deepEqual(Object.keys(report.vehicle_tracks ?? {}), []);
    assert.deepEqual(report.vehicle_collisions ?? [], []);
  }
});

test('the rehearsed thread separates directed, unreachable and affected routes', async t => {
  const directory = await workspace(t);
  const original = fixture();
  const objectId = 'carro-azul';
  const other = 'carro-ambar';
  const start = 15;
  const before = (await simulate(directory, 'thread-original', original)).vehicle_tracks;
  const { buildScene, buildThreadRehearsal } = await loadEvaluator(directory);
  const p = pose => [pose[0], -pose[2]];
  for (const [name, points, hits] of [
    ['changes-contact', [[0, 1], [5, .2]], true],
    ['avoids-contact', [[0, 5], [8, 5]], false],
  ]) {
    const spec = { ...original, route_redirects: { [objectId]: [{ at: start, end: frames, points }] } };
    const impact_poses = await simulate(directory, name, spec);
    const after = impact_poses.vehicle_tracks;
    const view = buildScene({ ...spec, impact_poses });
    const guide = buildThreadRehearsal(view, objectId, start, spec.animation, before, after);
    assert.deepEqual(guide.reference.at(-1), view.getRoutePosition(objectId, start));
    const [companion] = guide.companions;
    assert.equal(guide.companions.length, 1);
    assert.equal(companion.label, other);
    assert.deepEqual(companion.directed[0], view.getRoutePosition(other, 1));
    if (hits) {
      assert.notEqual(after[other].at, before[other].at);
      const contact = guide.draft.at(-1);
      assert.ok(Math.hypot(...contact.map((value, i) => value - p(after[objectId].poses[0])[i])) < 1e-6);
      assert.deepEqual(guide.physical[0], p(after[objectId].poses[0]));
      assert.deepEqual(companion.physical[0], p(after[other].poses[0]));
      assert.ok(guide.unreached.includes(points.length), 'the unreached destination should be marked');
    } else {
      assert.deepEqual(guide.physical, []);
      assert.deepEqual(guide.unreached, []);
      assert.equal(companion.physical.length, 0);
      assert.deepEqual(companion.directed.at(-1), view.getRoutePosition(other, frames));
      assert.deepEqual(guide.draft.at(-1), points.at(-1));
    }
  }
});

test('the extra interpolation sample cannot activate a collision after the take ends', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  const limit = [1.5752, 1.5755];
  const reports = [];
  for (const end of limit) {
    const speed_windows = [{ start: 0, end: 4, rate: end / 4 }];
    reports.push(await simulate(directory, `visible-${end}`, {
      ...spec, animation: { ...spec.animation, speed_windows },
    }));
  }
  assert.deepEqual(reports[0].vehicle_collisions ?? [], []);
  assert.equal(reports[1].vehicle_collisions?.length, 1);
});

test('the cars can collide before a later prop pose event', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  const at = 70;
  spec.objects.push({ id: 'cone', kind: 'cone', color: '#dd7721', location: [0, 6, 0], scale: [1, 1, .65] });
  spec.pose_events = { cone: [{ at, location: [0, 4, 0], rotation_z: 0 }] };
  const report = await simulate(directory, 'late-prop', spec);
  assert.ok(encounter(report).at < at);
  const [cone] = report.tracks.cone;
  assert.equal(cone.at, at);
  assert.ok(cone.poses.length > 200);
  assert.equal(cone.impact_at, undefined);
});

test('a car already released by a prop can make a second directed car enter physics', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  spec.objects.push({ id: 'cone', kind: 'cone', color: '#dd7721', location: [-5, 4, 0], scale: [1, 1, .65] });
  spec.pose_events = { cone: [{ at: 4, location: [-5, .55, 0], rotation_z: 0 }] };
  const report = await simulate(directory, 'prop-then-car', spec);
  const [collision] = report.vehicle_collisions;
  const [amber, blue] = cars.map(car => report.vehicle_tracks[car]);
  assert.equal(report.tracks.cone[0].car_id, cars[1]);
  assert.ok(report.tracks.cone[0].impact_at < collision.at);
  assert.deepEqual([collision.a, collision.b], cars);
  assert.ok(blue.at < collision.at);
  assert.equal(amber.at, collision.at);
});

test('the solver catches a fast head-on crossing between rendered frames', async t => {
  const directory = await workspace(t);
  const spec = fixture();
  spec.animation.frames = 25;
  for (const [index, car] of spec.objects.entries()) {
    const direction = index === 0 ? 1 : -1;
    car.location[0] = -35 * direction;
    car.keyframes[0] = { ...car.keyframes[0], frame: 25, location: [35 * direction, 0, 0] };
  }
  const report = await simulate(directory, 'fast-head-on', spec);
  const [collision] = report.vehicle_collisions;
  const [amber, blue] = cars.map(car => report.vehicle_tracks[car]);
  assert.ok(collision.at > 12 && collision.at < 13);
  assert.equal(amber.at, collision.at);
  assert.equal(blue.at, collision.at);
  assert.ok(amber.poses.at(-1)[0] - blue.poses.at(-1)[0] > 3);
});

// ------------------------------------------------------------------ the rebound does not depend on the take
// A one-frame change of the take moves the instant of contact against the 240 Hz solver grid. The rebound of a crash is
// Newton's law, so it must not depend on that phase: the same crash used to bounce (e = .22) or stop dead (e = .03).
function crash(kind, frames, { mass = 1, gapOffset = 0, rearSpeed = 5, behindStart = -16 } = {}) {
  const duration = (frames - 1) / fps;
  const drive = (id, from, to, yaw, scale = 1) => ({ id, kind: 'car', variant: 'taxi', location: [from, 0, 0], rotation_z: yaw,
    scale: [scale, scale, scale], keyframes: [{ frame: frames, location: [to, 0, 0], rotation_z: yaw }] });
  if (kind === 'frontal') {  // 24 m apart-to-apart each, closing at twice the speed
    return { closing: 48 / duration, speeds: [24 / duration, -24 / duration],
      objects: [drive('carro-azul', -12 - gapOffset, 12 - gapOffset, 0, mass), drive('carro-ambar', 12, -12, 180)] };
  }
  // Keep the rear-end speeds (rearSpeed into 1 m/s). Vary the gap to move the contact within a solver tick.
  const behind = behindStart - gapOffset;
  return { closing: rearSpeed - 1, speeds: [rearSpeed, 1],
    objects: [drive('carro-azul', behind, behind + rearSpeed * duration, 0, mass), drive('carro-ambar', 0, duration, 0)] };
}

async function bounce(directory, kind, frames, options) {
  const { objects, closing, speeds } = crash(kind, frames, options);
  const report = await simulate(directory, `${kind}-${frames}`, { ...fixture(), animation: { frames, fps }, objects });
  const [behind, ahead] = ['carro-azul', 'carro-ambar'].map(id => report.vehicle_tracks[id].poses);
  const speed = poses => (poses[12][0] - poses[3][0]) * hz / 9; // 9 ticks, starting 3 ticks after the hand-over
  return { e: (speed(ahead) - speed(behind)) / closing, behind: speed(behind), ahead: speed(ahead), speeds, report };
}

test('the rebound of a head-on crash is the same for every length of the take', async t => {
  const directory = await workspace(t);
  const found = {};
  for (const frames of [91, 92, 96, 97, 98, 100, 101]) {
    found[frames] = (await bounce(directory, 'frontal', frames)).e;
    assert.ok(found[frames] > .19 && found[frames] < .26, `frontal, ${frames} frames: e = ${found[frames].toFixed(3)} (expected ${restitution})`);
  }
  assert.ok(Math.max(...Object.values(found)) - Math.min(...Object.values(found)) < .04, JSON.stringify(found));
});

test('the rebound of a rear-end crash follows the restitution law and conserves momentum', async t => {
  const directory = await workspace(t);
  for (const gapOffset of [0, .004, .012]) {
    const { e, behind, ahead, speeds } = await bounce(directory, 'rear', 97, { gapOffset });
    assert.ok(e > .19 && e < .26, `rear-end, gap +${gapOffset} m: e = ${e.toFixed(3)} (expected ${restitution})`);
    // equal masses: the sum of the speeds is kept, and Newton's law gives the exit speeds
    assert.ok(Math.abs(behind + ahead - (speeds[0] + speeds[1])) < .15, JSON.stringify({ behind, ahead }));
    assert.ok(Math.abs(behind - ((1 - restitution) * speeds[0] + (1 + restitution) * speeds[1]) / 2) < .15, JSON.stringify({ behind }));
  }
});

test('a heavier car keeps the momentum balance and the same restitution', async t => {
  const directory = await workspace(t);
  const heavy = 1.45; // 1400 kg * 1.45^3
  const { e, behind, ahead, speeds } = await bounce(directory, 'frontal', 97, { mass: heavy });
  const [big, small] = [1400 * heavy ** 3, 1400];
  assert.ok(e > .19 && e < .26, `unequal masses: e = ${e.toFixed(3)}`);
  const before = big * speeds[0] + small * speeds[1], after = big * behind + small * ahead;
  assert.ok(Math.abs(after - before) / (big * speeds[0] - small * speeds[1]) < .04, JSON.stringify({ before, after }));
});

test('the rebound does not depend on where inside a solver tick the hulls meet', async t => {
  // The contact solver can take one impact away over two or three ticks, with the hulls still pitching when it ends. A
  // crash whose first predictive contact falls late in a tick used to be read from the leftover approach (e = .02 to .15).
  // Sweep the meeting point across one tick: the distance two cars close in 1/240 s.
  const directory = await workspace(t);
  // The 9 m/s start (-27.77 m: contact at 2.94 s) is where a bounce read from the centres of mass alone went wrong.
  const cases = [['rear', { rearSpeed: 5 }, 4], ['rear', { rearSpeed: 9, behindStart: -27.77 }, 8], ['frontal', {}, 12]];
  for (const [kind, options, closing] of cases) {
    for (let step = 0; step < 6; step++) {
      const gapOffset = closing / hz * step / 6;
      const { e } = await bounce(directory, kind, 97, { ...options, gapOffset });
      assert.ok(e > .19 && e < .26, `${kind}, closing ${closing} m/s, ${step}/6 of a tick: e = ${e.toFixed(3)} (expected ${restitution})`);
    }
  }
});
