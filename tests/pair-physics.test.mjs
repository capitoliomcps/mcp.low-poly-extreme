import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as THREE from 'three';
import { engine } from '../scripts/node-scene.mjs';
import { HZ, PUSH_SECONDS, readInteraction, simulatePair } from '../scripts/pair-physics.mjs';
import { SEGMENTS, captureSegments } from '../web/body-segments.js';
import { pairSupport, supportPoint } from '../web/pair-support.js';

const example = JSON.parse(await readFile(new URL('../examples/contato-palmas.json', import.meta.url)));
delete example.soft_contact;
const ACTORS = ['body-kun', 'body-chan'];
// contato-palmas without its scripted contact: two original actors at ±0.36 m, facing each other, 4 s at 16 fps.
const scene = (interaction = {}) => ({
  ...structuredClone(example),
  animation: { fps: 16, frames: 65 },
  body_interaction: { actors: ACTORS, at: 1, activation: [1, .5], allow_step: [false, true], push: 100, friction: .8, ...interaction },
});
const runtime = await engine();
const runs = new Map();
function bake(interaction, options = {}) {
  const key = JSON.stringify([interaction, options]);
  if (!runs.has(key)) runs.set(key, simulatePair(scene(interaction), { runtime, ...options }));
  return runs.get(key);
}

// The 17 segments of both actors as the viewer poses them before `at`: draw, then the shared support pose.
async function supportPose() {
  const spec = scene();
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec);
  const objects = ACTORS.map((id) => view.getSceneObject(id));
  const support = pairSupport(objects, supportPoint(ACTORS.map((id) => spec.objects.find((o) => o.id === id))));
  view.draw(1 + spec.body_interaction.at * view.fps);
  support();
  return objects.map((object) => captureSegments(object));
}
const segmentsOf = (frame) => SEGMENTS.map((_, i) => ({ position: frame.slice(7 * i, 7 * i + 3), quaternion: frame.slice(7 * i + 3, 7 * i + 7) }));
// Centre of mass of one actor in a frame, from the segment masses and centres of body-segments.
function centre(frame, state) {
  const sum = new THREE.Vector3();
  segmentsOf(frame).forEach(({ position, quaternion }, i) => {
    const s = state.segments[i];
    sum.addScaledVector(new THREE.Vector3(...s.box.center).applyQuaternion(new THREE.Quaternion(...quaternion)).add(new THREE.Vector3(...position)), s.mass_kg);
  });
  return sum.divideScalar(state.mass_kg);
}
const within = (metrics) => metrics.max_joint_drift_m < .002 && metrics.max_penetration_m < .005 && metrics.max_floor_m < .005;

test('the track carries the contract the viewer replays', async () => {
  const track = await bake({});
  assert.deepEqual(JSON.parse(JSON.stringify(track)), track, 'plain JSON');
  assert.equal(track.schema, 1);
  assert.deepEqual([track.at, track.tick_hz, track.sample_hz], [1, HZ, 60]);
  assert.deepEqual(track.point, [0, 0, 1.32]);
  assert.deepEqual(track.axis, [1, 0, 0]);
  assert.deepEqual(track.push_profile, { seconds: PUSH_SECONDS, ramp_s: .05, impulse_ns: 35 });
  assert.deepEqual(Object.keys(track.tracks), ACTORS);
  assert.deepEqual(ACTORS.map((id) => track.tracks[id].model), ['male', 'female']);
  const count = Math.ceil((64 / 16 - 1) * 60) + 1;
  for (const id of ACTORS) {
    const { frames } = track.tracks[id];
    assert.equal(frames.length, count);
    for (const frame of frames) {
      assert.equal(frame.length, 119);
      assert.ok(frame.every(Number.isFinite));
      for (let i = 3; i < 119; i += 7) assert.ok(Math.abs(Math.hypot(...frame.slice(i, i + 4)) - 1) < 1e-6);
    }
  }
  assert.equal(track.samples.length, count, 'one sample per frame');
  for (const sample of track.samples) {
    assert.deepEqual(Object.keys(sample), ['phases', 'force_n', 'penetration_m', 'impulse_ns', 'floor_m', 'palm_force_n', 'palm_m']);
    assert.ok(sample.phases.every((phase) => ['support', 'step', 'fall'].includes(phase)));
    assert.ok([sample.force_n, sample.penetration_m, sample.palm_force_n, ...sample.floor_m, ...sample.palm_m].every((x) => x >= 0));
    assert.ok(sample.palm_m.every((depth) => depth <= .004));
  }
  assert.ok(!('cpu_s' in track.metrics), 'no clock in the result');
});

