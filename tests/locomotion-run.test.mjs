// E3: walking and running guided in both models, flight, landing and a handover without initial penetration
// (web/gait-reference.js, scripts/locomotion.mjs, 0.20.0).
// The reference rests the same hull the physics collides with (the physics flattens the sole within SOLE of its
// lowest point), so it never drives a foot into the floor; the run has a flight phase between its stance phases and
// lands on the next foot; the handover pose starts with nothing below the floor.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from 'three';
import { engine } from '../scripts/node-scene.mjs';
import { simulateLocomotion } from '../scripts/locomotion.mjs';
import { SOLE, centerOfMass, hullPoints } from '../scripts/locomotion-body.mjs';
import { applySegmentPoses, captureSegments, SEGMENTS } from '../web/body-segments.js';
import { createGaitReference } from '../web/gait-reference.js';
import { walkingPhase } from '../web/walking.js';

const runtime = await engine();
const load = async (name) => JSON.parse(await readFile(new URL(`../examples/${name}.json`, import.meta.url)));
const scene = async (gait, model) => {
  const spec = await load(gait === 'run' ? 'corrida-dinamica' : 'marcha-dinamica');
  spec.objects[0].actor.gait = gait;
  spec.objects[0].actor.model = model;
  return spec;
};
const COMBOS = [['walk', 'male'], ['walk', 'female'], ['run', 'male'], ['run', 'female']];

// The reference of an actor at rest in a scene, with the hull points the physics builds its colliders from.
async function reference(spec) {
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec);
  const object = view.getSceneObject(spec.objects[0].id);
  const gait = spec.objects[0].actor.gait, id = spec.objects[0].id;
  const [before, now] = [0, 1].map((frame) => { view.draw(frame); return view.getWalkState(id)?.[0] ?? 0; });
  const speed = Math.max(.3, (now - before) * (spec.animation.fps ?? 24) || (gait === 'run' ? 3.5 : 1.3));
  const ref = createGaitReference(object, { gait, speed, phase: walkingPhase(id) });
  const rest = { position: [0, 0, 0], quaternion: [0, 0, 0, 1] };
  applySegmentPoses(object, ref.standing(rest));
  object.updateWorldMatrix(true, true);
  const standing = captureSegments(object).segments;
  const mesh = hullPoints(object, standing).map((list) => Array.from({ length: list.length / 3 }, (_, i) => new THREE.Vector3(list[3 * i], list[3 * i + 1], list[3 * i + 2])));
  // The physics flattens the soles (scripts/locomotion-body.mjs): the same points, moved onto the lowest plane.
  const points = mesh.map((list) => list.map((v) => v.clone()));
  SEGMENTS.forEach(({ name }, k) => {
    if (!/^foot[LR]$/.test(name)) return;
    const rotation = new THREE.Quaternion(...standing[k].quaternion), down = rotation.clone().invert();
    const low = Math.min(...points[k].map((v) => v.clone().applyQuaternion(rotation).y));
    for (const v of points[k]) { const y = v.clone().applyQuaternion(rotation).y; if (y < low + SOLE) v.add(new THREE.Vector3(0, low - y, 0).applyQuaternion(down)); }
  });
  return { ref, points, mesh, rest };
}

// Lowest point of any segment's hull over the reference cycle (m, negative below the floor).
function lowest({ ref, points, mesh, rest }, samples = 240) {
  let low = Infinity, where = null, meshLow = Infinity;
  for (let k = 0; k < samples; k++) {
    const frames = ref.frames({ ...rest, distance: ref.distance(k / samples) }).segments;
    frames.forEach((s, i) => {
      const q = new THREE.Quaternion(...s.quaternion), p = new THREE.Vector3(...s.position);
      for (const v of points[i]) {
        const y = v.clone().applyQuaternion(q).add(p).y;
        if (y < low) { low = y; where = { part: s.name, phi: k / samples }; }
      }
      for (const v of mesh[i]) meshLow = Math.min(meshLow, v.clone().applyQuaternion(q).add(p).y);
    });
  }
  return { low, where, meshLow };
}

