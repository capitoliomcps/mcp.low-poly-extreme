import { solveLeg } from './ual-transition.js';
import { Quaternion, Vector3 } from 'three';
import { controls, footSide, owner, skins } from './ual-rig.js';

const up = new Vector3(0, 1, 0);
const pos = bone => bone.getWorldPosition(new Vector3());
const xyz = v => [v.x, -v.z, v.y];
const skin = p => p.mesh.getVertexPosition(p.index, new Vector3()).applyMatrix4(p.mesh.matrixWorld);
const lowest = points => Math.min(...points.map(p => skin(p).y));
const material = ({ part, index }, v) => ({ part, index, position: v.toArray() });

function rotate(bone, axis, angle) {
  const parent = bone.parent.getWorldQuaternion(new Quaternion()).normalize();
  const local = axis.clone().applyQuaternion(parent.invert());
  bone.quaternion.premultiply(new Quaternion().setFromAxisAngle(local, angle)).normalize();
  bone.updateWorldMatrix(false, true);
}

// Interpolants operate on the provider's retargeted clip, in seconds. The
// walk is evaluated first for an upper-body layer, never for a rail stance.
export function tracks(group, clip, full) {
  const spine = group.getObjectByName('spine_01');
  const upper = new Set();
  spine.traverse(b => upper.add(b));
  return clip.tracks.flatMap(track => {
    const [name, key] = track.name.split('.');
    const bone = group.getObjectByName(name);
    if (!full && !upper.has(bone)) return [];
    const value = bone[key], next = value.clone();
    const sampler = track.createInterpolant(new Float64Array(track.getValueSize()));
    return [(time, weight) => {
      next.fromArray(sampler.evaluate(time));
      if (value.isQuaternion) {
        next.normalize();
        if (weight === 1) value.copy(next);
        else value.normalize().slerp(next, weight);
      } else if (weight === 1) value.copy(next);
      else value.lerp(next, weight);
    }];
  });
}

function pointsFor(group) {
  const result = { L: [], R: [], left_forearm: [], right_forearm: [], left_hand: [], right_hand: [] };
  skins(group).forEach((mesh, part) => {
    for (let index = 0; index < mesh.geometry.attributes.position.count; ++index) {
      const name = owner(mesh, index);
      const region = footSide(name) ?? ({ lowerarm_l: 'left_forearm', lowerarm_r: 'right_forearm' })[name];
      if (region) result[region].push({ mesh, part, index });
      if (/^(hand|thumb|index|middle|ring|pinky)_/.test(name)) {
        result[name.endsWith('_l') ? 'left_hand' : 'right_hand'].push({ mesh, part, index });
      }
    }
  });
  return result;
}

// Select material vertices from the neutral rail pose, independent of seek
// order. A requested mark is fixed to the actual top face of its scene cube.
function calibrate(group, bones, score, placed) {
  const regions = pointsFor(group);
  const feet = ['L', 'R'].map(side => {
    const points = regions[side];
    const sole = points.reduce((a, b) => skin(a).y <= skin(b).y ? a : b);
    return { side, points, sole, origin: skin(sole) };
  });
  const arms = score.bindings.map(binding => {
    const { anchor, surface, point } = binding;
    const bar = placed.get(surface).object;
    const target = bar.localToWorld(new Vector3(point[0] / bar.scale.x, 1, -point[1] / bar.scale.z));
    const points = regions[anchor];
    const distance = p => skin(p).distanceToSquared(target);
    const patch = points.reduce((a, b) => distance(a) <= distance(b) ? a : b);
    const arm = bones.get(anchor === 'left_forearm' ? 'elbowL' : 'elbowR');
    const hand = regions[anchor === 'left_forearm' ? 'left_hand' : 'right_hand'];
    return { binding, points: [...points, ...hand], patch, arm, bar, target };
  });
  return { feet, arms };
}

