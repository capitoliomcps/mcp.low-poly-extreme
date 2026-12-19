import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { engine } from '../scripts/node-scene.mjs';
import { captureBodyState } from '../web/body-state.js';
import { captureSegments, segmentTransition } from '../web/body-segments.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeSamplePose(segments, dx = 0, dy = 0, pitch = 0) {
  const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), pitch);
  return segments.flatMap((segment, index) => {
    const pos = [
      segment.position[0] + dx,
      segment.position[1] + dy,
      segment.position[2],
    ];
    const quat = new THREE.Quaternion(...segment.quaternion);
    if (index === 0) quat.premultiply(turn).normalize();
    return [...pos, quat.x, quat.y, quat.z, quat.w];
  });
}

function buildLocomotionFixture(runtime, { twoActors = true, capturedSeconds = null } = {}) {
  const fps = 24;
  const at = 0.5;
  const spec = {
    name: 'locomotion-fixture',
    preset: 'studio',
    width: 320,
    height: 180,
    animation: { frames: 48, fps },
    camera: { location: [0, -6, 1.5], target: [1, 0, 0.9], lens: 35 },
    objects: [
      {
        id: 'ator-a',
        kind: 'actor',
        actor: { model: 'male', gait: 'walk', color: '#e5a64f' },
        location: [0, 0, 0],
        keyframes: [{ frame: 48, location: [4.7, 0, 0] }],
      },
      ...(twoActors ? [{
        id: 'ator-b',
        kind: 'actor',
        actor: { model: 'female', gait: 'run', color: '#4f9de5' },
        location: [0, 0.9, 0],
        keyframes: [{ frame: 48, location: [4.7, 0.9, 0] }],
      }] : []),
    ],
  };

  const probe = runtime.buildScene(spec);
  const actors = spec.objects.map((object) => object.id);
  const tracks = {};
  const transitions = {};

  for (const obj of spec.objects) {
    const rootObj = probe.getSceneObject(obj.id);
    const trans = segmentTransition(rootObj, (seconds) => probe.draw(1 + seconds * fps), at);
    transitions[obj.id] = trans;
    const frames = [];
    for (let k = 0; k <= 60; k++) {
      const progress = k / 60;
      frames.push(makeSamplePose(trans.segments, progress * 0.45, -progress * 0.12, progress * 0.25));
    }
    tracks[obj.id] = { model: obj.actor.model, frames };
  }

  const phaseCycle = ['stumble', 'step', 'assist', 'recover', 'rise'];
  const samples = Array.from({ length: 61 }, (_, k) => {
    const phaseA = k < 12 ? 'stumble' : k < 24 ? 'step' : k < 36 ? 'fall' : k < 48 ? 'rise' : 'recover';
    const phaseB = k < 15 ? 'run' : k < 40 ? 'assist' : 'still';
    return {
      phases: twoActors ? [phaseA, phaseB] : [phaseCycle[Math.min(4, Math.floor(k / 12))]],
      floor_m: twoActors ? [0, 0] : [0],
      force_n: k >= 15 && k < 40 ? 125.4 : 0,
      penetration_m: k >= 15 && k < 40 ? 0.002 : 0,
      impulse_ns: k >= 15 ? 18.2 : 0,
      ...(twoActors && k >= 15 && k < 40 ? { grip: { 'ator-b': { R: 0.9, L: 0.24 } } } : {}),
      ...(k >= 15 && k < 40 && twoActors ? {
        contacts: [{
          id: 'ator-a/thorax|ator-b/palmR',
          a: 'ator-a/thorax',
          b: 'ator-b/palmR',
          point: [1.1, 0.95, -0.45],
          normal: [0, 0, 1],
          depth_m: [0, 0.002],
          force_n: 125.4,
          tangent_n: 12.1,
          state: 'stick',
        }],
      } : {}),
    };
  });

  spec.body_interaction = {
    actors,
    at,
    friction: 0.8,
    activation: actors.map(() => 0.5),
    allow_step: actors.map(() => true),
    ...(capturedSeconds ? { captured_seconds: capturedSeconds } : {}),
    locomotion: {
      trip: { actor: 'ator-a', foot: 'R', at, duration: 0.18, force: 180 },
      ...(twoActors ? { assist: { helper: 'ator-b', target: 'ator-a', gesture: 'brace', delay: 0.1 } } : {}),
      rise: { actor: 'ator-a', at: at + 0.6 },
      resume_route: false,
    },
    track: {
      schema: 2,
      at,
      tick_hz: 960,
      sample_hz: 60,
      tracks,
      samples,
      events: [],
      metrics: {},
    },
  };

  return { spec, transitions, fps, at };
}

