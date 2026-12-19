// Absolute, distance-driven Walk_Loop. One half-cycle between alternate heel
// strikes. Shorten the steps adjacent to a hold, without retiming the root.
import { Quaternion, Vector3 } from 'three';
import { compilePath, sampleGroundPath } from './ground-path.js';
import { controls, footSide, owner, skins } from './ual-rig.js';

const up = new Vector3(0, 1, 0);
const ease = t => {
  t = Math.max(0, Math.min(1, t));
  return t * t * (3 - 2 * t);
};
const position = bone => bone.getWorldPosition(new Vector3());
const rotation = bone => bone.getWorldQuaternion(new Quaternion()).normalize();

export function planWalk(path, poseAt, fps, endFrame, scale, phase, stride) {
  const { segments, length } = compilePath(path);
  const holds = [];
  function hold(start, end, metres) {
    if (end <= start) return;
    if (holds.at(-1)?.end === start) holds.at(-1).end = end;
    else holds.push({ start, end, distance: metres / scale });
  }
  hold(1, segments[0]?.start ?? Math.max(2, endFrame), 0);
  for (const s of segments) if (!s.length) hold(s.start, s.end, s.before);
  if (segments.length) hold(segments.at(-1).end, endFrame, length);

  const step = stride / 2;
  const issues = [];
  for (const [i, h] of holds.entries()) {
    const previous = holds[i - 1];
    const gap = h.distance - (previous?.distance ?? 0);
    // Keep the ID's starting phase, settle on a double support at each mark.
    h.beat = previous ? previous.beat + Math.max(2, Math.ceil(gap / step + .45))
      : gap ? Math.ceil(2 * phase + gap / step + .3) : Math.round(2 * phase);
    h.inFrames = Math.min(.48 * fps, (h.start - (previous?.end ?? 1)) / 2);
    h.outFrames = Math.max(0, Math.min(.48 * fps, ((holds[i + 1]?.start ?? endFrame) - h.end) / 2));
    for (const [frame, direction, span] of [[h.start, -1, h.inFrames], [h.end, 1, h.outFrames]]) {
      if (!span) continue;
      const p = poseAt(frame).location, q = poseAt(frame + direction * 1e-4).location;
      const speed = Math.hypot(p[0] - q[0], p[1] - q[1]) * fps * 1e4;
      if (speed > .001) issues.push({ frame, interval: direction < 0 ? [frame - span, frame] : [frame, frame + span],
        speed, reason: direction < 0 ? 'A raiz chega à pausa sem zerar a velocidade.' : 'A raiz sai da pausa com velocidade instantânea.' });
    }
  }

  // Map distance to half-cycles with a continuous derivative. The first and
  // last .55 m respectively shed and recover .3 of a beat.
  function beatAt(d) {
    const next = holds.find(h => h.distance >= d);
    const prev = holds.findLast(h => h.distance < d);
    const start = prev?.distance ?? 0, finish = next?.distance ?? length / scale;
    const span = finish - start;
    if (!span && next) return next.beat;
    const ramp = Math.min(.55, span / 2);
    const a = prev ? prev.beat + .3 : 2 * phase;
    const b = next ? next.beat - .3 : a + span / step;
    return a + (b - a) * (d - start) / span
      - (prev ? .3 * ease((ramp - d + start) / ramp) : 0)
      + (next ? .3 * ease((ramp - finish + d) / ramp) : 0);
  }
  // Invert the same distance clock for placements and diagnostic windows.
  // The penultimate foot is placed relative to the stop but lands earlier.
  const strikes = new Map();
  function strikeAt(beat) {
    if (strikes.has(beat)) return strikes.get(beat);
    let lo = 0, hi = length / scale;
    for (let i = 0; i < 32; ++i) {
      const mid = (lo + hi) / 2;
      if (beatAt(mid) < beat) lo = mid;
      else hi = mid;
    }
    const d = (lo + hi) / 2;
    const seg = segments.find(s => s.length && s.before + s.length >= d * scale);
    const frame = seg.start + (seg.end - seg.start) * (d * scale - seg.before) / seg.length;
    const strike = { frame, ahead: .265 + (beat - beatAt(d)) * step };
    strikes.set(beat, strike);
    return strike;
  }
  const anchors = new Map();
  function placement(beat) {
    if (anchors.has(beat)) return anchors.get(beat);
    const rest = holds.find(h => h.beat === beat || h.beat - 1 === beat);
    const { frame, ahead } = rest
      ? { frame: rest.start, ahead: beat === rest.beat ? .105 : -.195 }
      : strikeAt(beat);
    const { location, rotation_z = 0 } = poseAt(frame);
    const yaw = rotation_z * Math.PI / 180;
    const lateral = beat % 2 ? .092 : -.092;
    const offset = new Vector3(ahead, 0, lateral).multiplyScalar(scale).applyAxisAngle(up, yaw);
    const anchor = { beat, yaw, x: location[0] + offset.x, z: -location[1] + offset.z };
    anchors.set(beat, anchor);
    return anchor;
  }
  const windows = holds.map(h => [h.start - h.inFrames, h.start, h.end, h.end + h.outFrames]);
  return (frame, distance) => {
    const hold = holds.find(h => frame >= h.start && frame <= h.end);
    const beat = hold?.beat ?? beatAt(distance);
    let weight = 1;
    for (const [a, b, c, d] of windows) {
      if (frame >= b && frame <= c) weight = 0;
      else if (frame > a && frame < b) weight = ease((b - frame) / (b - a));
      else if (frame > c && frame < d) weight = ease((frame - c) / (d - c));
    }
    const feet = ['L', 'R'].map((side, i) => {
      const strike = 2 * Math.floor((beat - i) / 2) + i;
      const cycle = (beat - strike) / 2;
      const state = !weight || (cycle >= .125 && cycle <= .235) ? 'plant'
        : cycle > .54 ? 'swing' : 'roll';
      return { side, cycle, state, from: placement(strike), to: cycle > .54 ? placement(strike + 2) : null };
    });
    // The interval identifies the attempted step (or hold). An alert is
    // local to this evaluation, even on seeks across the same interval.
    const n = Math.floor(beat);
    let interval, backward = false;
    if (hold) interval = [hold.start, hold.end];
    else {
      const start = holds.find(h => h.beat === n)?.end ?? strikeAt(n).frame;
      const end = holds.find(h => h.beat === n + 1)?.start ?? strikeAt(n + 1).frame;
      interval = [Math.min(start, frame), Math.max(end, frame)];
      const [x, y] = sampleGroundPath(path, frame).tangent;
      const yaw = (poseAt(frame).rotation_z ?? 0) * Math.PI / 180;
      backward = x * Math.cos(yaw) + y * Math.sin(yaw) < -1e-8;
    }
    return { beat, weight, windows, issues: [...issues], feet, frame, interval, backward };
  };
}