test('before at both actors hold the support pose the viewer rebuilds with pairSupport', async () => {
  const [track, states] = [await bake({}), await supportPose()];
  ACTORS.forEach((id, a) => {
    segmentsOf(track.tracks[id].frames[0]).forEach(({ position, quaternion }, i) => {
      const s = states[a].segments[i];
      assert.ok(Math.hypot(...position.map((x, k) => x - s.position[k])) < 1e-6, `${id} ${s.name} position`);
      const turn = new THREE.Quaternion(...quaternion).invert().multiply(new THREE.Quaternion(...s.quaternion));
      assert.ok(2 * Math.atan2(Math.hypot(turn.x, turn.y, turn.z), Math.abs(turn.w)) < 1e-5, `${id} ${s.name} rotation`);
    });
  });
  assert.deepEqual(track.samples[0], { phases: ['support', 'support'], force_n: 0, penetration_m: 0, impulse_ns: 0,
    floor_m: [0, 0], palm_force_n: 0, palm_m: [0, 0] });
});

test('at rest nothing moves and no load appears', async (t) => {
  const track = await bake({ push: 0, activation: [1, 1] });
  let moved = 0;
  for (const id of ACTORS) {
    const [first, ...rest] = track.tracks[id].frames;
    for (const frame of rest) for (let i = 0; i < 119; i += 7) moved = Math.max(moved, Math.hypot(...[0, 1, 2].map((k) => frame[i + k] - first[i + k])));
  }
  assert.ok(moved < .005, `segments moved up to ${moved} m`);
  assert.equal(track.metrics.peak_force_n, 0);
  assert.deepEqual(track.metrics.reactions, ['support', 'support']);
  track.metrics.energy_j.forEach(({ initial, max }) => assert.ok(max <= initial + .5, 'no energy from nowhere'));
  t.diagnostic(`3 s standing: segments within ${(moved * 1000).toFixed(1)} mm, energy ${track.metrics.energy_j.map((e) => `${e.initial.toFixed(1)}→${e.final.toFixed(1)} J`).join(', ')}`);
});

