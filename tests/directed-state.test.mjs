import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { directedClock, validateDirection } from '../web/directed-state.js';
import { walkingPhase } from '../web/walking.js';

const fixture = JSON.parse(await readFile(new URL('fixtures/ual-stop-24.json', import.meta.url)));
const runtime = await engine();

function scene(model = 'universal_female', id = 'atriz') {
  const spec = structuredClone(fixture);
  spec.objects[0].actor.model = model;
  spec.objects[0].id = id;
  spec.direction = { version: 'direction/1', performances: [{ actor: id, root: 'trajectory' }] };
  spec.cameras = [{ id: 'b', name: 'B', location: [5, -3, 1], target: [0, 0, 1], lens: 50 }];
  return spec;
}

function marked() {
  const spec = scene(), [actor] = spec.objects;
  actor.actor.gait = 'run';
  actor.scale = [1.25, 1.25, 1.25];
  actor.keyframes = [{ frame: 49, location: actor.location, rotation_z: 30 }];
  const target = 'object:atriz';
  const cues = [{ target, at: 0, location: actor.location }, { target, at: 2, location: [2.1, 0, 0] }];
  const event = { id: 'chegada', title: 'Marca', setup_at: 0, at: 2, resolve_at: 3, preparation: 'Corre',
    action: 'Chega', aftermath: 'Espera', participants: [target], cues };
  spec.choreography = { version: 'choreography/1', plan: { events: [event] },
    tracks: [{ target, keys: cues.map(c => ({ frame: 1 + 24 * c.at, location: c.location })) }] };
  spec.direction.performances[0] = { actor: 'atriz', root: 'choreography', event: 'chegada' };
  return spec;
}

async function build(spec) {
  await runtime.preloadRiders(spec);
  return runtime.buildScene(spec);
}

function observe(view, id) {
  const object = view.getSceneObject(id);
  const data = object.children.find(c => c.userData.updateWalk).userData;
  const calls = [], original = data.updateWalk;
  data.updateWalk = (...args) => {
    calls.push({ args, position: object.position.toArray() });
    return original(...args);
  };
  // Catch a second update via the alias used for standing actors.
  data.updateUniversal = data.updateWalk;
  return calls;
}

function matrices(view, id) {
  view.scene.updateMatrixWorld(true);
  const bones = {};
  view.getSceneObject(id).traverse(node => {
    if (node.isBone) bones[node.name] = node.matrixWorld.toArray();
  });
  assert.equal(Object.keys(bones).length, 65);
  return bones;
}

function difference(a, b) {
  let worst = 0;
  for (const [name, elements] of Object.entries(a)) {
    for (let i = 0; i < 16; i++) worst = Math.max(worst, Math.abs(elements[i] - b[name][i]));
  }
  assert.ok(worst <= 1e-6, 'matrix deviation ' + worst);
  return worst;
}

test('one update after the final root, including scale, phase, gait and absolute seconds', async () => {
  const spec = marked(), view = await build(spec), calls = observe(view, 'atriz');
  view.draw(25);
  const pose = matrices(view, 'atriz');
  assert.equal(view.getCameraPose().lens, 32);
  view.draw(25, 'camera:b');
  assert.equal(view.getCameraPose().lens, 50);
  assert.deepEqual(matrices(view, 'atriz'), pose);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [2.4, walkingPhase('atriz'), true, 'run', 1]);
  assert.ok(Math.abs(calls[0].position[0] + .9) < 1e-12);
  assert.equal(view.getDirectedState('atriz').pose.rotation_z, 15);
  assert.deepEqual(view.getWalkState('atriz'), [2.4, true]);
  assert.equal(view.setGroundPath('atriz', { keyframes: [] }), false);
  view.draw(60);
  assert.deepEqual(calls[1].args, [4.8, walkingPhase('atriz'), false, 'run', 59 / 24]);
  spec.objects[0].keyframes = [];
  const stationary = await build(spec), updates = observe(stationary, 'atriz');
  stationary.draw(25);
  assert.deepEqual(updates, calls.slice(0, 1));
});