// Idle_Loop ends a few millimetres away from its start at the wrist. Spread
// the local seam error over the last three intervals on private track copies.
const closed = new WeakMap();
function closeLoop(track, value) {
  if (closed.has(track)) return closed.get(track);
  const result = track.clone();
  const width = track.getValueSize(), last = track.times.length - 1;
  const start = value.clone().fromArray(track.values);
  const end = value.clone().fromArray(track.values, last * width);
  const q = value.isQuaternion;
  const delta = q ? end.normalize().invert().multiply(start.normalize()) : start.sub(end);
  const sample = value.clone();
  for (let i = Math.max(1, last - 2); i <= last; i++) {
    const amount = ease(1 - (last - i) / 3);
    sample.fromArray(track.values, i * width);
    if (q) sample.multiply(new Quaternion().slerp(delta, amount)).normalize();
    else sample.addScaledVector(delta, amount);
    sample.toArray(result.values, i * width);
  }
  closed.set(track, result);
  return result;
}

// The mixer caches unchanged tracks. Write every local transform on every
// seek, including constant keys, so IK cannot leak into the next evaluation.
function channels(group, clip) {
  return clip.tracks.map(track => {
    const [name, key] = track.name.split('.');
    const value = group.getObjectByName(name)[key];
    return { value, sample: closeLoop(track, value).createInterpolant(new Float64Array(track.getValueSize())),
      temp: value.clone() };
  });
}

function setRotation(bone, q) {
  bone.quaternion.copy(rotation(bone.parent).invert().multiply(q)).normalize();
  bone.updateWorldMatrix(false, true);
}

function aim(parent, child, goal) {
  const origin = position(parent);
  const change = new Quaternion().setFromUnitVectors(position(child).sub(origin).normalize(), goal.clone().sub(origin).normalize());
  setRotation(parent, change.multiply(rotation(parent)));
}

