import * as THREE from 'three';
import { poseAt } from './pose-interpolation.js';
import { applySegmentPoses } from './body-segments.js';
import { captureBodyState, restoreBodyState } from './body-state.js';
import { floorContact } from './floor-contact.js';
import { createGaitReference } from './gait-reference.js';
import { walkingPhase } from './walking.js';
import { grip } from './rider.js';
import { contactTime } from './soft-contact.js';

const REST_GRIP = 0.24;

import { controls as collectBones } from './ual-rig.js';

// Dynamic locomotion viewer for 1 or 2 actors (walk/run -> trip/assist/fall/rise/kneel).
// Before `at`, the scene route drives the actor; from `at` onward, world segment poses drive
// the original rig on top of the frozen root, with floorContact and frame-order independence.
export function locomotionView(config, placed, fps) {
  if (!config?.track) return null;
  const { samples, tracks } = config.track;
  const hybrid = config.locomotion?.control === 'hybrid';
  const start = config.track.events?.find(e=>e.kind==='physics_start')?.tick ?? Infinity;
  const sampleHz = config.track.sample_hz ?? 60;
  const bodies = config.actors.map((id) => {
    const { entry, object } = placed.get(id);
    object.traverse((node) => {
      if (node.isMesh) node.frustumCulled = false;
    });
    const end=entry.keyframes?.[0];
    const duration=end ? (end.frame-1)/fps : 0;
    const length=end ? Math.hypot(...end.location.map((v,i)=>v-entry.location[i])) : 0;
    const speed=duration>0 ? length/duration * (Math.min(duration,config.at)-Math.max(0,config.at-.25))/.25 : 0;
    const rest=captureBodyState(object);
    const reference=speed>.2 ? createGaitReference(object,{
      gait:entry.actor.gait ?? 'walk', speed, phase:walkingPhase(id),
    }) : null;
    restoreBodyState(object,rest);
    return {
      id, reference,
      object,
      bones: collectBones(object),
      rest,
      floor: floorContact(object),
      frames: tracks[id].frames,
      gait: entry.actor?.gait ?? 'walk',
    };
  });

  function reset() {
    for (const body of bodies) {
      body.floor.reset();
      restoreBodyState(body.object, body.rest);
    }
  }

  function applyGrip(body, sample) {
    const actorGrip = sample.grip?.[body.id];
    if (!actorGrip) return;
    let changed = false;
    for (const side of ['L', 'R']) {
      const target = actorGrip[side];
      if (!Number.isFinite(target)) continue;
      const delta = THREE.MathUtils.clamp(target, 0, 1) - REST_GRIP;
      if (Math.abs(delta) > 1e-9) {
        grip(body.bones, side, delta);
        changed = true;
      }
    }
    if (changed) body.object.updateMatrixWorld(true);
  }

  function draw(sourceFrame, walkStates) {
    const seconds = contactTime(config, sourceFrame, fps) - config.at;
    if (seconds < 0) {
      for (const {object,id,reference} of bodies) {
        object.updateMatrixWorld(true);
        if (reference) applySegmentPoses(object,reference.frames({
          position:object.getWorldPosition(new THREE.Vector3()).toArray(),
          quaternion:object.getWorldQuaternion(new THREE.Quaternion()).toArray(),
          distance:walkStates.get(id)?.[0] ?? 0,
        }).segments);
      }
      const floor_m = bodies.map((body) => body.floor.solve().penetration);
      return {
        authority: "reference",
        phases: bodies.map((body) => body.gait),
        seconds,
        floor_m,
        force_n: 0,
        penetration_m: 0,
        impulse_ns: 0,
        actors: config.actors,
      };
    }
    const tick = THREE.MathUtils.clamp(seconds * sampleHz, 0, samples.length - 1);
    const sample = samples[Math.floor(tick + 1e-7)];
    const floor_m = bodies.map((body) => {
      applySegmentPoses(body.object, poseAt(body.frames, tick), body.frames[0]);
      applyGrip(body, sample);
      return body.floor.solve().penetration;
    });
    return {
      ...sample,
      authority: hybrid && seconds*config.track.tick_hz+1e-7<start ? 'reference' : 'physics',
      seconds,
      floor_m,
      force_n: sample.force_n ?? 0,
      penetration_m: sample.penetration_m ?? 0,
      impulse_ns: sample.impulse_ns ?? 0,
      actors: config.actors,
    };
  }

  return { reset, draw };
}
