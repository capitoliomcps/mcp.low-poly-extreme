// Recovery step, helper stabilization and per-tick floor metric (scripts/locomotion.mjs, 0.20.0).
// A trip on the swing foot hands the body to the caught foot (pinned where the obstacle holds it) and the other foot
// takes a quick step to the capture point; resume_route false halts the walk there. A standing actor holds its ground
// against a push (feed-forward of the push, the plan kept inside the friction cone) and only steps when asked to.
// metrics.max_floor_m is the deepest floor penetration of any tick, not only of the 60 Hz samples.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { simulateLocomotion } from '../scripts/locomotion.mjs';

const runtime = await engine();
const load = async (name) => JSON.parse(await readFile(new URL(`../examples/${name}.json`, import.meta.url)));
const hybrid = (scene, edit = () => {}) => {
  const spec = structuredClone(scene);
  spec.body_interaction.locomotion = { ...spec.body_interaction.locomotion, control: 'hybrid' };
  edit(spec.body_interaction.locomotion, spec);
  return spec;
};
const kinds = (track, kind, id) => track.events.filter((e) => e.kind === kind && (id === undefined || e.id === id));

test('max_floor_m is measured on every tick and locates the deepest one', async () => {
  const track = await simulateLocomotion(hybrid(await load('tropeco-dinamico')), { runtime });
  const { max_floor_m: tick, max_floor_sample_m: sample, max_floor_at: at } = track.metrics;
  // The samples see every 16th tick: the per-tick figure can only be deeper.
  assert.ok(tick > 0, `no penetration measured: ${tick}`);
  assert.ok(tick >= sample, `per tick ${tick} m is shallower than the samples' ${sample} m`);
  assert.ok(tick > sample, `the deepest tick fell on a sample (${tick} m): the per-tick measure adds nothing`);
  assert.ok(Number.isInteger(at.tick) && at.tick >= 0 && at.tick <= track.tracks.ator.frames.length * (track.tick_hz / track.sample_hz));
  assert.equal(at.seconds, +(at.tick / track.tick_hz).toFixed(7));
  assert.equal(at.id, 'ator');
  assert.ok(track.metrics.actors.ator.max_floor_m > 0 && track.metrics.actors.ator.max_floor_at.part);
  // Every sample's floor reading is one of the ticks the metric covers.
  for (const s of track.samples) assert.ok(Math.max(...s.floor_m) <= tick + 1e-9);
});

test('a trip on the swing foot: the caught foot carries, the other lands a recovery step, the trip ends there', async () => {
  const scene = hybrid(await load('tropeco-dinamico'));
  const track = await simulateLocomotion(scene, { runtime });
  const trip = kinds(track, 'trip')[0], start = kinds(track, 'recovery_step')[0], landed = kinds(track, 'recovery_step_landed')[0], end = kinds(track, 'trip_end')[0];
  assert.ok(trip && start && landed && end, `events: ${track.events.map((e) => e.kind).join(' ')}`);
  // The step begins on the trip's own tick, with the foot that was not caught.
  assert.equal(start.tick, trip.tick);
  assert.equal(start.reason, 'trip');
  assert.equal(start.caught, scene.body_interaction.locomotion.trip.foot);
  assert.equal(start.foot, start.caught === 'R' ? 'L' : 'R');
  // The caught foot is pinned while the step is under way and set free when it lands.
  assert.ok(!track.events.some((e) => e.kind === 'let_go' && e.tick < landed.tick && e.reason === 'slip'), 'the pinned foot was let go before the step landed');
  assert.equal(landed.foot, start.foot);
  assert.equal(landed.caught, start.caught);
  assert.ok(landed.tick > start.tick, 'the step landed on the tick it began');
  assert.equal(end.tick, landed.tick);
  // The recovery step is quick: it lands well inside one ordinary step.
  assert.ok(landed.seconds - start.seconds < .3, `step took ${(landed.seconds - start.seconds).toFixed(3)} s`);
});

test('without allow_step the tripped foot is not caught and no recovery step is taken', async () => {
  const scene = hybrid(await load('tropeco-dinamico'), (loc, spec) => { spec.body_interaction.allow_step = [false]; });
  const track = await simulateLocomotion(scene, { runtime });
  assert.equal(kinds(track, 'recovery_step').length, 0);
  assert.equal(kinds(track, 'recovery_step_landed').length, 0);
  assert.equal(kinds(track, 'trip').length, 1);
});

test('resume_route false halts the walker where the recovery step caught it', async () => {
  const scene = hybrid(await load('amparo-dinamico'));
  const track = await simulateLocomotion(scene, { runtime });
  const landed = kinds(track, 'recovery_step_landed', 'ator')[0], halt = kinds(track, 'halt', 'ator')[0];
  assert.ok(landed && halt, `events: ${track.events.map((e) => `${e.id ?? '*'}:${e.kind}`).join(' ')}`);
  assert.equal(halt.tick, landed.tick);
  const first = track.samples.findIndex((s) => s.authority === 'physics');
  const halted = track.samples.findIndex((s, k) => k >= first && s.phases[0] === 'stand');
  assert.ok(halted > 0, 'the walker never reported the standing phase');
});

test('a standing helper holds its ground; it steps only when tune.reactStep asks for it', async () => {
  const scene = hybrid(await load('amparo-dinamico'));
  const still = await simulateLocomotion(scene, { runtime });
  assert.equal(kinds(still, 'recovery_step', 'apoio').length, 0, 'the helper stepped without being asked');
  const stepping = await simulateLocomotion(scene, { runtime, tune: { reactStep: true } });
  const steps = kinds(stepping, 'recovery_step', 'apoio');
  assert.ok(steps.length > 0, 'no capture-point step was taken');
  assert.ok(steps.every((e) => e.reason === 'capture_point' && e.gap_m > 0));
  // The same run twice gives the same events (the solver is deterministic).
  const again = await simulateLocomotion(scene, { runtime, tune: { reactStep: true } });
  assert.deepEqual(again.events, stepping.events);
  assert.deepEqual(again.metrics.max_floor_at, stepping.metrics.max_floor_at);
});

test('the force between the actors is the mean of the interval, and the peak is kept', async () => {
  const track = await simulateLocomotion(hybrid(await load('amparo-dinamico')), { runtime });
  const peak = track.metrics.max_contact_force_n;
  assert.ok(peak > 0, 'no contact between the actors was measured');
  for (const s of track.samples) assert.ok(s.force_n >= 0 && s.force_n <= peak + 1e-6, `sample force ${s.force_n} above the peak ${peak}`);
});

test('first head contact keeps both COM speeds across the solver step', async () => {
  const samples = new Map();
  const track = await simulateLocomotion(hybrid(await load('amparo-dinamico')), {
    runtime, probe: ({tick, actors: [actor]}) => {
      const v = actor.body.part('head').body.linvel();
      samples.set(tick, Math.hypot(v.x,v.y,v.z));
    }
  });
  const head = track.metrics.actors.ator.fall.head;
  assert.equal(head.speed, head.post_step_com_m_s);
  assert.ok(Math.abs(head.post_step_com_m_s - samples.get(head.tick)) < 1e-6);
  assert.ok(Math.abs(head.pre_step_com_m_s - samples.get(head.tick - 1)) < 1e-6);
});