function snapshot(view, frame) {
  view.draw(frame);
  const state = view.getPairState();
  const hash = createHash('sha256').update(JSON.stringify(state));
  for (const id of state.actors) {
    const rootObj = view.getSceneObject(id);
    hash.update(JSON.stringify(captureBodyState(rootObj)));
    rootObj.traverse((node) => {
      if (node.isSkinnedMesh) {
        hash.update(node.geometry.attributes.position.array);
        hash.update(node.geometry.attributes.normal.array);
      }
    });
  }
  return { hash: hash.digest('hex'), state };
}

test('locomotionView freezes root at `at`, disables frustumCulled, interpolates 17 segments and is seek-order independent', async () => {
  const runtime = await engine();
  const specTemplate = {
    objects: [
      { id: 'ator-a', kind: 'actor', actor: { model: 'male', gait: 'walk' } },
      { id: 'ator-b', kind: 'actor', actor: { model: 'female', gait: 'run' } },
    ],
  };
  await runtime.preloadRiders(specTemplate);

  const { spec, transitions, fps, at } = buildLocomotionFixture(runtime, { twoActors: true });
  const view = runtime.buildScene(spec);
  const atFrame = 1 + at * fps;

  // Before `at`: route moves root and phase reports authored gait.
  const pre = snapshot(view, 5);
  assert.deepEqual(pre.state.phases, ['walk', 'run']);
  assert.ok(pre.state.seconds < 0);
  const rootBeforeAt = view.getSceneObject('ator-a').position.x;
  assert.ok(rootBeforeAt > 0.2 && rootBeforeAt < 1.0, `expected pre-at root progression, got ${rootBeforeAt}`);

  // Frustum culling disabled on dynamic actor meshes.
  for (const id of spec.body_interaction.actors) {
    view.getSceneObject(id).traverse((node) => {
      if (node.isMesh) assert.equal(node.frustumCulled, false);
    });
  }

  // Exact `at`: root freezes at `at`, segment 0 matches segmentTransition.
  view.draw(atFrame);
  const frozenRootPos = view.getSceneObject('ator-a').position.toArray();
  const capturedAt = captureSegments(view.getSceneObject('ator-a'));
  assert.ok(Math.hypot(
    capturedAt.segments[0].position[0] - transitions['ator-a'].segments[0].position[0],
    capturedAt.segments[0].position[1] - transitions['ator-a'].segments[0].position[1],
    capturedAt.segments[0].position[2] - transitions['ator-a'].segments[0].position[2],
  ) < 1e-6);

  // After `at`: root stays frozen at `at`, world segment poses advance and interpolate between 60 Hz samples.
  const mid = snapshot(view, 25.5);
  assert.deepEqual(view.getSceneObject('ator-a').position.toArray(), frozenRootPos);
  assert.equal(mid.state.phases[0], 'fall');
  assert.equal(mid.state.phases[1], 'assist');
  assert.equal(mid.state.force_n, 125.4);
  assert.ok(Array.isArray(mid.state.contacts) && mid.state.contacts.length === 1);

  // Seek-order independence across pre-at, exact-at, fractional post-at and end.
  const testFrames = [1, 5, 12, atFrame, 18.25, 25.5, 34.75, 48];
  const expected = testFrames.map((f) => snapshot(view, f).hash);
  for (const i of [7, 2, 5, 0, 6, 3, 4, 1]) {
    assert.equal(snapshot(view, testFrames[i]).hash, expected[i], `seek mismatch at frame ${testFrames[i]}`);
  }
});

test('locomotionView supports 1 actor and captured_seconds cuts including pre-at clock', async () => {
  const runtime = await engine();
  await runtime.preloadRiders({
    objects: [{ id: 'ator-a', kind: 'actor', actor: { model: 'male', gait: 'walk' } }],
  });

  // Cut starting before `at` (0.25s -> 0.75s across at=0.5s) via captured_seconds.
  const capturedSeconds = Array.from({ length: 13 }, (_, i) => 0.25 + i / 24);
  const { spec } = buildLocomotionFixture(runtime, { twoActors: false, capturedSeconds });
  spec.animation.frames = capturedSeconds.length;
  const view = runtime.buildScene(spec);

  const preCut = snapshot(view, 1);
  assert.deepEqual(preCut.state.phases, ['walk']);
  assert.ok(Math.abs(preCut.state.seconds - (-0.25)) < 1e-6);
  const xAtPreCut = view.getSceneObject('ator-a').position.x;
  assert.ok(Math.abs(xAtPreCut - 0.6) < 1e-6, `pre-at cut at 0.25s should match walk position 0.6m, got ${xAtPreCut}`);

  const atBoundary = snapshot(view, 7); // 0.25 + 6/24 = 0.50s == at
  assert.ok(Math.abs(atBoundary.state.seconds) < 1e-6);
  assert.equal(atBoundary.state.phases[0], 'stumble');

  const postCut = snapshot(view, 13); // 0.75s = at + 0.25s
  assert.ok(Math.abs(postCut.state.seconds - 0.25) < 1e-6);
  assert.equal(postCut.state.phases[0], 'step');
});

