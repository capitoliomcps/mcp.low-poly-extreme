// 0.19.2 regressions of the multicontact pair engine (scripts/pair-physics.mjs, scripts/pair-contacts.mjs):
// - letting go in examples/apoio-multiplo.json left each forearm pressed into its own hip and thigh for the rest of the
//   take (24 to 44 N each, 135 N in all, at 4.6 mm of pad), because their hulls overlap there by 7 to 37 mm while the
//   meshes do not touch;
// - on tick 0 the bodies had no mass yet (Rapier applies additional mass properties at the next step): the pads saw
//   infinite inverse masses (stability k_dt2_m null in the track) and the initial energy was taken at the segment
//   origins instead of the centres of mass.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import R from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { engine } from '../scripts/node-scene.mjs';
import { createContacts } from '../scripts/pair-contacts.mjs';
import { LET_GO_SECONDS, readInteraction, simulatePair } from '../scripts/pair-physics.mjs';
import { SEGMENTS, captureSegments } from '../web/body-segments.js';
import { pairSupport } from '../web/pair-support.js';

const apoio = JSON.parse(await readFile(new URL('../examples/apoio-multiplo.json', import.meta.url)));
const palmas = JSON.parse(await readFile(new URL('../examples/contato-palmas.json', import.meta.url)));
delete palmas.soft_contact;
// contato-palmas with the 'palms' gesture: the left arms never support, they hold the standing pose from the start.
const palms = { ...palmas, animation: { fps: 16, frames: 65 }, body_interaction: { actors: ['body-kun', 'body-chan'], at: 1,
  activation: [1, .5], allow_step: [false, true], push: 100, friction: .8, multicontact: { gesture: 'palms' } } };
const runtime = await engine();
const bakes = new Map();
const bake = (scene) => {
  if (!bakes.has(scene)) bakes.set(scene, simulatePair(scene, { runtime }));
  return bakes.get(scene);
};
const self = (contact) => contact.a.split('/')[0] === contact.b.split('/')[0];

test('letting go leaves no self contact pressed into the hips, and the support contacts stay', async () => {
  const track = await bake(apoio);
  const release = track.events.find((event) => event.kind === 'gesture_release');
  assert.equal(release?.tick, Math.round((2.5 - track.at) * track.tick_hz));
  const at = release.tick / (track.tick_hz / track.sample_hz);
  // The two palm pairs carry the support before the actors let go.
  for (const id of ['body-kun/palmL|body-chan/palmR', 'body-kun/palmR|body-chan/palmL']) {
    assert.ok(track.events.some((event) => event.id === id && event.kind === 'touch' && event.tick < release.tick), id);
    const peak = Math.max(...track.samples.slice(0, at).flatMap((sample) => (sample.contacts ?? []).filter((c) => c.id === id).map((c) => c.force_n)));
    assert.ok(peak > 10, `${id} carries ${peak} N`);
  }
  // Settled (a quarter second after the arms reach the standing pose), nothing presses: 0.19.1 held 135 N at 4.6 mm.
  const settled = track.samples.slice(at + Math.round((LET_GO_SECONDS + .25) * track.sample_hz));
  const load = Math.max(...settled.map((sample) => (sample.contacts ?? []).filter(self).reduce((sum, c) => sum + c.force_n, 0)));
  const depth = Math.max(0, ...settled.flatMap((sample) => (sample.contacts ?? []).filter(self).flatMap((c) => c.depth_m)));
  assert.ok(load < 5, `self contacts settle at ${load} N`);
  assert.ok(depth < .001, `self pads settle at ${depth} m`);
  const { standing } = track.metrics.contacts;
  assert.ok(standing.pairs > 0 && standing.rapier_excluded <= standing.pairs);
  assert.ok(Number.isFinite(track.metrics.contacts.stability.k_dt2_m));
  assert.equal(track.metrics.contacts.cone_excess, 0);
});

// Potential energy of the first frame at the segments' centres of mass (the actors start at rest).
async function potential(scene, track) {
  const config = readInteraction(scene), spec = structuredClone(scene);
  delete spec.body_interaction;
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec, new Set(config.actors));
  const objects = config.actors.map((id) => view.getSceneObject(id));
  const support = pairSupport(objects, config.point, config.multicontact?.gesture);
  view.draw(1 + config.at * view.fps);
  support();
  return objects.map((object, a) => {
    const frame = track.tracks[config.actors[a]].frames[0], { segments } = captureSegments(object);
    return SEGMENTS.reduce((sum, _, i) => sum + segments[i].mass_kg * 9.81 * new THREE.Vector3(...segments[i].box.center)
      .applyQuaternion(new THREE.Quaternion(...frame.slice(7 * i + 3, 7 * i + 7))).add(new THREE.Vector3(...frame.slice(7 * i, 7 * i + 3))).y, 0);
  });
}