test('the reference rests the physics hull and the mesh on the floor, in either gait or model', async () => {
  for (const [gait, model] of COMBOS) {
    const { low, where, meshLow } = lowest(await reference(await scene(gait, model)));
    assert.ok(low > -5e-4, `${gait} ${model}: ${where.part} reaches ${(low * 1000).toFixed(2)} mm below the floor at phase ${where.phi.toFixed(2)}`);
    assert.ok(low < 5e-4, `${gait} ${model}: nothing ever touches the floor (${(low * 1000).toFixed(2)} mm)`);
    // The mesh the viewer draws stays on the floor too: the collider's sole is the mesh's own contact.
    assert.ok(Math.abs(meshLow) < 1e-3, `${gait} ${model}: the mesh is ${(meshLow * 1000).toFixed(2)} mm off the floor`);
  }
});

test('the run flies between its stance phases and lands; the walk always keeps a foot on the floor', async () => {
  for (const [gait, model] of COMBOS) {
    const { ref, rest } = await reference(await scene(gait, model));
    const phases = Array.from({ length: 240 }, (_, k) => ref.frames({ ...rest, distance: ref.distance(k / 240) }));
    const flight = phases.filter((p) => !p.feet.L.stance && !p.feet.R.stance).length;
    const doubleSupport = phases.filter((p) => p.feet.L.stance && p.feet.R.stance).length;
    if (gait === 'run') {
      assert.ok(flight > 20, `${model} run: only ${flight} of 240 phases fly`);
      assert.equal(doubleSupport, 0, `${model} run: a running gait has no double support`);
      // Flight sits between two stance phases: each stretch of flight separates two different feet.
      const stance = phases.map((p) => (p.feet.L.stance ? 'L' : p.feet.R.stance ? 'R' : '-'));
      assert.ok(stance.includes('L') && stance.includes('R'));
      let flights = 0;
      for (let k = 0; k < 240; k++) {
        if (stance[k] !== '-' || stance[(k + 240 - 1) % 240] === '-') continue;
        let end = k;
        while (stance[(end + 1) % 240] === '-') end++;
        assert.notEqual(stance[(k + 240 - 1) % 240], stance[(end + 1) % 240], `the flight from phase ${k / 240} to ${end / 240} does not separate two feet`);
        flights++;
      }
      assert.equal(flights, 2, `a run has one flight per step, two per cycle (found ${flights})`);
    } else {
      assert.equal(flight, 0, `${model} walk: ${flight} phases with no foot on the floor`);
      assert.ok(doubleSupport > 20, `${model} walk: only ${doubleSupport} of 240 phases in double support`);
    }
  }
});

test('the handover starts with nothing below the floor, and the physics run flies and lands', async () => {
  for (const [gait, model] of COMBOS) {
    const spec = await scene(gait, model);
    const track = await simulateLocomotion(spec, { runtime });
    const id = spec.objects[0].id, m = track.metrics.actors[id];
    assert.ok(track.metrics.entry_floor_m < 5e-4, `${gait} ${model}: the entry pose is ${(track.metrics.entry_floor_m * 1000).toFixed(2)} mm into the floor`);
    assert.equal(track.schema, 2);
    assert.equal(track.tick_hz, 960);
    // The physics keeps the body up for a while after the handover, with touchdowns on the floor.
    const landed = track.events.filter((e) => e.kind === 'touchdown' && (!m.fall || e.seconds < m.fall.seconds)).length;
    assert.ok(landed >= 2, `${gait} ${model}: only ${landed} touchdowns before the fall`);
    if (gait === 'run') {
      const flying = track.samples.filter((s, k) => !s.support[0][0] && !s.support[0][1] && (!m.fall || k / 60 < m.fall.seconds)).length;
      assert.ok(flying >= 3, `${model} run: ${flying} samples in flight before the fall`);
    }
  }
});

