import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import * as THREE from 'three';
import { capture } from '../scripts/capture-continuity.mjs';
import { engine } from '../scripts/node-scene.mjs';
import { captureBodyState } from '../web/body-state.js';
import { segmentTransition } from '../web/body-segments.js';

function makeSamplePose(segments, dx = 0, dy = 0, pitch = 0) {
  const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), pitch);
  return segments.flatMap((segment, index) => {
    const pos = [segment.position[0] + dx, segment.position[1] + dy, segment.position[2]];
    const quat = new THREE.Quaternion(...segment.quaternion);
    if (index === 0) quat.premultiply(turn).normalize();
    return [...pos, quat.x, quat.y, quat.z, quat.w];
  });
}

function buildTwoActorSchema2Spec(runtime) {
  const fps = 25;
  const frames = 101;
  const at = 1.0;
  const spec = {
    name: 'locomotion-continuity',
    preset: 'studio',
    width: 320,
    height: 180,
    animation: {
      fps,
      frames,
      speed_windows: [
        { start: 0.4, end: 0.8, rate: 0.5 },
        { start: 1.2, end: 1.6, rate: 0.0 },
      ],
      editorial_reverse: { start_frame: 26, end_frame: 51 },
    },
    camera: { location: [0, -6.5, 1.5], target: [1.5, 0, 0.95], lens: 35 },
    objects: [
      {
        id: 'ator-a',
        kind: 'actor',
        actor: { model: 'male', gait: 'walk', color: '#e5a64f' },
        location: [-1.5, 0, 0],
        keyframes: [{ frame: 101, location: [4.5, 0, 0] }],
      },
      {
        id: 'ator-b',
        kind: 'actor',
        actor: { model: 'female', gait: 'run', color: '#4f9de5' },
        location: [-1.5, 0.9, 0],
        keyframes: [{ frame: 101, location: [4.5, 0.9, 0] }],
      },
    ],
  };

  const probe = runtime.buildScene(spec);
  const tracks = {};
  for (const obj of spec.objects) {
    const rootObj = probe.getSceneObject(obj.id);
    const trans = segmentTransition(rootObj, (seconds) => probe.draw(1 + seconds * fps), at);
    const poses = [];
    const totalSamples = Math.ceil(((frames - 1) / fps - at) * 60) + 1;
    for (let k = 0; k < totalSamples; k++) {
      const p = k / Math.max(1, totalSamples - 1);
      poses.push(makeSamplePose(trans.segments, p * 0.5, -p * 0.1, p * 0.2));
    }
    tracks[obj.id] = { model: obj.actor.model, frames: poses };
  }

  const totalSamples = tracks['ator-a'].frames.length;
  const samples = Array.from({ length: totalSamples }, (_, k) => ({
    phases: [k < 25 ? 'stumble' : k < 60 ? 'fall' : 'rise', k < 20 ? 'run' : k < 70 ? 'assist' : 'recover'],
    floor_m: [0, 0],
    force_n: k >= 20 && k < 70 ? 118.5 : 0,
    penetration_m: k >= 20 && k < 70 ? 0.002 : 0,
    impulse_ns: k >= 20 ? 14.2 : 0,
  }));

  spec.body_interaction = {
    actors: ['ator-a', 'ator-b'],
    at,
    friction: 0.8,
    activation: [1, 0.8],
    allow_step: [true, true],
    locomotion: {
      trip: { actor: 'ator-a', foot: 'R', at, duration: 0.18, force: 320 },
      assist: { helper: 'ator-b', target: 'ator-a', gesture: 'brace', delay: 0.15 },
      rise: { actor: 'ator-a', at: 2.0 },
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
  return spec;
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

test('2-actor schema 2 cuts before and during assist with freeze, slow-mo and editorial reverse preserve bones, meshes and clocks', async () => {
  const runtime = await engine();
  await runtime.preloadRiders({
    objects: [
      { id: 'ator-a', kind: 'actor', actor: { model: 'male', gait: 'walk' } },
      { id: 'ator-b', kind: 'actor', actor: { model: 'female', gait: 'run' } },
    ],
  });

  const spec = buildTwoActorSchema2Spec(runtime);
  const original = runtime.buildScene(spec);

  // Frame 16 (pre-at, inside 0.5x window), Frame 28 (inside editorial_reverse, crosses pre/post-at),
  // Frame 36 (inside 0x freeze window during assist).
  for (const cut of [16, 28, 36]) {
    for (const mode of ['pose', 'motion']) {
      const { scene } = await capture(spec, cut, 'video', mode, runtime);
      assert.ok(Array.isArray(scene.body_interaction.captured_seconds));
      assert.equal(scene.body_interaction.captured_seconds.length, mode === 'motion' ? scene.animation.frames : 1);

      const continued = runtime.buildScene(scene);
      const offsets = mode === 'motion' ? [0, 1, 4, 10] : [0];
      for (const offset of offsets) {
        const videoFrame = cut + offset;
        const authored = videoFrame >= 26 && videoFrame <= 51 ? 26 + 51 - videoFrame : videoFrame;
        const expected = snapshot(original, authored);
        const actual = snapshot(continued, 1 + offset);
        assert.equal(actual.hash, expected.hash, `mismatch at cut=${cut}, mode=${mode}, offset=${offset}`);
      }
    }
  }
});

test('2-actor schema 2 continuity rejects partial actor selection', async () => {
  const runtime = await engine();
  await runtime.preloadRiders({
    objects: [
      { id: 'ator-a', kind: 'actor', actor: { model: 'male', gait: 'walk' } },
      { id: 'ator-b', kind: 'actor', actor: { model: 'female', gait: 'run' } },
    ],
  });
  const spec = buildTwoActorSchema2Spec(runtime);
  await assert.rejects(
    () => capture(spec, 10, 'video', 'pose', runtime, ['ator-a']),
    /dois atores/,
  );
});