test('replacing, editing and removing a ground route invalidates the live pose', async () => {
  const spec = scene(), view = await build(spec), calls = observe(view, 'atriz');
  view.draw(25);
  const base = matrices(view, 'atriz');
  const path = { interpolation: 'bezier', keyframes: [{ frame: 1, position: [0, 0] }, { frame: 49, position: [0, 6] }] };
  for (const length of [6, 8]) {
    path.keyframes[1].position[1] = length;
    assert.equal(view.setGroundPath('atriz', path), true);
    assert.equal(view.getDirectedState('atriz'), undefined);
    view.draw(25, 'camera:b');
    view.draw(25);
    assert.deepEqual(view.getRoutePosition('atriz', 25), [0, length / 2]);
    assert.equal(calls.at(-1).args[0], length / 2);
    assert.notDeepEqual(matrices(view, 'atriz').pelvis, base.pelvis);
  }
  assert.notEqual(calls[1].args[0], calls[2].args[0]);
  view.setGroundPath('atriz', null);
  view.draw(25);
  assert.equal(calls.length, 4);
  difference(matrices(view, 'atriz'), base);
});

test('65 world matrices repeat across absolute seeks, freeze and both view orders', async t => {
  for (const model of ['universal_pro', 'universal_female']) for (const id of ['ator', 'atriz']) {
    const spec = scene(model, id);
    const forward = await build(spec), seek = await build(spec), reverse = await build(spec);
    const paused = structuredClone(spec);
    paused.animation.speed_windows = [{ start: 1.5, end: 2.5, rate: 0 }];
    const freeze = await build(paused);
    const calls = observe(freeze, id), viewCalls = observe(reverse, id);
    const reference = new Map(), worst = {};
    function compare(scenario, view, q) {
      const delta = difference(reference.get(q), matrices(view, id));
      worst[scenario] = Math.max(worst[scenario] ?? 0, delta);
    }
    for (let q = 1; q <= 192; q++) {
      forward.draw(q, 'camera');
      reference.set(q, matrices(forward, id));
      forward.draw(q, 'camera:b');
      compare('forwardAB', forward, q);
    }
    for (let i = 0; i < 192; i++) {
      const q = 1 + (i * 73 + 36) % 192;
      seek.draw(q);
      compare('direct', seek, q);
      seek.draw(q);
      compare('repeat', seek, q);
      seek.draw(q > 96 ? 17 : 136);
      seek.draw(q);
      compare('return', seek, q);
      reverse.draw(q, 'camera:b');
      compare('firstB', reverse, q);
      reverse.draw(q, 'camera');
      compare('reverseBA', reverse, q);
    }
    assert.equal(viewCalls.length, 192);
    for (let q = 37; q <= 61; q++) {
      freeze.draw(q, q % 2 ? 'camera:b' : 'camera');
      assert.equal(freeze.getCameraPose().source_frame, 37);
      compare('freeze', freeze, 37);
    }
    assert.equal(calls.length, 1);
    t.diagnostic(JSON.stringify({ model, id, frames: 192, freeze: [37, 61], bones: 65, elements: 16, tolerance: 1e-6, worst }));
  }
});

test('free local clock follows global source, reverse is applied once, linked actors share S', async () => {
  const spec = scene();
  spec.animation.speed_windows = [{ start: .5, end: 1.5, rate: .5 }];
  spec.animation.editorial_reverse = { start_frame: 25, end_frame: 49 };
  spec.object_speed_windows = { atriz: [{ start: .5, end: 1.5, rate: 2 }] };
  const view = await build(spec), calls = observe(view, 'atriz');
  const clock = directedClock(spec, 25, 'atriz');
  assert.deepEqual(clock, { authoredFrame: 49, sourceFrame: 37, localFrame: 61, seconds: 2.5 });
  view.draw(clock.authoredFrame);
  assert.equal(view.getCameraPose().source_frame, 37);
  assert.equal(calls[0].args[4], 2.5);
  assert.equal(calls[0].args[0], 3.25);
  spec.objects.push(scene('universal_pro', 'ator').objects[0]);
  spec.direction.performances.push({ actor: 'ator', root: 'trajectory' });
  spec.direction.pairs = [['ator', 'atriz']];
  assert.throws(() => validateDirection(spec), /dupla ator,atriz .*Q193/);
  delete spec.object_speed_windows;
  const pair = await build(spec);
  const traces = ['ator', 'atriz'].map(id => observe(pair, id));
  pair.draw(49);
  pair.draw(49, 'camera:b');
  for (const trace of traces) {
    assert.equal(trace.length, 1);
    assert.equal(trace[0].args[4], 1.5);
  }
});

