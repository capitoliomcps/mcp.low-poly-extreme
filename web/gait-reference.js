import { owner, skins, footSide } from './ual-rig.js';
// Planted gait reference (0.20.0). A walk or a run along a straight route whose stance foot stays where it landed and
// whose pelvis the floor can carry: the walk's pelvis rides the arcs its stance legs allow (inverted pendulums), the
// run's follows a spring-mass bounce with flight (the vertical floor force is a half sine in stance, never negative).
// The upper body keeps the procedural pose of web/walking.js at the same gait phase; the legs are solved by two-bone IK
// to feet that roll heel to toe on the floor. Shared by the viewer (the actor before `at`) and by the physics (entry
// state and joint targets). Object-local axes: +X forward, +Y up, +Z to the actor's right; metres, seconds.
import * as THREE from 'three';
import { SEGMENTS, captureSegments } from './body-segments.js';

// stride: metres per cycle, as web/walking.js; duty: share of the cycle each foot spends on the floor; clearance: swing
// lift of the ankle (m); strike, off: foot pitch at heel strike (toe up) and at toe-off (heel up), radians; flat, roll:
// share of the stance when the foot lies flat and when the heel lifts; knee: least knee flexion in stance (radians).
export const GAITS = {
  walk: { stride: 1.25, duty: .6, clearance: .08, strike: .12, off: .45, flat: .12, roll: .83, knee: .05, bob: .1 },
  run: { stride: 1.8, duty: .36, clearance: .1, strike: .08, off: .55, flat: .15, roll: .5, knee: .4 },
};
const GRAVITY = 9.81, SAMPLES = 240, NARROW = .8;
// Share of the foot's height within which the physics flattens the collider's sole (scripts/locomotion-body.mjs):
// the reference rests the same hull, so the mesh the viewer draws stays on the floor.
const SOLE = .001;
const INDEX = new Map(SEGMENTS.map(({ name }, i) => [name, i]));
const LEGS = ['thigh', 'shin', 'foot'];
const SIDES = ['L', 'R'];
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const frac = (x) => x - Math.floor(x);
const smooth5 = (u) => u * u * u * (10 - u * (15 - 6 * u));

function fail(message) { throw new Error(message); }

// Rotation that takes the rest pair (a0, b0) onto (a1, b1), each completed to an orthonormal frame by Gram-Schmidt.
function align(a0, b0, a1, b1) {
  const frame = (a, b) => {
    const x = a.clone().normalize(), y = b.clone().addScaledVector(x, -b.dot(x)).normalize();
    return new THREE.Matrix4().makeBasis(x, y, x.clone().cross(y));
  };
  return new THREE.Quaternion().setFromRotationMatrix(frame(a1, b1).multiply(frame(a0, b0).transpose()));
}

// Vertices of both feet, in the object's frame, as the rig draws them now.
function footVertices(object, toLocal) {
  const out = { L: [], R: [] };
  for (const mesh of skins(object)) for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    const side = footSide(owner(mesh, i));
    if (side) out[side].push(toLocal(mesh.getVertexPosition(i, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld)));
  }
  return out;
}

// Leg geometry of an actor standing (object frame): hip offsets, bone lengths and rest frames, and the soles.
function legsOf(rest, soles) {
  const at = (list, name) => list[INDEX.get(name)];
  const pelvisRest = at(rest, 'pelvis');
  return Object.fromEntries(SIDES.map((side) => {
    const [thigh, shin, foot] = LEGS.map((name) => at(rest, name + side));
    // The physics flattens the sole (scripts/locomotion-body.mjs, SOLE): hull points within SOLE of the lowest are
    // brought down onto its plane. The reference rests the same hull, or it would drive the foot into the floor by
    // the height of that flattening at heel strike (6–9 mm measured).
    const low = Math.min(...soles[side].map((v) => v.y));
    const sole = soles[side].map((v) => (v.y < low + SOLE ? new THREE.Vector3(v.x, low, v.z) : v));
    const flat = sole.filter((v) => v.y < low + .012);
    const heel = flat.reduce((a, b) => (b.x < a.x ? b : a)), toe = flat.reduce((a, b) => (b.x > a.x ? b : a));
    return [side, {
      // The hip joint from the pelvis origin: in the pelvis frame (to follow the pelvis) and in the object frame.
      hip: thigh.p.clone().sub(pelvisRest.p).applyQuaternion(pelvisRest.q.clone().invert()), hipObject: thigh.p.clone().sub(pelvisRest.p),
      upper: thigh.p.distanceTo(shin.p), lower: shin.p.distanceTo(foot.p),
      thighQ: thigh.q, thighAxis: shin.p.clone().sub(thigh.p).normalize(),
      shinQ: shin.q, shinAxis: foot.p.clone().sub(shin.p).normalize(), footQ: foot.q,
      // From the ankle (the foot frame's origin) to the heel and toe contact points, foot flat, and the ankle height.
      heel: new THREE.Vector3(heel.x - foot.p.x, low - foot.p.y, 0), toe: new THREE.Vector3(toe.x - foot.p.x, low - foot.p.y, 0),
      height: foot.p.y - low,
      // Every sole vertex from the ankle, foot flat: the lowest of them, turned by a pitch, sets the ankle height.
      sole: sole.map((v) => v.clone().sub(foot.p)),
    }];
  }));

}