function aim(bone, from, to) {
  const origin = pos(bone);
  const a = from.clone().sub(origin), b = to.clone().sub(origin);
  const axis = a.clone().cross(b);
  if (axis.lengthSq() > 1e-24) rotate(bone, axis.normalize(), a.angleTo(b));
}

function measureRail(group, state, { feet, arms }) {
  const { transition, localFrame: frame, performance } = state;
  const floor = pos(group).y;
  transition.feet = feet.map(({ side, points, sole, origin }) => {
    const p = skin(sole), clearance = lowest(points) - floor;
    const residual = Math.hypot(p.x - origin.x, p.z - origin.z);
    const ok = Math.abs(p.y - floor) <= .003 && clearance >= -.003 && residual <= .01;
    if (!ok) transition.issues.push({ frame, side, event: performance.event, interval: transition.interval,
      reason: 'Pé da pose fora do apoio.' });
    return { side, state: ok ? 'plant' : 'invalid', point: material(sole, p), clearance, residual };
  });
  state.contacts = [];
  for (const { binding, patch, points, arm, bar, target } of arms) {
    const { actor, anchor, event, surface, start, end } = binding;
    if (frame < start || (frame >= end && frame !== binding.finish)) continue;
    // Pin a small error at the same skin vertex. Preserve the elbow plane,
    // shoulder-to-elbow length and elbow-to-patch radius. Reject larger
    // mismatches rather than dragging the prop or compensating at the root.
    const before = skin(patch);
    if (before.distanceTo(target) <= .02) {
      const shoulder = arm.parent, origin = pos(shoulder), joint = pos(arm);
      const a = joint.distanceTo(origin), b = joint.distanceTo(before);
      const axis = target.clone().sub(origin), d = axis.length();
      if (Math.abs(a - b) < d && d < a + b) {
        axis.normalize();
        const along = (a * a - b * b + d * d) / (2 * d);
        const pole = joint.clone().sub(origin);
        pole.addScaledVector(axis, -pole.dot(axis)).normalize();
        const bend = origin.clone().addScaledVector(axis, along).addScaledVector(pole, Math.sqrt(Math.max(0, a*a-along*along)));
        aim(shoulder, joint, bend);
        aim(arm, skin(patch), target);
        group.updateMatrixWorld(true);
      }
    }
    const p = skin(patch), gap = p.y - target.y;
    const drift = Math.hypot(p.x - target.x, p.z - target.z);
    const inverse = bar.matrixWorld.clone().invert();
    let clearance = Infinity;
    for (const point of points) {
      const v = skin(point), local = v.clone().applyMatrix4(inverse);
      if (Math.max(Math.abs(local.x), Math.abs(local.z)) <= .5) clearance = Math.min(clearance, v.y - target.y);
    }
    const local = bar.worldToLocal(p.clone());
    const ok = Math.max(Math.abs(local.x), Math.abs(local.z)) <= .5
      && Math.abs(gap) <= .003 && clearance >= -.003 && drift <= .01;
    const contact = { actor, event, surface, anchor, state: ok ? 'contact' : 'invalid',
      point: material(patch, p), target: xyz(target), gap, drift, clearance: Number.isFinite(clearance) ? clearance : null,
      loadVerified: false };
    state.contacts.push(contact);
    if (!ok) transition.issues.push({ ...contact, frame, interval: [start, end], reason: 'Apoio fora da marca ou do alcance.' });
  }
}

function anchors(bones) {
  const result = { head: xyz(pos(bones.get('head'))), neck: xyz(pos(bones.get('neck'))) };
  for (const [name, side] of [['left', 'L'], ['right', 'R']]) {
    const hand = pos(bones.get('hand' + side)), elbow = pos(bones.get('elbow' + side));
    result[name + '_hand'] = xyz(hand);
    result[name + '_forearm'] = xyz(elbow.lerp(hand, .5));
    result[name + '_foot'] = xyz(pos(bones.get('foot' + side)));
    result[name + '_thumb_tip'] = xyz(pos(bones.get('thumb03' + side).getObjectByName('thumb_04_leaf_' + side.toLowerCase())));
  }
  return result;
}