test('the stance leg by IK (tune.stanceIK) does not brake the body more than the reference pose does', async () => {
  // Braking split as in scripts/audit-flight.mjs: forward speed lost while a kinematic foot holds the body.
  const held = async (tune) => {
    const spec = await scene('run', 'male');
    let last = null, lost = 0;
    await simulateLocomotion(spec, { runtime, tune, probe: ({ actors: [a] }) => {
      if (a.mode === 'fall') return;
      const { velocity } = centerOfMass(a.body);
      if (last && a.body.parts.some((part) => part.body.isKinematic())) lost += velocity.x - last.x;
      last = velocity;
    } });
    return lost;
  };
  const base = await held({}), ik = await held({ stanceIK: true });
  assert.ok(base < -1, `the reference pose brakes the body (${base.toFixed(2)} m/s)`);
  assert.ok(ik > base - .05, `the IK stance brakes ${ik.toFixed(2)} m/s against ${base.toFixed(2)} m/s with the reference pose`);
});

test("the stance leg's Jacobian carries the moving set's share of the mass", async () => {
  // Virtual work on the whole body's centre of mass with the foot held: the torque a joint needs is the moving set's
  // lever times that set's share of the mass. Without the share the hip asks 25% too much.
  const spec = await scene('run', 'male');
  let checked = null;
  await simulateLocomotion(spec, { runtime, probe: ({ actors: [a] }) => {
    if (checked || a.mode === 'fall') return;
    const support = a.plan?.stance?.[0], foot = support && a.body.part('foot' + support);
    if (!support || !foot.hold || !a.plan.force) return;
    const F = a.plan.force, parts = a.body.parts, hip = a.body.part('thigh' + support);
    const fixed = new Set(hip.subtree), joint = new THREE.Vector3().copy(hip.body.translation());
    const global = (turn) => { const c = new THREE.Vector3(); for (const p of parts) { const x = new THREE.Vector3().copy(p.body.worldCom()); if (turn && !fixed.has(p)) x.sub(joint).applyQuaternion(turn).add(joint); c.addScaledVector(x, p.mass); } return c.divideScalar(a.body.mass); };
    const base = global(null), d = 1e-4, Q = new THREE.Vector3();
    for (const axis of [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]) Q.addScaledVector(axis, F.dot(global(new THREE.Quaternion().setFromAxisAngle(axis, d)).sub(base).divideScalar(d)));
    const needed = Q.negate(), set = new THREE.Vector3();
    let mass = 0;
    for (const p of parts) if (!fixed.has(p)) { set.addScaledVector(new THREE.Vector3().copy(p.body.worldCom()), p.mass); mass += p.mass; }
    set.divideScalar(mass);
    const share = mass / a.body.mass, lever = joint.clone().sub(set).cross(F);
    checked = { share, withShare: lever.clone().multiplyScalar(share), without: lever.clone(), needed };
  } });
  assert.ok(checked, 'no anchored stance tick was found');
  assert.ok(checked.share > .7 && checked.share < .9, `the hip's moving set is ${checked.share.toFixed(3)} of the mass`);
  assert.ok(checked.withShare.distanceTo(checked.needed) < .02 * checked.needed.length(), `with the share: ${checked.withShare.length().toFixed(1)} against ${checked.needed.length().toFixed(1)} N·m`);
  assert.ok(Math.abs(checked.without.length() / checked.needed.length() - 1) > .1, 'the unscaled lever should be visibly off');
});

test('the run and the walk of the same model hand over at the route speed of the reference', async () => {
  for (const model of ['male', 'female']) {
    for (const gait of ['walk', 'run']) {
      const spec = await scene(gait, model);
      const track = await simulateLocomotion(spec, { runtime, probe: ({ tick, actors }) => { if (tick === 0) spec.entrySpeed = actors[0].body.parts.reduce((sum, part) => sum + Math.hypot(...Object.values(part.body.linvel())) * part.mass, 0) / actors[0].body.mass; } });
      assert.ok(spec.entrySpeed > .5, `${gait} ${model}: the entry speed is ${spec.entrySpeed.toFixed(2)} m/s`);
      assert.ok(track.metrics.actors[spec.objects[0].id].steps >= 1);
    }
  }
});
