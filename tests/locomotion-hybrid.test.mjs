// Hybrid locomotion (locomotion.control 'hybrid', scripts/locomotion.mjs): the reference drives every actor until the
// first command or contact, then physics carries on from the reference's pose and velocities at that instant.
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
// Largest displacement of any segment origin between two frames (m).
const move = (a, b) => Math.max(...Array.from({ length: 17 }, (_, i) => Math.hypot(a[7 * i] - b[7 * i], a[7 * i + 1] - b[7 * i + 1], a[7 * i + 2] - b[7 * i + 2])));

test('without a command or a contact the reference drives to the end', async () => {
  const walk = await load('marcha-dinamica');
  walk.body_interaction.locomotion ??= {};
  const track = await simulateLocomotion(hybrid(walk), { runtime });
  assert.equal(track.schema, 2);
  assert.ok(track.samples.every((s) => s.authority === 'reference'));
  assert.equal(track.events.filter((e) => e.kind === 'physics_start').length, 0);
  assert.equal(track.metrics.hybrid.physics_start, null);
  const { frames } = track.tracks.ator;
  assert.equal(frames.length, track.samples.length);
  assert.ok(frames.every((f) => f.length === 119));
  // The pelvis keeps the route's pace: forward every sample, never a jump.
  for (let k = 1; k < frames.length; k++) assert.ok(frames[k][0] > frames[k - 1][0] && move(frames[k - 1], frames[k]) < .1, `sample ${k}`);
  assert.equal(track.metrics.actors.ator.fell, false);
});

test('a trip hands both actors to physics on its tick, without a jump and before the first force', async () => {
  const scene = hybrid(await load('amparo-dinamico'));
  const track = await simulateLocomotion(scene, { runtime });
  const { at } = scene.body_interaction, trip = scene.body_interaction.locomotion.trip;
  const start = track.events.find((e) => e.kind === 'physics_start');
  assert.equal(start.reason, 'trip');
  assert.equal(start.tick, Math.round((trip.at - at) * track.tick_hz));
  // Chronology: the handover comes first, then the trip's force, then the helper's reach.
  const order = track.events.filter((e) => ['physics_start', 'trip', 'reach'].includes(e.kind)).map((e) => e.kind);
  assert.deepEqual(order, ['physics_start', 'trip', 'reach']);
  assert.equal(track.events.find((e) => e.kind === 'trip').tick, start.tick);
  // Authority switches at the sample of the handover, for both actors at once.
  const first = track.samples.findIndex((s) => s.authority === 'physics');
  assert.equal(first, Math.ceil(start.tick / (track.tick_hz / track.sample_hz)));
  assert.ok(track.samples.slice(0, first).every((s) => s.authority === 'reference'));
  assert.ok(track.samples.slice(first).every((s) => s.authority === 'physics'));
  // Continuity: the step across the handover is no larger than the steps around it (the partner is not frozen).
  for (const [id, { frames }] of Object.entries(track.tracks)) {
    const before = move(frames[first - 2], frames[first - 1]), across = move(frames[first - 1], frames[first]);
    assert.ok(across <= Math.max(.005, 1.5 * before), `${id}: ${across} m across the handover, ${before} m before`);
  }
});

test('actors coming close hand over to physics before they touch', async () => {
  const scene = hybrid(await load('amparo-dinamico'), (loc) => { delete loc.trip; delete loc.assist; });
  const track = await simulateLocomotion(scene, { runtime });
  const start = track.events.find((e) => e.kind === 'physics_start');
  assert.equal(start?.reason, 'contact');
  assert.ok(start.gap_m >= 0 && start.gap_m < .04, `gap ${start.gap_m} m`);
  assert.equal(track.events.filter((e) => e.kind === 'physics_start').length, 1);
});

test('tune.control forces physics from `at` for comparison', async () => {
  const scene = hybrid(await load('amparo-dinamico'));
  const track = await simulateLocomotion(scene, { runtime, tune: { control: 'pd' } });
  assert.ok(track.samples.every((s) => s.authority === undefined));
  assert.equal(track.events.filter((e) => e.kind === 'physics_start').length, 0);
  assert.equal(track.metrics.hybrid, undefined);
});

test('anchor coverage distinguishes reference, free feet and planted feet at solver rate', async () => {
  const spec = await load('marcha-dinamica');
  const ref = await simulateLocomotion(hybrid(spec), { runtime });
  const guided = ref.metrics.actors.ator;
  assert.equal(guided.anchored_reaction.physics_ticks, 0);
  assert.ok(guided.worst_reference_slip_m > 0 && guided.worst_reference_slip_m <= .005);
  assert.equal(guided.worst_stance_slip_m, guided.worst_reference_slip_m);
  for (const anchor of [false, true]) {
    let steps = 0, held = 0;
    const track = await simulateLocomotion(spec, { runtime, anchor, tune: { control: 'pd' },
      probe: ({ actors: [actor] }) => {
        steps++;
        if (actor.body.parts.some(p => p.kind === 'foot' && p.body.isKinematic())) held++;
      } });
    const stats = track.metrics.actors.ator.anchored_reaction;
    assert.ok(steps > 0);
    assert.equal(track.metrics.actors.ator.worst_stance_slip_m, track.metrics.actors.ator.worst_contact_slip_m);
    assert.equal(stats.physics_ticks, steps);
    assert.equal(stats.floor_ticks, held);
    assert.equal(stats.obstacle_ticks, 0);
    assert.equal(held > 0, anchor);
    assert.equal(stats.floor_episodes.L + stats.floor_episodes.R > 0, anchor);
  }
});