// Two-bone IK in the object frame: thigh, shin and foot for an ankle target and a foot pitch. The knee bends forward.
function legPoser(leg) {
  return function legPose(side, hip, ankle, pitch) {
    const l = leg[side], axis = ankle.clone().sub(hip);
    const r = THREE.MathUtils.clamp(axis.length(), Math.abs(l.upper - l.lower) + 1e-6, l.upper + l.lower - 1e-6);
    axis.normalize();
    const along = (l.upper ** 2 - l.lower ** 2 + r * r) / (2 * r), height = Math.sqrt(Math.max(0, l.upper ** 2 - along * along));
    const forward = new THREE.Vector3(1, 0, 0).addScaledVector(axis, -axis.x).normalize();
    const knee = hip.clone().addScaledVector(axis, along).addScaledVector(forward, height), end = hip.clone().addScaledVector(axis, r);
    const thigh = align(l.thighAxis, AXIS_Z, knee.clone().sub(hip), AXIS_Z).multiply(l.thighQ);
    const shin = align(l.shinAxis, AXIS_Z, end.clone().sub(knee), AXIS_Z).multiply(l.shinQ);
    const footQ = new THREE.Quaternion().setFromAxisAngle(AXIS_Z, pitch).multiply(l.footQ);
    return [{ p: hip, q: thigh }, { p: knee, q: shin }, { p: end, q: footQ }];
  }
}