test('refuse unsupported data, stale tracks, contradictory writers, frozen cues and protected reverse', () => {
  const invalid = (change, pattern) => {
    const spec = marked();
    change(spec);
    assert.throws(() => runtime.buildScene(spec), pattern);
  };
  invalid(s => s.direction.coverage = [], /direction\/1/);
  invalid(s => s.direction.version = 'direction/2', /direction\/1/);
  invalid(s => s.direction.performances[0].clip = 'Idle_Loop', /Atuação/);
  invalid(s => s.objects[0].keyframes = fixture.objects[0].keyframes, /Raiz dupla atriz chegada .*Q193/);
  invalid(s => s.direction.performances.push(s.direction.performances[0]), /Raiz dupla atriz .*Q193/);
  invalid(s => s.choreography.tracks[0].keys[1].frame++, /desatualizada atriz.location/);
  invalid(s => s.animation.editorial_reverse = { start_frame: 20, end_frame: 30 }, /Reverso protegido chegada atriz .*Q20, Q31/);
  invalid(s => s.animation.speed_windows = [{ start: 0, end: 2, rate: 0 }], /chegada, chegada .*atriz.location .*0, 2.*fonte Q1/);
  invalid(s => s.animation.speed_windows = [{ start: 1, end: 2, rate: -1 }], /Velocidade/);
});

test('a camera path edit and a local hold leave the body on the same gait sample', async () => {
  const spec = scene();
  spec.object_speed_windows = { atriz: [{ start: 1, end: 2, rate: 0 }] };
  const view = await build(spec), calls = observe(view, 'atriz');
  view.draw(25, 'camera:b');
  const before = matrices(view, 'atriz');
  const b = view.getCameraPose();
  assert.equal(view.setGroundPath('camera:b', { keyframes: [
    { frame: 1, position: [0, -3] }, { frame: 49, position: [2, -3] },
  ] }), true);
  view.draw(25, 'camera:b');
  assert.notDeepEqual(view.getCameraPose().location, b.location);
  assert.equal(calls.length, 1);
  view.draw(49, 'camera:b');
  assert.equal(view.getCameraPose().source_frame, 49);
  assert.equal(view.getDirectedState('atriz').localFrame, 25);
  assert.equal(difference(matrices(view, 'atriz'), before), 0);
  view.draw(50);
  assert.equal(view.getDirectedState('atriz').localFrame, 26);
  assert.notDeepEqual(matrices(view, 'atriz'), before);
});

test('direction refuses the active studio car pair before a bake, not an inactive preference', async () => {
  const { hasImpactParticipants } = await import('../scripts/simulate-impacts.mjs');
  const spec = scene();
  spec.vehicle_impact_response = true;
  spec.objects.push({ id: 'azul', kind: 'car', keyframes: [{ frame: 49, location: [5, 0, 0] }] },
    { id: 'ambar', kind: 'car', location: [5, 0, 0] });
  assert.equal(hasImpactParticipants(spec), false);
  assert.doesNotThrow(() => validateDirection(spec));
  spec.ground_paths = { ambar: { keyframes: [{ frame: 1, position: [5, 0] }, { frame: 49, position: [0, 0] }] } };
  assert.equal(hasImpactParticipants(spec), true);
  assert.throws(() => runtime.buildScene(spec), /impactos simulados/);
  for (const change of [{ vehicle_impact_response: false }, { preset: 'urban_street' },
    { choreography: { version: 'choreography/1', plan: {}, tracks: [] } }]) {
    const control = { ...spec, ...change };
    assert.equal(hasImpactParticipants(control), false);
    assert.doesNotThrow(() => validateDirection(control));
  }
  assert.doesNotThrow(() => validateDirection({ ...spec, world_rule_overrides: { vehicle_impact_response: false } }));
  assert.throws(() => validateDirection({ ...spec, vehicle_impact_response: false, world_profile: 'realistic' }),
    /impactos simulados/);
});