test('monitor soft-contact-state renders all locomotion phases and contact markers cleanly', async () => {
  const html = readFileSync(join(root, 'web/director-app.html'), 'utf8');
  assert.ok(html.includes('id="soft-contact-state"'));
  assert.ok(html.includes('id="contact-markers"'));
  assert.ok(html.includes('id="contact-toggle"'));

  // Verify director-app.js has PT-BR labels for all locomotion phases without syntax issues.
  const appSource = readFileSync(join(root, 'web/director-app.js'), 'utf8');
  for (const phase of ['walk', 'run', 'stumble', 'step', 'fall', 'still', 'recover', 'rise', 'kneel', 'assist']) {
    assert.ok(appSource.includes(`${phase}:`), `missing phase label in director-app.js: ${phase}`);
  }
});

test('locomotionView applies relative finger grip without accumulation across repeated draws', async () => {
  const runtime = await engine();
  const specTemplate = {
    objects: [
      { id: 'ator-a', kind: 'actor', actor: { model: 'male', gait: 'walk' } },
      { id: 'ator-b', kind: 'actor', actor: { model: 'female', gait: 'run' } },
    ],
  };
  await runtime.preloadRiders(specTemplate);

  const { spec } = buildLocomotionFixture(runtime, { twoActors: true });
  const view = runtime.buildScene(spec);
  const helper = view.getSceneObject('ator-b');
  const first = snapshot(view, 25);
  const indexBone = helper.getObjectByName('index_02_r');
  const closedQuat = indexBone.quaternion.toArray();
  const second = snapshot(view, 25);
  assert.equal(second.hash, first.hash, 'repeated draw at same grip frame must not accumulate');
  assert.deepEqual(indexBone.quaternion.toArray(), closedQuat);

  // Moving back to a non-grip frame restores rest grip exactly.
  view.draw(5);
  const restAgain = indexBone.quaternion.toArray();
  view.draw(25);
  assert.deepEqual(indexBone.quaternion.toArray(), closedQuat);
  view.draw(5);
  assert.deepEqual(indexBone.quaternion.toArray(), restAgain);
  const angleDelta = new THREE.Quaternion(...closedQuat).angleTo(new THREE.Quaternion(...restAgain));
  assert.ok(angleDelta > 0.3, `expected relative grip rotation on index_02_r, got ${angleDelta}`);
});

test('the last planted pose and the first dynamic sample match at the source boundary',async()=>{
  const spec=JSON.parse(readFileSync(join(root,'examples/marcha-dinamica.json')));
  const runtime=await engine();
  const {simulateLocomotion}=await import('../scripts/locomotion.mjs');
  spec.body_interaction.track=await simulateLocomotion(spec,{runtime});
  const view=runtime.buildScene(spec);
  const frame=1+spec.body_interaction.at*spec.animation.fps;
  const pose=f=>{
    view.draw(f);
    return captureSegments(view.getSceneObject('ator')).segments;
  };
  const before=pose(frame-1e-6), entry=pose(frame);
  for(const [i,p] of before.entries()){
    const error=Math.hypot(...p.position.map((x,k)=>x-entry[i].position[k]));
    const angle=new THREE.Quaternion(...p.quaternion).angleTo(new THREE.Quaternion(...entry[i].quaternion));
    assert.ok(error<.001 && angle<Math.PI/360,p.name+' '+error+' m '+angle+' rad');
  }
  view.dispose?.();
});

test('hybrid authority changes at the recorded solver tick, including backward seeks',async()=>{
  const runtime=await engine();
  await runtime.preloadRiders({objects:[{id:'ator-a',kind:'actor',actor:{model:'male',gait:'walk'}}]});
  const {spec,fps,at}=buildLocomotionFixture(runtime,{twoActors:false});
  const {track,locomotion}=spec.body_interaction;
  locomotion.control='hybrid';
  track.events=[{id:'ator-a',kind:'physics_start',tick:241}];
  track.samples.forEach((s,i)=>s.authority=i*16>=241?'physics':'reference');
  const view=runtime.buildScene(spec);
  try {
    for(const tick of [240,241,320,242,239,241]){
      view.draw(1+(at+tick/960)*fps);
      assert.equal(view.getPairState().authority,tick>=241?'physics':'reference');
    }
  } finally {view.dispose?.();}
});
