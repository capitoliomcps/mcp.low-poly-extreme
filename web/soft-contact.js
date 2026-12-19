import { bilateral } from './bilateral.js';
import { recoveryStep } from './recovery.js';
import { armResponse, supportedResponse } from './arm-response.js';
import { palmResponse } from './palm-contact.js';
import * as THREE from 'three';

export function contactTime(config, frame, fps) {
  const times = config.captured_seconds;
  if (!times) return (frame - 1) / fps;
  const index = Math.max(0, Math.min(frame - 1, times.length - 1));
  const a = Math.floor(index);
  return THREE.MathUtils.lerp(times[a], times[Math.ceil(index)], index-a);
}

export function createSoftContact(config, placed) {
  if (!config) return null;
  const actors = config.actors.map(id => {
    const group = placed.get(id).object.children.find(child => child.userData.prepareContactPalm);
    return group.userData.prepareContactPalm(!!config.palm_stiffness,config.body_response);
  });
  const [x, y, z] = config.point;
  const point = new THREE.Vector3(x, z, -y);
  const { start, touch, release, end, compression: strength } = config;
  const middle = (touch + release) / 2;
  const ease = (seconds, from, to) => THREE.MathUtils.smoothstep(seconds, from, to);
  const pressure = t => strength * ease(t, touch, middle) * (1 - ease(t, middle, release));
  const levers = config.activation && actors.map((pose,i)=>{
    const p = placed.get(config.actors[i]).object;
    p.updateMatrixWorld(true);
    const hips = ['thigh_l','thigh_r'].map(name=>p.getObjectByName(name).getWorldPosition(new THREE.Vector3()).y);
    return Math.max(0,z-(hips[0]+hips[1])/2);
  });
  const pair = levers && bilateral(config,pressure,levers);
  const sampleLoad = t => pair ? pair(t) : palmResponse(pressure(t),config.palm_stiffness);
  const load = t => t >= release ? 0 : sampleLoad(t).force_n;
  const dynamics = config.arm_response === 'spring' && armResponse(touch,release,load);
  const torso = config.body_response && supportedResponse(touch,release,load);
  // The Studio validator fixes both roots and the target for this take.
  const recovery = config.body_response === 'recovery';
  const balanced = recovery || config.body_response === 'balanced';
  let reachable, peakForce;
  return function sample(seconds) {
    if (recovery && seconds > release && seconds < end) {
      peakForce ??= sample(middle).response.force_n;
    }
    const phase = seconds < start || seconds >= end ? 'idle'
      : seconds < touch ? 'approach' : seconds <= release ? 'contact' : 'separate';
    const approach = ease(seconds, start, touch) * (1 - ease(seconds, release, end));
    const compression = pressure(seconds);
    let response;
    if (config.palm_stiffness) {
      const free = palmResponse(0, config.palm_stiffness);
      response = free;
      if (compression > 0 || (dynamics && seconds > touch && seconds < end)) {
        // Check uncompressed reach before applying any load. A commanded touch
        // cannot produce a reaction when either arm misses the target.
        reachable ??= actors.map((pose,i) => pose(point,i ? -1 : 1,1,0,free,i))
          .every(p => Math.abs(p.surface_x - point.x) <= .0001 &&
            Math.hypot(p.palm_center[1]-point.y,p.palm_center[2]-point.z) <= .0001);
        response = reachable ? sampleLoad(seconds) : {...free,missed:true};
        if (dynamics && reachable) response.arm = dynamics(seconds);
        if (pair && reachable) {
          response.tilt_pair = response.transfer.angles.map((q,i)=>levers[i] ? q*approach/levers[i] : 0);
          response.arm.impulse_x_ns = response.transfer.impulse_x_ns;
        } else if (torso && reachable) response.tilt_per_m = torso(seconds) * approach;
      }
    }
    if (recovery && peakForce && seconds > release && seconds < end) {
      const step = recoveryStep(seconds,config,peakForce);
      if (step) response.step = step;
    }
    const posePair = state => actors.map((pose,i) => pose(point,i ? -1 : 1,approach,compression,state,i));
    const requested = response?.tilt_per_m;
    const neutral = balanced && requested
      ? posePair(palmResponse(0,config.palm_stiffness)) : null;
    const draw = () => {
      if (!neutral) return posePair(response);
      // Recompute the uncorrected pose at every seek and reach trial.
      delete response.correction;
      const trial = posePair(response.step ? {...response, step:null} : response);
      const gain = Math.min(1,Math.abs(response.tilt_per_m)*80);
      response.correction = trial.map(({stance,tilt_rad},i) => {
        const shift = stance.pressure_xy_m[0]-neutral[i].stance.pressure_xy_m[0];
        const bound = error => gain*.055*Math.tanh(error*20);
        // Preserve visible recoil. Feedback may damp it, never reverse it.
        const pitch = Math.sign(tilt_rad)*Math.min(0,Math.max(-.65*Math.abs(tilt_rad),
          Math.sign(tilt_rad)*bound(shift)));
        return [-bound(stance.lateral_error_m),0,pitch];
      });
      return posePair(response);
    };
    let palms = draw();
    if ((response?.tilt_per_m || response?.tilt_pair) && phase === 'contact') {
      // Keep the bilateral constraint when a backward lean exhausts arm reach.
      const fits = p => p.wrist_error_m < .00001 &&
        Math.abs(p.surface_x-point.x-response.plane_offset_m)<.0001 &&
        Math.hypot(p.palm_center[1]-point.y,p.palm_center[2]-point.z)<.0001;
      const aligned = pair => pair.every(fits);
      if (!aligned(palms)) {
        if (response.tilt_pair) {
          // The pilot leans each torso on its own: limit only the one out of reach.
          response.tilt_pair.forEach((full,i) => {
            if (fits(palms[i])) return;
            let lo = 0, hi = 1;
            for (let n=0;n<10;n++) {
              const k = (lo+hi)/2;
              response.tilt_pair[i] = full*k;
              if (fits(draw()[i])) lo = k;
              else hi = k;
            }
            response.tilt_pair[i] = full*lo;
          });
        } else {
          let lo = 0, hi = response.tilt_per_m;
          for (let i=0;i<10;i++) {
            response.tilt_per_m = (lo+hi)/2;
            if (aligned(draw())) lo = response.tilt_per_m;
            else hi = response.tilt_per_m;
          }
          response.tilt_per_m = lo;
        }
        response.reach_limited = true;
        palms = draw();
        if (!aligned(palms)) {
          response = {...palmResponse(0,config.palm_stiffness),missed:true};
          palms = draw();
        }
      }
    }
    const gap = palms[1].surface_x - palms[0].surface_x;
    const [left, right] = palms.map(palm => palm.palm_center);
    const palmOffset = Math.hypot(left[1] - right[1], left[2] - right[2]);
    const palmGap = Math.max(0, palms[1].palm_surface_x - palms[0].palm_surface_x);
    return { phase, compression, ...(response && {response}), gap_m: Math.max(0, gap), axial_overlap_m: Math.max(0, -gap),
      palm_gap_m: palmGap, palm_lateral_offset_m: palmOffset, palms };
  };
}