test('the bodies have their mass on tick 0', async () => {
  for (const scene of [apoio, palms]) {
    const track = await bake(scene);
    // 0.19.1: 4.3 and 21.0 J off in apoio-multiplo, 6.8 and 23.7 J in palms.
    const expected = await potential(scene, track);
    track.metrics.energy_j.forEach(({ initial }, a) => assert.ok(Math.abs(initial - expected[a]) < 1e-3, `actor ${a}: ${initial} J, ${expected[a]} J at rest`));
    const { stability } = track.metrics.contacts;
    assert.ok(stability.k_dt2_m > 0 && stability.k_dt2_m < .1 && stability.c_dt_m > 0 && stability.c_dt_m < 1, JSON.stringify(stability));
  }
  // The arms that never support hold the standing pose: no self pair of theirs presses past it.
  const track = await bake(palms);
  const load = Math.max(...track.samples.map((sample) => (sample.contacts ?? []).filter(self).reduce((sum, c) => sum + c.force_n, 0)));
  assert.ok(load < 5, `self contacts of the resting arms reach ${load} N`);
});

test('an arm in its standing pose still collides past its overlap there; other pairs are untouched', async () => {
  await R.init();
  const world = new R.World({ x: 0, y: 0, z: 0 }), dt = 1 / 960, radius = .05;
  try {
    // One actor: the right forearm against the right thigh (an arm pair), the left foot against the right shin (not).
    const names = [['forearmR', 'forearm', .006], ['thighR', 'thigh', 0], ['footL', 'foot', .005], ['shinR', 'shin', 0]];
    const parts = names.map(([name, kind, pad], i) => {
      const body = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(i * .5, 0, 0));
      world.createCollider(R.ColliderDesc.ball(radius - pad).setMass(1), body);
      return { name, kind, body, shape: new R.Ball(radius), sphere: { center: new THREE.Vector3(), radius } };
    });
    // Standing pose: forearm 8 mm into the thigh (its 6 mm core 2 mm in), foot 3 mm into the shin. Now apart.
    const place = (x) => ({ position: [x, 0, 0], quaternion: [0, 0, 0, 1] });
    const rest = [[place(2 * radius - .008), place(0), place(1 + 2 * radius - .003), place(1)]];
    const excluded = new Set(), key = (p, q) => [p.handle, q.handle].sort((u, v) => u - v).join(':');
    const layer = createContacts({ actors: [{ id: 'a', parts }], dt, excluded, key, colliderOf: (part) => part.body.collider(0), rest,
      settings: { stiffness: [2400, 2400], damping: .5, static_friction: .8, dynamic_friction: .55 } });
    const move = (part, x) => part.body.setTranslation({ x, y: 0, z: 0 }, true);
    const solve = (tick) => { layer.solve(tick * dt); return Object.fromEntries(layer.sample().map((c) => [c.id, c])); };
    const [forearm, thigh, foot, shin] = parts;
    move(thigh, 0); move(shin, 1);
    move(forearm, 2 * radius - .004); move(foot, 1 + 2 * radius - .003);
    // While the arm supports, its contacts are measured from the surfaces: 4 mm press.
    let now = solve(1);
    assert.ok(now['a/forearmR|a/thighR']?.force_n > 0 && now['a/footL|a/shinR']?.force_n > 0);
    // Holding the standing pose, the 4 mm are within its 8 mm overlap there: no force. Rapier leaves the cores out.
    layer.rest(0, 'R');
    solve(2);
    now = solve(3);
    assert.equal(now['a/forearmR|a/thighR'], undefined);
    assert.ok(excluded.has(key(forearm.body.collider(0), thigh.body.collider(0))));
    assert.ok(now['a/footL|a/shinR'].force_n > 0, 'a leg pair keeps its contact');
    assert.ok(!excluded.has(key(foot.body.collider(0), shin.body.collider(0))));
    // Pressed 3 mm past the standing overlap, the arm collides again with 3 mm of forearm pad.
    move(forearm, 2 * radius - .011);
    now = solve(4);
    assert.ok(Math.abs(now['a/forearmR|a/thighR'].depth_m[0] - .003) < 1e-6 && now['a/forearmR|a/thighR'].force_n > 0);
    assert.deepEqual(layer.report().standing, { pairs: 1, rapier_excluded: 1, max_baseline_m: .008 });
    layer.dispose();
  } finally {
    world.free();
  }
});

test('a fall after release respects the shifted arm stops', async () => {
  for (const [release, weak] of [[1.45, false], [2.5, false], [2.5, true]]) {
    const scene = structuredClone(apoio);
    const pair = scene.body_interaction;
    if (weak) pair.activation = [.2, .1];
    pair.push = 450;
    pair.allow_step = [false, false];
    Object.assign(pair.multicontact, { gesture: 'palms', release });
    const { metrics } = await bake(scene);
    assert.deepEqual(metrics.reactions, [weak ? 'fall' : 'support', 'fall']);
    assert.ok(metrics.max_joint_drift_m < .002);
    // Without the stop or core reactivation, the arm can exceed the cap by 50 mm.
    const excess = metrics.contacts.max_standing_overrun_m;
    assert.ok(excess >= 0 && excess < .005, 'standing stop overrun ' + excess);
  }
});

test('withdrawing hands never creates a second push after unloaded support', async () => {
  for (const gesture of ['brace', 'palms']) {
    const scene = structuredClone(apoio);
    scene.body_interaction.multicontact.gesture = gesture;
    const track = await bake(scene);
    const first = Math.round((scene.body_interaction.multicontact.release - track.at) * track.sample_hz);
    const loads = track.samples.map(s => s.palm_force_n);
    assert.ok(Math.max(...loads.slice(0, first)) > 10, gesture);
    assert.equal(loads[first], 0);
    assert.equal(Math.max(...loads.slice(first + 1)), 0, gesture);
  }
});