// object: a placed original actor (its walker answers userData.updateWalk), drawn at any time and place; it is posed
// while the reference is built, so draw the scene again afterwards. speed: route speed (m/s) of the actor; phase: its
// walking phase (walkingPhase(id) in web/walking.js).
export function createGaitReference(object, { gait = 'walk', speed, phase = 0 } = {}) {
  const params = GAITS[gait] ?? fail(`Marcha desconhecida: ${gait}.`);
  if (!(Number.isFinite(speed) && speed > .05)) fail('A referência precisa da velocidade da rota (m/s).');
  const walker = object.children.find((child) => child.userData.updateWalk) ?? fail('O ator precisa de um manequim original com passada.');
  object.updateWorldMatrix(true, true);
  const scale = object.getWorldScale(new THREE.Vector3());
  if (Math.abs(scale.x - 1) + Math.abs(scale.y - 1) + Math.abs(scale.z - 1) > 1e-6) fail('A passada física exige o ator em escala 1.');
  const place = { p: object.getWorldPosition(new THREE.Vector3()), q: object.getWorldQuaternion(new THREE.Quaternion()) };
  const unplace = place.q.clone().invert();
  const toLocal = (v) => v.clone().sub(place.p).applyQuaternion(unplace);
  const capture = (distance, moving) => {
    walker.userData.updateWalk(distance, phase, moving, gait);
    return captureSegments(object).segments.map((s) => ({ p: toLocal(new THREE.Vector3(...s.position)), q: unplace.clone().multiply(new THREE.Quaternion(...s.quaternion)) }));
  };

  // Standing: leg geometry, rest frames and the soles.
  const rest = capture(0, false);
  const at = (list, name) => list[INDEX.get(name)];
  const pelvisRest = at(rest, 'pelvis');
  const soles = footVertices(object, toLocal);
  const leg = legsOf(rest, soles);

  // Procedural pose by gait phase φ (left or right heel strike where that foot reaches furthest forward): the pelvis in
  // the object frame and every upper segment relative to the pelvis.
  const table = Array.from({ length: SAMPLES }, (_, k) => {
    const pose = capture((k / SAMPLES + .25 - phase) * params.stride, true), pelvis = pose[0], inverse = pelvis.q.clone().invert();
    return { pelvis, feet: SIDES.map((side) => at(pose, 'foot' + side).p.x), relative: pose.map((s) => ({ p: s.p.clone().sub(pelvis.p).applyQuaternion(inverse), q: inverse.clone().multiply(s.q) })) };
  });
  walker.userData.updateWalk(0, phase, false, gait);
  const strike = { L: table[0].feet[0] > table[0].feet[1] ? 0 : .5 };
  strike.R = frac(strike.L + .5);
  const cycle = params.stride / speed, D = params.duty;
  const sample = (phi, pick) => {
    const x = frac(phi) * SAMPLES, k = Math.floor(x), u = x - k;
    return pick(table[k], table[(k + 1) % SAMPLES], u);
  };

  // Where each foot is, by gait phase, relative to the pelvis's spot on the route (object frame): its ankle, its pitch
  // and whether it bears weight. Feet land under their hip at mid-stance, a little inside it.
  const plantX = (side, n) => (n + strike[side] + D / 2) * params.stride + pelvisRest.p.x + leg[side].hipObject.x;
  const ankleAt = (side, pivot, n, pitch) => {
    const l = leg[side], turn = new THREE.Quaternion().setFromAxisAngle(AXIS_Z, pitch);
    const base = new THREE.Vector3(plantX(side, n), l.height, (pelvisRest.p.z + l.hipObject.z) * NARROW);
    if (!pivot) return base;
    // Turn about the heel or the toe, then rest the lowest real sole vertex on the floor.
    const ankle = base.clone().add(l[pivot]).add(l[pivot].clone().negate().applyQuaternion(turn));
    return ankle.setY(-Math.min(...l.sole.map((v) => v.clone().applyQuaternion(turn).y)));
  };
  // A foot at gait phase φ (object frame, the pelvis at φ·stride): its last stance began `shift` whole cycles away.
  function foot(side, phi) {
    const s = frac(phi - strike[side]), shift = phi - strike[side] - s;
    if (s < D) {
      const u = s / D;
      if (u < params.flat) {
        const pitch = params.strike * (1 - smooth5(u / params.flat));
        return { ankle: ankleAt(side, 'heel', shift, pitch), pitch, stance: true, u };
      }
      if (u < params.roll) return { ankle: ankleAt(side, null, shift, 0), pitch: 0, stance: true, u };
      const pitch = -params.off * smooth5((u - params.roll) / (1 - params.roll));
      return { ankle: ankleAt(side, 'toe', shift, pitch), pitch, stance: true, u };
    }
    const u = (s - D) / (1 - D), w = smooth5(u);
    const from = ankleAt(side, 'toe', shift, -params.off), to = ankleAt(side, 'heel', shift + 1, params.strike);
    // Lift and set down at rest: the ankle's height bump has no vertical speed at either end (the heel lands softly).
    const ankle = from.clone().lerp(to, w).setY(THREE.MathUtils.lerp(from.y, to.y, w) + params.clearance * Math.sin(Math.PI * u) ** 2);
    return { ankle, pitch: THREE.MathUtils.lerp(-params.off, params.strike, w), stance: false, u };
  }

  // Pelvis height by phase. Walk: the highest the legs on the floor (and the swing leg reaching for its heel strike)
  // allow with the least knee flexion, lowered until the floor can carry it: vertical acceleration between −0.9 g and
  // +2 g. Run: the spring-mass bounce, its touchdown height the highest both ends of the stance allow.
  const pelvisX = (phi) => phi * params.stride + pelvisRest.p.x;
  const reach = (side, ankle, phi, knee = params.knee) => {
    const l = leg[side], r = Math.sqrt(l.upper ** 2 + l.lower ** 2 + 2 * l.upper * l.lower * Math.cos(knee));
    const { p, q } = sample(phi, (a, b, u) => ({ p: a.pelvis.p.clone().lerp(b.pelvis.p, u), q: a.pelvis.q.clone().slerp(b.pelvis.q, u) }));
    const hip = l.hip.clone().applyQuaternion(q);
    const dx = pelvisX(phi) + hip.x - ankle.x, dz = p.z + hip.z - ankle.z;
    return ankle.y + Math.sqrt(Math.max(0, r * r - dx * dx - dz * dz)) - hip.y;
  };
  let heights;
  if (gait === 'walk') {
    // As high as the legs on the floor (and the swing leg reaching for its heel strike) allow with the least knee
    // flexion, coming down no faster than the floor lets it (vertical acceleration at least -0.8 g): the highest such
    // curve under the envelope. A fixed bob under the envelope's lowest point kept the stance knee at 50°.
    const envelope = Array.from({ length: SAMPLES }, (_, k) => Math.min(...SIDES.map((side) => {
      const f = foot(side, k / SAMPLES);
      return f.stance || f.u > .6 ? reach(side, f.ankle, k / SAMPLES) : Infinity;
    })));
    const fall = .5 * GRAVITY * (cycle / SAMPLES) ** 2;
    heights = envelope.map((h) => (Number.isFinite(h) ? h : Math.max(...envelope.filter(Number.isFinite))));
    for (let pass = 0; pass < 20 * SAMPLES; pass++) {
      let moved = 0;
      for (let k = 0; k < SAMPLES; k++) {
        const cap = (heights[(k + SAMPLES - 1) % SAMPLES] + heights[(k + 1) % SAMPLES]) / 2 + fall / 2;
        if (heights[k] > cap + 1e-12) { moved = Math.max(moved, heights[k] - cap); heights[k] = cap; }
      }
      if (moved < 1e-9) break;
    }
    heights = heights.map((h) => h - .003);
  } else {
    const ts = D * cycle, tf = (.5 - D) * cycle;
    if (!(tf > 0)) fail('A corrida precisa de voo: duty abaixo de 0,5.');
    const peak = Math.PI / 2 * (ts + tf) / ts, vtd = -GRAVITY * tf / 2;
    // Height over one step from touchdown: stance then flight (relative to the touchdown height).
    const rise = (t) => {
      if (t <= ts) {
        const u = t / ts;
        return vtd * t + GRAVITY * ts * ts * (peak * (u / Math.PI - Math.sin(Math.PI * u) / Math.PI ** 2) - u * u / 2);
      }
      const t2 = t - ts;
      return rise(ts) - vtd * t2 - GRAVITY * t2 * t2 / 2;
    };
    const top = Math.min(...SIDES.flatMap((side) => [0, D - 1e-9].map((s) => {
      const phi = s + strike[side], f = foot(side, phi);
      return reach(side, f.ankle, phi) - rise(s * cycle);
    })));
    heights = Array.from({ length: SAMPLES }, (_, k) => {
      const phi = k / SAMPLES, s = frac(phi - strike.L) % .5;
      return top + rise(s * cycle);
    });
  }
  const pelvisHeight = (phi) => sample(phi, () => {
    const x = frac(phi) * SAMPLES, k = Math.floor(x), u = x - k;
    return THREE.MathUtils.lerp(heights[k], heights[(k + 1) % SAMPLES], u);
  });

  const legPose = legPoser(leg);

  // The 17 segments at gait phase φ, in the object frame, the pelvis on the route at distance travelled = 0 of φ.
  function local(phi) {
    const proc = sample(phi, (a, b, u) => ({
      pelvis: { p: a.pelvis.p.clone().lerp(b.pelvis.p, u), q: a.pelvis.q.clone().slerp(b.pelvis.q, u) },
      relative: a.relative.map((s, i) => ({ p: s.p.clone().lerp(b.relative[i].p, u), q: s.q.clone().slerp(b.relative[i].q, u) })),
    }));
    const pelvis = { p: new THREE.Vector3(pelvisX(frac(phi)), pelvisHeight(phi), proc.pelvis.p.z), q: proc.pelvis.q };
    const out = proc.relative.map((s) => ({ p: s.p.clone().applyQuaternion(pelvis.q).add(pelvis.p), q: pelvis.q.clone().multiply(s.q) }));
    const feet = {};
    for (const side of SIDES) {
      const f = foot(side, frac(phi));
      const hip = leg[side].hip.clone().applyQuaternion(pelvis.q).add(pelvis.p);
      legPose(side, hip, f.ankle, f.pitch).forEach((s, i) => { out[INDEX.get(LEGS[i] + side)] = s; });
      feet[side] = { stance: f.stance, u: f.u, pitch: f.pitch };
    }
    return { segments: out, feet };
  }

  return {
    gait, params, cycle, strike, leg,
    // Gait phase of a travelled distance (the walk state of web/scene.js), and a distance with a given phase.
    phase: (distance) => frac(distance / params.stride + phase - .25),
    distance: (phi) => (phi + .25 - phase) * params.stride,
    // The 17 segments (captureSegments order and frames, world) for an actor placed at position and quaternion (its
    // route point and heading) after `distance` travelled; feet: {L, R} with stance and progress.
    frames({ position, quaternion, distance }) {
      const phi = this.phase(distance), { segments, feet } = local(phi);
      const p = new THREE.Vector3(...position), q = new THREE.Quaternion(...quaternion);
      return {
        phase: phi, feet,
        segments: segments.map((s, i) => ({ name: SEGMENTS[i].name, position: s.p.clone().sub(new THREE.Vector3(phi * params.stride, 0, 0)).applyQuaternion(q).add(p).toArray(),
          quaternion: q.clone().multiply(s.q).toArray() })),
      };
    },
    // Standing pose (the walker at rest), world frames for that placement.
    standing({ position, quaternion }) {
      const p = new THREE.Vector3(...position), q = new THREE.Quaternion(...quaternion);
      return rest.map((s, i) => ({ name: SEGMENTS[i].name, position: s.p.clone().applyQuaternion(q).add(p).toArray(), quaternion: q.clone().multiply(s.q).toArray() }));
    },
    // Joint targets by phase: each segment's rotation relative to its parent (the pelvis's is in the object frame).
    relative(phi) {
      const { segments, feet } = local(phi);
      return { feet, rotations: segments.map((s, i) => (SEGMENTS[i].parent === null ? s.q.clone() : segments[INDEX.get(SEGMENTS[i].parent)].q.clone().invert().multiply(s.q))) };
    },
    legPose,
    pelvisHeight,
  };
}