// Law of cosines in world metres. Never translate a knee or scale a bone.
export function solveLeg({ hip, knee, ankle, a, b, target, orientation, heading }) {
  const origin = position(hip);
  const ray = target.clone().sub(origin);
  const reach = Math.max(Math.abs(a - b) + 1e-6, Math.min(ray.length(), a + b - 1e-6));
  ray.normalize();
  const along = (a * a - b * b + reach * reach) / (2 * reach);
  const pole = new Vector3(1, 0, 0).applyQuaternion(heading);
  pole.addScaledVector(ray, -pole.dot(ray)).normalize();
  const bend = origin.clone().addScaledVector(ray, along).addScaledVector(pole, Math.sqrt(Math.max(0, a * a - along * along)));
  aim(hip, knee, bend);
  aim(knee, ankle, origin.addScaledVector(ray, reach));
  setRotation(ankle, orientation);
  return position(ankle).distanceTo(target);
}

const vertex = ({ mesh, index }, out) => mesh.getVertexPosition(index, out).applyMatrix4(mesh.matrixWorld);

function lowest(points) {
  const out = new Vector3();
  let low = Infinity;
  for (const point of points) low = Math.min(low, vertex(point, out).y);
  return low;
}

function legRig(group, bones, side) {
  const hip = bones.get('thigh' + side), knee = bones.get('knee' + side);
  const ankle = bones.get('foot' + side), toe = bones.get('toe' + side);
  const points = [];
  skins(group).forEach((mesh, part) => {
    for (let index = 0; index < mesh.geometry.attributes.position.count; ++index) {
      if (footSide(owner(mesh, index)) === side) points.push({ mesh, part, index });
    }
  });
  // Calibrate both soles in the flat portion of Walk_Loop. The vertex is
  // chosen once per rig, never reselected from the lowest point on a seek.
  const inverse = rotation(group).invert();
  const flat = inverse.clone().multiply(rotation(ankle));
  const flatToe = inverse.clone().multiply(rotation(toe));
  const p = new Vector3(), origin = position(ankle);
  let low = Infinity, sole;
  for (const point of points) {
    const height = vertex(point, p).sub(origin).applyQuaternion(inverse).y;
    if (height < low) { low = height; sole = point; }
  }
  return { hip, knee, ankle, toe, points, sole, flat, flatToe };
}

function targetFoot(leg, foot, weight, scale, floor) {
  const { from, to, cycle } = foot;
  const { hip, knee, ankle, toe, flat, flatToe, points } = leg;
  const flight = ease((cycle - .54) / .46);
  const heading = new Quaternion().setFromAxisAngle(up, from.yaw);
  if (to) heading.slerp(new Quaternion().setFromAxisAngle(up, to.yaw), flight);
  // Rock over the heel, plant, then rise over the ball. Preserve the clip's
  // ankle and toe rotations in flight, easing into the next heel strike.
  const heel = cycle < .125 ? 1 - ease(cycle / .125) : ease((cycle - .84) / .16);
  const ball = ease((cycle - .235) / .305) * (1 - ease((cycle - .54) / .28));
  const pitch = (.445 * heel - .485 * ball) * weight;
  const rock = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), pitch);
  const orientation = heading.clone().multiply(rock).multiply(flat);
  const tip = heading.clone().multiply(pitch > 0 ? rock : new Quaternion()).multiply(flatToe);
  const free = weight * ease((cycle - .54) / .13) * (1 - ease((cycle - .84) / .16));
  orientation.slerp(leg.walkAnkle, free);
  tip.slerp(leg.walkToe, free);
  setRotation(ankle, orientation);
  setRotation(toe, tip);

  const pivot = new Vector3(pitch > 0 ? -.03 : .149, pitch > 0 ? -.104 : -.089, 0);
  const target = pivot.clone().sub(pivot.applyQuaternion(rock)).applyQuaternion(heading).multiplyScalar(scale);
  target.x += from.x + ((to?.x ?? from.x) - from.x) * flight;
  target.z += from.z + ((to?.z ?? from.z) - from.z) * flight;
  const low = lowest(points);
  const lift = .045 * Math.sin(Math.PI * flight);
  // At flat contact solve for the calibrated material point. Away from
  // flat, transition continuously to the low envelope of both foot skins.
  const flatness = 1 - ease((Math.abs(pitch) + free) / .025);
  const surface = low + (vertex(leg.sole, new Vector3()).y - low) * flatness;
  const clearance = position(ankle).y - surface;
  const arc = .095 + (.065 + .18 * weight) * Math.sin(Math.PI * Math.max(0, (cycle - .54) / .46)) ** 2;
  target.y = floor + Math.max(clearance + lift * scale, arc * scale);
  const a = position(hip).distanceTo(position(knee)), b = position(knee).distanceTo(position(ankle));
  const delta = position(hip).sub(target);
  const maxHeight = Math.sqrt(Math.max(0, (a + b - .004 * scale) ** 2 - delta.x ** 2 - delta.z ** 2));
  return { ...leg, a, b, target, orientation, heading, lower: delta.y - maxHeight };
}