test('the pushed actor holds, steps or falls, within the tolerances', async (t) => {
  for (const [interaction, reaction] of [
    [{ push: 100 }, 'support'],
    [{ push: 300 }, 'step'],
    [{ push: 450, allow_step: [false, false] }, 'fall'],
  ]) {
    const track = await bake(interaction), { metrics } = track;
    const label = JSON.stringify(interaction);
    assert.deepEqual(metrics.reactions, ['support', reaction], `${label}: A keeps its feet, B ${reaction}`);
    assert.ok(within(metrics), `${label}: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.impulse_ns > 0 && metrics.peak_palm_force_n > 0, 'the push reaches B through the palms');
    assert.equal(track.samples.at(-1).impulse_ns, metrics.impulse_ns, 'the last sample carries the whole impulse');
    const pelvis = track.tracks[ACTORS[1]].frames.at(-1)[1];
    const frames = track.tracks[ACTORS[1]].frames;
    if (reaction === 'fall') {
      assert.equal(track.samples.at(-1).phases[1], 'fall');
      assert.ok(pelvis < .7, 'B is down');
      const declared = track.samples.findIndex((sample) => sample.phases[1] === 'fall');
      assert.ok(frames[declared][1] > .45, 'the fall is declared on the way down, not on the floor');
    } else {
      assert.ok(pelvis > .85, 'B is still standing');
      assert.equal(track.samples.at(-1).phases[1], 'support');
    }
    if (reaction === 'step') {
      assert.ok(metrics.steps[1] >= 1 && track.samples.some((s) => s.phases[1] === 'step'));
      // B faces -X: while stepping, no knee goes further back of the line from hip to ankle than it stands at rest.
      const at = (frame, name) => new THREE.Vector3(...frame.slice(7 * SEGMENTS.findIndex((x) => x.name === name), 7 * SEGMENTS.findIndex((x) => x.name === name) + 3));
      const bend = (frame, side) => {
        const [hip, knee, ankle] = ['thigh', 'shin', 'foot'].map((name) => at(frame, name + side));
        const line = ankle.clone().sub(hip).normalize(), offset = knee.clone().sub(hip);
        return offset.addScaledVector(line, -offset.dot(line)).dot(new THREE.Vector3(-1, 0, 0));
      };
      let flexed = 0;
      track.samples.forEach((sample, k) => {
        if (sample.phases[1] !== 'step') return;
        for (const side of ['L', 'R']) {
          assert.ok(bend(frames[k], side) > bend(frames[0], side) - .003, `knee ${side} bends forward at frame ${k}`);
          flexed = Math.max(flexed, bend(frames[k], side) - bend(frames[0], side));
        }
      });
      assert.ok(flexed > .02, 'the swing knee flexes');
    }
    else assert.equal(metrics.steps[1], 0);
    t.diagnostic(`${label} → ${metrics.reactions.join('/')}, steps ${metrics.steps}, palm peak ${metrics.peak_palm_force_n.toFixed(0)} N, `
      + `impulse A→B ${metrics.impulse_ns.toFixed(1)} N·s, drift ${(metrics.max_joint_drift_m * 1000).toFixed(2)} mm, `
      + `between actors ${(metrics.max_penetration_m * 1000).toFixed(1)} mm, floor ${(metrics.max_floor_m * 1000).toFixed(1)} mm`);
  }
});

test('the interaction is reciprocal: without floor and gravity the push is the only outside impulse', async (t) => {
  const push = 100, track = await bake({ push }, { gravity: 0, floor: false });
  const states = await supportPose(), dt = 1 / 60;
  const momentum = (a) => {
    const frames = track.tracks[ACTORS[a]].frames;
    return centre(frames.at(-1), states[a]).sub(centre(frames.at(-2), states[a])).multiplyScalar(states[a].mass_kg / dt).x;
  };
  const [a, b] = [momentum(0), momentum(1)], total = track.push_profile.impulse_ns;
  assert.ok(Math.abs(a + b - total) < .02 * total, `pair momentum ${a + b} vs push ${total} N·s`);
  // impulse_ns adds the normal impulses only (Rapier JS gives friction without its direction): it may fall short.
  assert.ok(track.metrics.impulse_ns <= b * 1.01 && track.metrics.impulse_ns > .8 * b, `B gained ${b} N·s, palms carried ${track.metrics.impulse_ns}`);
  assert.ok(b > .2 * total, 'B was pushed');
  t.diagnostic(`push ${total} N·s → A ${a.toFixed(2)} + B ${b.toFixed(2)} = ${(a + b).toFixed(2)} N·s; palms A→B ${track.metrics.impulse_ns.toFixed(2)} N·s`);
});

test('the CLI prints the same track twice and refuses a bad scene with a message', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pair-')), file = join(folder, 'scene.json');
  const cli = fileURLToPath(new URL('../scripts/simulate-pair.mjs', import.meta.url));
  const run = promisify(execFile);
  try {
    await writeFile(file, JSON.stringify(scene({ push: 150 })));
    const [first, second] = [await run(process.execPath, [cli, file], { maxBuffer: 1 << 26 }), await run(process.execPath, [cli, file], { maxBuffer: 1 << 26 })];
    assert.equal(first.stdout, second.stdout, 'deterministic');
    assert.deepEqual(JSON.parse(first.stdout).metrics, (await bake({ push: 150 })).metrics, 'the CLI is the module');
    await writeFile(file, JSON.stringify(scene({ push: 9000 })));
    await assert.rejects(run(process.execPath, [cli, file]), (error) => error.code === 1 && /push precisa caber no atrito/.test(error.stderr));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('refuses interactions the pilot does not cover', () => {
  const refuse = (change, message) => {
    const spec = scene();
    change(spec);
    assert.throws(() => readInteraction(spec), message);
  };
  refuse((s) => { delete s.body_interaction; }, /não tem body_interaction/);
  refuse((s) => { s.body_interaction.actors = [ACTORS[0], ACTORS[0]]; }, /dois atores distintos/);
  refuse((s) => { s.objects[1].actor.model = 'universal_female'; }, /manequim original/);
  refuse((s) => { s.objects[0].keyframes = [{ frame: 1, location: [-.36, 0, 0] }]; }, /em pé e parado/);
  refuse((s) => { s.soft_contact = example.soft_contact ?? {}; }, /sem soft_contact ou fall/);
  refuse((s) => { s.body_interaction.at = 4; }, /at maior que zero, antes do fim/);
  refuse((s) => { s.body_interaction.activation = [1, 1.5]; }, /activation precisa/);
  refuse((s) => { s.body_interaction.allow_step = [true]; }, /allow_step precisa/);
  refuse((s) => { s.body_interaction.friction = 0; }, /friction entre/);
  refuse((s) => { s.objects[1].rotation_z = 90; }, /frente a frente ao longo de X/);
  refuse((s) => { s.objects[1].location = [.6, 0, 0]; }, /entre 0,60 e 0,86 m/);
  assert.deepEqual(readInteraction(scene()).point, [0, 0, 1.32]);
  assert.deepEqual(readInteraction(scene({ point: [0, 0, 1.4] })).point, [0, 0, 1.4]);
});
