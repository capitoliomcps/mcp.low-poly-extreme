import * as THREE from 'three';
import { SEGMENTS, applySegmentPoses } from './body-segments.js';
import { captureBodyState, restoreBodyState } from './body-state.js';
import {pairSupport} from './pair-support.js';
import {contactSurface} from './contact-surface.js';
import { floorContact } from './floor-contact.js';
import { contactTime } from './soft-contact.js';

function poseAt(frames, tick) {
  const a = frames[Math.floor(tick)], b = frames[Math.ceil(tick)], u = tick % 1;
  return SEGMENTS.map(({name}, i) => {
    const k = i*7;
    const position = new THREE.Vector3().fromArray(a,k).lerp(new THREE.Vector3().fromArray(b,k),u);
    const quaternion = new THREE.Quaternion().fromArray(a,k+3).normalize()
      .slerp(new THREE.Quaternion().fromArray(b,k+3).normalize(),u);
    return {name, position:position.toArray(), quaternion:quaternion.toArray()};
  });
}

// Every seek reconstructs the support pose before moving the 17 segment frames.
// Thus finger transforms and the local palm patch travel with the physical hand.
export function pairView(config, placed, fps) {
  if (!config?.track) return;
  const {samples, tracks, point} = config.track;
  if (config.multicontact) {
    const bodies = config.actors.map(id => {
      const object=placed.get(id).object;
      return {object, rest:captureBodyState(object), surface:contactSurface(object,id), frames:tracks[id].frames};
    });
    const support=pairSupport(bodies.map(b=>b.object),point,config.multicontact.gesture);
    return frame=>{
      const seconds=contactTime(config,frame,fps)-config.at;
      const tick=THREE.MathUtils.clamp(seconds*60,0,samples.length-1);
      const sample=samples[Math.floor(tick+1e-7)];
      const contacts=seconds<0 ? [] : sample.contacts ?? [];
      for (const b of bodies) {
        b.surface.reset();
        restoreBodyState(b.object,b.rest);
      }
      support();
      const floor_m=bodies.map(b=>{
        if(seconds>=0) applySegmentPoses(b.object, poseAt(b.frames, tick), b.frames[0]);
        return b.surface.solve(contacts).penetration;
      });
      return {...sample,seconds,contacts,floor_m,actors:config.actors};
    };
  }
  const target = new THREE.Vector3(point[0], point[2], -point[1]);
  const bodies = config.actors.map(id => {
    const object = placed.get(id).object;
    const rest = captureBodyState(object);
    const group = object.children.find(c => c.userData.prepareContactPalm);
    const palm = group.userData.prepareContactPalm(true);
    return {object, rest, palm, floor:floorContact(object), frames:tracks[id].frames};
  });
  return frame => {
    const seconds = contactTime(config, frame, fps) - config.at;
    const tick = THREE.MathUtils.clamp(seconds*60, 0, samples.length-1);
    const sample = samples[Math.floor(tick + 1e-7)];
    const floor_m = bodies.map(({object, rest, palm, floor, frames}, i) => {
      floor.reset();
      restoreBodyState(object, rest);
      const depths = sample.palm_m ?? [0,0];
      palm(target, i ? -1 : 1, 1, 0, {
        plane_offset_m:0, wrist_advance_m:depths[i], depths_m:depths,
      }, i);
      applySegmentPoses(object, poseAt(frames, tick), frames[0]);
      return floor.solve().penetration;
    });
    return {...sample, seconds, floor_m, actors:config.actors};
  };
}