export function walkPlayer(group, clips) {
  const bones = controls(group), pelvis = bones.get('pelvis');
  const walk = clips.get('Walk_Loop'), idle = clips.get('Idle_Loop');
  const steps = channels(group, walk), rest = channels(group, idle);
  function walkAt(phase) {
    for (const { value, sample } of steps) value.fromArray(sample.evaluate(phase * walk.duration));
    // Refresh ancestors first, then call SkinnedMesh.updateMatrixWorld:
    // updateWorldMatrix alone leaves bindMatrixInverse at the previous pose.
    group.updateWorldMatrix(true, false);
    group.updateMatrixWorld(true);
  }
  const legs = ['L', 'R'].map((side, i) => {
    walkAt(.17 + i * .5);
    return legRig(group, bones, side);
  });
  return (transition, seconds) => {
    const { weight, beat, feet, frame, interval, backward, issues } = transition;
    const retreat = 'Deslocamento contrário à orientação. A marcha frontal não admite recuo.';
    if (backward) issues.push({ frame, interval, reason: retreat });
    walkAt((beat / 2) % 1);
    for (const leg of legs) {
      leg.walkAnkle = rotation(leg.ankle);
      leg.walkToe = rotation(leg.toe);
    }
    for (const { value, temp, sample } of rest) {
      temp.fromArray(sample.evaluate(seconds % idle.duration));
      if (value.isQuaternion) value.normalize().slerp(temp.normalize(), 1 - weight);
      else value.lerp(temp, 1 - weight);
    }
    group.updateMatrixWorld(true);
    const scale = group.getWorldScale(new Vector3()).x;
    const floor = position(group).y;
    const targets = legs.map((leg, i) => targetFoot(leg, feet[i], weight, scale, floor));
    // Smooth positive part avoids snapping the knee straight at full reach.
    const desired = targets.reduce((a, t) => .5 * (a + t.lower + Math.hypot(a - t.lower, .012 * scale)), 0);
    // Do not fold the actor to the floor to cover an unreachable placement.
    const lower = Math.min(.09 * scale, desired);
    const point = position(pelvis);
    point.y -= lower;
    pelvis.position.copy(pelvis.parent.worldToLocal(point));
    pelvis.updateWorldMatrix(false, true);
    transition.lower = lower;
    targets.forEach((leg, i) => {
      const foot = feet[i], { part, index } = leg.sole;
      foot.residual = solveLeg(leg);
      // Blended calf weights can change the low vertex after solving. Keep
      // a 1 mm margin inside the 3 mm world limit, independent of scale.
      let clearance = lowest(leg.points) - floor;
      if (clearance < -.002 && foot.residual <= .001) {
        leg.target.y += -.002 - clearance;
        foot.residual = solveLeg(leg);
        clearance = lowest(leg.points) - floor;
      }
      foot.clearance = clearance;
      foot.point = { part, index, position: vertex(leg.sole, new Vector3()).toArray() };
      if (foot.residual > .001) foot.issue = 'Alvo fora do alcance da perna.';
      else if (clearance < -.003) foot.issue = 'Penetração da pele do pé acima de 3 mm.';
      else if (foot.state === 'plant' && Math.abs(foot.point.position[1] - floor) > .003) {
        foot.issue = 'Ponto de apoio fora do plano do piso.';
      }
      if (foot.issue) issues.push({ frame, interval, side: foot.side, reason: foot.issue });
      if (foot.state === 'plant' && (backward || foot.issue)) {
        foot.issue ??= retreat;
        foot.state = 'invalid';
      }
    });
  };
}