// A stationary dance has one footprint for the entire phrase. Sample the
// pelvis independently of the arms so weight can settle through a fade.
function dancePlayer(group, bones, score, model, resolve) {
  const dance = 'ual1/Dance_Loop', idle = 'ual1/Idle_Loop';
  const groove = tracks(group, resolve(dance, model), true);
  const upper = tracks(group, resolve(dance, model), false);
  const rest = tracks(group, resolve(idle, model), true);
  const pelvis = bones.get('pelvis');
  const rotation = bone => bone.getWorldQuaternion(new Quaternion()).normalize();
  const apply = (pose, t, weight) => { for (const sample of pose) sample(t, weight); };
  const refresh = () => { group.updateWorldMatrix(true, false); group.updateMatrixWorld(true); };
  const run = (part, frame, fps) => {
    const brake = part.end - part.leave;
    const elapsed = frame - part.start - (part.leave ? Math.max(0, frame - brake) ** 2 / (2 * part.leave) : 0);
    return (part.offset + elapsed / fps) % 1;
  };
  let stance;
  function calibrateDance() {
    apply(groove, 0, 1);
    refresh();
    const scale = group.getWorldScale(new Vector3()).x;
    const feet = calibrate(group, bones, score).feet;
    for (const foot of feet) {
      const { side, origin } = foot;
      const hip = bones.get('thigh' + side), knee = bones.get('knee' + side);
      const ankle = bones.get('foot' + side), target = pos(ankle);
      target.y += pos(group).y - origin.y;
      Object.assign(foot, { hip, knee, ankle, target, orientation: rotation(ankle),
        toe: bones.get('toe' + side).quaternion.clone(), a: pos(hip).distanceTo(pos(knee)),
        b: pos(knee).distanceTo(pos(ankle)) });
    }
    return { feet, scale, arms: [] };
  }
  function pose(part, frame, seconds, p) {
    const { feet, scale } = stance;
    const prior = score.clips.findLast(c => c.clip === dance && c.end <= frame);
    const fps = score.fps;
    const moving = p.clip === dance;
    const weight = moving ? p.weight : 0;
    const extra = (part.sway ?? 1) - 1;
    const phase = moving ? p.seconds : 0;
    // Start with the decelerated lower body, or the final weight placement
    // of the preceding phrase during a hold. No dependency on draw order.
    const stopped = prior ? run(prior, prior.end, fps) : 0;
    apply(groove, stopped, 1);
    if (moving) apply(groove, run(part, frame, fps), part.enter && frame < part.start + part.enter ? weight : 1);
    const base = pelvis.position.clone();
    refresh();
    const poles = feet.map(f => pos(f.knee));
    apply(rest, moving ? seconds % 2.5 : p.seconds, 1);
    if (moving) {
      apply(groove, phase, weight);
      if (extra) {
        // Let the shoulders follow the transfer by up to two 24 fps frames.
        apply(upper, (phase + 1 - extra * .2) % 1, weight);
      }
    }
    pelvis.position.copy(base);
    refresh();
    // Reserve 4 mm of leg extension at the apex, keeping the sole flat.
    const point = pos(pelvis);
    point.y -= .004 * scale;
    if (extra) {
      const lateral = new Vector3(0, 0, 1).applyQuaternion(rotation(group));
      const mid = feet[0].target.clone().lerp(feet[1].target, .5);
      const travel = point.clone().sub(mid).dot(lateral);
      point.addScaledVector(lateral, extra * travel * weight);
      point.y -= extra * scale * weight * (.065 - .05 * Math.cos(4 * Math.PI * phase));
    }
    pelvis.position.copy(pelvis.parent.worldToLocal(point));
    refresh();
    return poles;
  }
  return state => {
    stance ??= calibrateDance();
    const { performance: p, localFrame: frame, seconds } = state;
    const { feet } = stance;
    const part = score.clips.find(c => frame >= c.start && (frame < c.end || frame === c.finish));
    const poles = pose(part, frame, seconds, p);
    if (p.blend) {
      // Join unmarked cuts before solving the feet, in the same source
      // interval as segmentAt. A seek must not sample the previous draw.
      const outgoing = [];
      group.traverse(b => {
        if (b.isBone) outgoing.push([b, b.position.clone(), b.quaternion.clone()]);
      });
      const next = score.clips.find(c => c.start === part.end);
      const incoming = pose(next, next.start, (next.start - 1) / score.fps, { ...p.blend, weight:1 });
      const t = p.blend.weight;
      for (const [bone, position, rotation] of outgoing) {
        bone.position.lerp(position, 1 - t);
        bone.quaternion.slerp(rotation, 1 - t);
      }
      poles.forEach((pole, i) => pole.lerp(incoming[i], t));
      refresh();
    }
    // An abrupt pause can keep a side-loaded pelvis while the resting
    // pose levels it. Flex both legs just enough to keep both ankles in reach.
    let drop = 0;
    for (const { hip, target, a, b } of feet) {
      const offset = pos(hip).sub(target);
      const height2 = (a + b - 1e-6) ** 2 - offset.x ** 2 - offset.z ** 2;
      if (height2 > 0) drop = Math.max(drop, offset.y - Math.sqrt(height2));
    }
    if (drop > 0) {
      const point = pos(pelvis);
      point.y -= drop;
      pelvis.position.copy(pelvis.parent.worldToLocal(point));
      refresh();
    }
    for (const [i, f] of feet.entries()) {
      const direction = poles[i].clone().sub(pos(f.hip)).normalize();
      const heading = new Quaternion().setFromUnitVectors(new Vector3(1, 0, 0), direction);
      solveLeg({ ...f, heading });
      bones.get('toe' + f.side).quaternion.copy(f.toe);
    }
    refresh();
    measureRail(group, state, stance);
  };
}