// A standing actor (no route): the walker at rest, both feet on the floor, with the same interface as a gait
// reference (frames, standing, relative, phase), so one controller holds or steps it.
export function createStandReference(object, { phase = 0 } = {}) {
  const walker = object.children.find((child) => child.userData.updateWalk) ?? fail('O ator precisa de um manequim original.');
  object.updateWorldMatrix(true, true);
  const place = { p: object.getWorldPosition(new THREE.Vector3()), q: object.getWorldQuaternion(new THREE.Quaternion()) };
  const unplace = place.q.clone().invert();
  walker.userData.updateWalk(0, phase, false, 'walk');
  const toLocal = (v) => v.clone().sub(place.p).applyQuaternion(unplace);
  const rest = captureSegments(object).segments.map((s) => ({ p: toLocal(new THREE.Vector3(...s.position)), q: unplace.clone().multiply(new THREE.Quaternion(...s.quaternion)) }));
  const leg = legsOf(rest, footVertices(object, toLocal));
  const world = ({ position, quaternion }) => {
    const p = new THREE.Vector3(...position), q = new THREE.Quaternion(...quaternion);
    return rest.map((s, i) => ({ name: SEGMENTS[i].name, position: s.p.clone().applyQuaternion(q).add(p).toArray(), quaternion: q.clone().multiply(s.q).toArray() }));
  };
  const feet = { L: { stance: true, u: 0, pitch: 0 }, R: { stance: true, u: 0, pitch: 0 } };
  return {
    gait: 'stand', params: { stride: 1, duty: 1, clearance: .06, strike: .08 }, cycle: Infinity, strike: { L: 0, R: .5 }, leg, legPose: legPoser(leg),
    phase: () => 0, distance: () => 0,
    frames(placement) { return { phase: 0, feet, segments: world(placement) }; },
    standing: world,
    relative() {
      return { feet, rotations: rest.map((s, i) => (SEGMENTS[i].parent === null ? s.q.clone() : rest[INDEX.get(SEGMENTS[i].parent)].q.clone().invert().multiply(s.q))) };
    },
  };
}