export function actingPlayer(group, score, model, resolve, placed) {
  const bones = controls(group), poses = new Map();
  const playDance = score.dance && dancePlayer(group, bones, score, model, resolve);
  if (!playDance) for (const part of score.clips) if (!poses.has(part.clip)) {
    poses.set(part.clip, tracks(group, resolve(part.clip, model), part.channel === 'body'));
  }
  let supports;
  return state => {
    const { performance: p } = state;
    const full = p?.channel === 'body';
    if (full && !supports) {
      const neutral = poses.get('ual2/Idle_Rail_Loop') ?? poses.get(p.clip);
      for (const apply of neutral) apply(0, 1);
      group.updateWorldMatrix(true, false);
      group.updateMatrixWorld(true);
      supports = calibrate(group, bones, score, placed);
    }
    if (playDance) playDance(state);
    else if (p) {
      for (const apply of poses.get(p.clip)) apply(p.seconds, p.weight);
      if (p.blend) for (const apply of poses.get(p.blend.clip)) apply(p.blend.seconds, p.blend.weight);
      group.updateWorldMatrix(true, false);
      group.updateMatrixWorld(true);
      if (full) {
        measureRail(group, state, supports);
      }
    }
    if (!full && p?.turn) {
      for (const name of ['spine01', 'spine02', 'chest']) rotate(bones.get(name), up, p.turn * p.weight * Math.PI / 540);
    }
    if (p?.lift) {
      const axis = new Vector3(0, 0, 1).applyQuaternion(group.getWorldQuaternion(new Quaternion()));
      for (const name of ['neck', 'head']) rotate(bones.get(name), axis, p.lift * p.weight * Math.PI / 360);
    }
    group.updateMatrixWorld(true);
    state.anchors = anchors(bones);
  };
}
