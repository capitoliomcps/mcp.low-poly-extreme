import { owner, skins } from '../web/ual-rig.js';
// Physics of the 0.18 pair interaction: two original actors in one Rapier world, 17 rigid segments each
// (web/body-segments.js) with convex hulls of their own vertices, spherical joints driven by explicit muscles that hold
// the pose against gravity, and the right palms in support (web/pair-support.js). Actor A pushes. While an actor
// stands, its feet are anchored; they hold only what the floor could: when the centre of pressure they need leaves the
// soles, or friction would not hold, the actor takes a guided step (if allowed) or stands on free feet, by contact and
// friction alone, until it settles again or goes down. Baked offline at 960 Hz and sampled at 60 Hz from `at`; the
// viewer only replays it. Engine axes (three.js world, Y up), metres, seconds, newtons. The output is a pure function
// of the scene.
// 0.19 adds body_interaction.multicontact (absent, the output is the 0.18 one, byte for byte): padded regions with
// compression, friction and self-collision (scripts/pair-contacts.mjs), bilateral support ('brace'), letting go at
// `release`, ligament stops at the joints, and the contacts and events of the track.
import { floorRecorder } from './motion-review.mjs';
import R from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { engine } from './node-scene.mjs';
import { SEGMENTS, captureSegments, segmentTransition } from '../web/body-segments.js';
import { GESTURES, pairSupport, supportPoint } from '../web/pair-support.js';
import { REGIONS, createContacts, insetHull, padShape } from './pair-contacts.mjs';

export const PAIR_SCHEMA = 1;
export const HZ = 960;
const PER_SAMPLE = HZ / 60;
const GRAVITY = 9.81;
export const PUSH_SECONDS = .4;
const PUSH_RAMP = .05;
// Muscle of the joint above each segment: stiffness (N·m/rad) and strength (N·m) at full activation.
const MUSCLES = {
  abdomen: [3600, 400], thorax: [3600, 400], neck: [400, 60], head: [150, 30],
  upper_arm: [400, 100], forearm: [250, 70], hand: [60, 20],
  thigh: [4800, 400], shin: [4800, 400], foot: [2400, 250],
};
// Share of each muscle left with zero activation (joint capsule, ligaments) and the tone kept while falling.
const PASSIVE = .05, FALL_TONE = .35;
// Guided step: swing time, foot lift, steps allowed, shortest and longest step (m).
export const STEP = { seconds: .32, lift: .05, max: 2, shortest: .12, longest: .5 };
// The anchored feet hold while the floor could: support runs out when it would slip for SLIP s, or when the centre of
// pressure they need leaves the soles by TIP_MARGIN for TIP s (a foot cannot pull). The capture point aims the step.
const SLIP = .03, TIP_MARGIN = .01, TIP = .05;
// Free feet anchor again after resting this long; a fall is a trunk tilted past this angle (or a pelvis gone low).
const REANCHOR = .25, FALL_TILT = 35 * Math.PI / 180;
// Damping ratio of the whole body swaying over its anchored ankles. Each joint's own damping is bounded by its light
// segments, far below what a 70 kg pendulum needs; the ankles damp that mode from the velocity of the centre of mass.
// Near-critical damping at full activation, less for a relaxed actor.
const SWAY = 1;
// 0.16 palm pad, for the visual depth only.
const PAD = { stiffness: 2400, cap: .004 };
// Solver passes, internal PGS iterations, contact natural frequency (Hz), allowed penetration and prediction (m).
export const SOLVER = { iterations: 12, internal: 2, contact_hz: 150, allowed: 1e-4, prediction: .004 };
// Multicontact (0.19). Ligament stop: a passive cone (degrees) about the authored standing pose, never tighter than the
// pose at the transition plus LIMIT_MARGIN; past it a spring and damper of a fifth of each axis's stability budget.
const LIMITS_DEG = { abdomen: 30, thorax: 30, neck: 50, head: 45, upper_arm: 130, forearm: 130, hand: 75, thigh: 100, shin: 130, foot: 45 };
const LIMIT_MARGIN = 15 * Math.PI / 180, LIMIT_HYSTERESIS = 2 * Math.PI / 180, LIMIT_SHARE = .2;
// Letting go: the arms return to the standing pose over this long.
export const LET_GO_SECONDS = .9;
const ARMS = new Set(['upper_arm', 'forearm', 'hand']);
// Collision groups: a padded core meets bodies only and its full skin only the floor (an arm on the floor stays rigid,
// as in 0.18); every other hull, the feet included, meets both.
const groups = (member, filter) => (member << 16) | filter;
const [CORE, SKIN, FLOOR] = [1, 2, 4];
const GROUPS = { core: groups(CORE, CORE), skin: groups(SKIN, FLOOR), rigid: groups(CORE, CORE | FLOOR), floor: groups(FLOOR, CORE | SKIN) };
const INDEX = new Map(SEGMENTS.map(({ name }, i) => [name, i]));
const OWNER = new Map(SEGMENTS.flatMap(({ bones }, i) => bones.map((bone) => [bone, i])));
const UP = new THREE.Vector3(0, 1, 0);

const v3 = ({ x, y, z }) => new THREE.Vector3(x, y, z);
const q4 = ({ x, y, z, w }) => new THREE.Quaternion(x, y, z, w);
const xyz = ({ x, y, z }) => ({ x, y, z });
const flat = (v) => v.clone().setY(0);
const round = (value) => +value.toFixed(7) || 0; // no -0: the track is plain JSON

// Rotation vector of a unit quaternion (axis × angle, the shorter way round), robust near zero.
function rotationVector(q) {
  const sine = Math.hypot(q.x, q.y, q.z), sign = q.w < 0 ? -1 : 1;
  const factor = sine < 1e-12 ? 2 * sign : 2 * sign * Math.atan2(sine, Math.abs(q.w)) / sine;
  return new THREE.Vector3(q.x * factor, q.y * factor, q.z * factor);
}

function fail(message) { throw new Error(message); }

// The interaction block, checked against the scene. Every refusal names what to change.
export function readInteraction(spec) {
  const input = spec?.body_interaction ?? fail('A cena não tem body_interaction.');
  const { actors, at, activation = [1, 1], allow_step: allowStep = [false, false], push = 0, friction = .8 } = input;
  if (!Array.isArray(actors) || actors.length !== 2 || actors[0] === actors[1]) fail('Informe dois atores distintos em actors.');
  const entries = actors.map((id) => spec.objects?.find((object) => object.id === id));
  entries.forEach((entry, i) => {
    if (!entry || entry.kind !== 'actor') fail(`O ator ${actors[i]} não existe na cena.`);
    if (!['male', 'female', 'universal_pro', 'universal_male', 'universal_female'].includes(entry.actor?.model ?? 'universal_pro')) fail(`O ator ${actors[i]} precisa ser um manequim UAL.`);
    if (entry.keyframes?.length || entry.actor?.motion || (entry.actor?.pose ?? 'standing') !== 'standing' || entry.captured_walk) {
      fail(`O ator ${actors[i]} precisa estar em pé e parado: retire keyframes, motion e passada.`);
    }
  });
  if (spec.soft_contact || spec.fall) fail('Use body_interaction sem soft_contact ou fall na mesma cena.');
  const end = ((spec.animation?.frames ?? 120) - 1) / (spec.animation?.fps ?? 24);
  if (!(Number.isFinite(at) && at > 0 && at < end && end - at <= 12)) fail('Use at maior que zero, antes do fim e com até 12 s de física.');
  if (!(Array.isArray(activation) && activation.length === 2 && activation.every((x) => Number.isFinite(x) && x >= 0 && x <= 1))) {
    fail('activation precisa de dois valores entre 0 e 1.');
  }
  if (!(Array.isArray(allowStep) && allowStep.length === 2 && allowStep.every((x) => typeof x === 'boolean'))) fail('allow_step precisa de dois valores booleanos.');
  if (!(Number.isFinite(friction) && friction >= .1 && friction <= 2)) fail('Use friction entre 0,1 e 2.');
  if (!(Number.isFinite(push) && push >= 0 && push <= .9 * friction * 70 * GRAVITY)) fail('push precisa caber no atrito dos pés de A: entre 0 e 0,9·μ·m·g.');
  const [a, b] = entries.map((entry) => entry.location ?? [0, 0, 0]);
  const [left, right] = a[0] < b[0] ? entries : [entries[1], entries[0]];
  const facing = (entry, yaw) => Math.abs(((((entry.rotation_z ?? 0) - yaw) % 360) + 540) % 360 - 180) <= 15;
  if (Math.abs(a[1] - b[1]) > .05 || a[2] || b[2] || !facing(left, 0) || !facing(right, 180)) {
    fail('Ponha os dois atores no piso, frente a frente ao longo de X, como em contato-palmas.');
  }
  const gap = Math.abs(a[0] - b[0]) / Math.min(...entries.map((entry) => entry.scale?.[0] ?? 1));
  if (gap < .6 || gap > .86) fail('Afaste os atores entre 0,60 e 0,86 m para que as palmas se alcancem.');
  const point = input.point ?? supportPoint(entries);
  const multicontact = input.multicontact == null ? null : readMulticontact(input.multicontact, at, end);
  return { actors, at, activation, allowStep, push, friction, point, end, multicontact };
}

// The 0.19 multicontact block (scene_spec.MultiContact) with its defaults. release: source seconds, or null.
function readMulticontact(input, at, end) {
  const { stiffness = [2400, 2400], damping = .5, static_friction: stick = .8, dynamic_friction: slide = .55, gesture = 'palms', release = null } = input;
  if (!(Array.isArray(stiffness) && stiffness.length === 2 && stiffness.every((k) => Number.isFinite(k) && k >= 250 && k <= 12000))) {
    fail('multicontact.stiffness precisa de dois valores entre 250 e 12000 N/m.');
  }
  if (!(Number.isFinite(damping) && damping >= 0 && damping <= 1)) fail('multicontact.damping precisa ficar entre 0 e 1.');
  if (!(Number.isFinite(stick) && stick >= 0 && stick <= 2)) fail('multicontact.static_friction precisa ficar entre 0 e 2.');
  if (!(Number.isFinite(slide) && slide >= 0 && slide <= stick)) fail('O atrito dinâmico deve ficar entre 0 e o estático.');
  if (!GESTURES.includes(gesture)) fail(`Gesto de apoio desconhecido: ${gesture}. Use palms ou brace.`);
  if (release !== null && !(Number.isFinite(release) && release > at && release <= end)) {
    fail('A soltura deve ocorrer após o início do contato e dentro da cena.');
  }
  return { stiffness, damping, static_friction: stick, dynamic_friction: slide, gesture, release };
}

// Each segment's vertices in its own frame, as drawn now: the points of its convex hull.
function hullPoints(object, segments) {
  const frames = segments.map((s) => [new THREE.Vector3(...s.position), new THREE.Quaternion(...s.quaternion).invert()]);
  const points = segments.map(() => []), vertex = new THREE.Vector3();
  for (const mesh of skins(object)) for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    const s = OWNER.get(owner(mesh, i));
    mesh.getVertexPosition(i, vertex).applyMatrix4(mesh.matrixWorld);
    points[s].push(...vertex.sub(frames[s][0]).applyQuaternion(frames[s][1]).toArray());
  }
  return points.map((list) => new Float32Array(list));
}

// Convex hull of 2D points (monotone chain), counter-clockwise.
function hull2d(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => list.reduce((chain, p) => {
    while (chain.length >= 2 && cross(chain.at(-2), chain.at(-1), p) <= 0) chain.pop();
    chain.push(p);
    return chain;
  }, []);
  const lower = half(sorted), upper = half([...sorted].reverse());
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

// Signed distance from a point to a convex polygon (counter-clockwise in x, z): negative inside.
function outside(polygon, [x, y]) {
  if (polygon.length < 3) return Infinity;
  let inside = true, nearest = Infinity;
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length], [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    if (dx * (y - a[1]) - dy * (x - a[0]) < 0) inside = false;
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    nearest = Math.min(nearest, Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy));
  });
  return inside ? -nearest : nearest;
}

// multicontact: the 0.19 block or null. Its padded segments collide by their inset core (scripts/pair-contacts.mjs)
// and keep their full hull as the pad surface and, except the feet, as a skin that meets only the floor.
function buildActor(world, id, state, points, activation, allowStep, friction, anchored, multicontact) {
  const level = PASSIVE + (1 - PASSIVE) * activation;
  const parts = [];
  state.segments.forEach((s, k) => {
    const [qx, qy, qz, qw] = s.quaternion, [wx, wy, wz] = s.angular_velocity;
    const rotation = { x: qx, y: qy, z: qz, w: qw };
    const foot = s.name.startsWith('foot');
    const body = world.createRigidBody((anchored && foot ? R.RigidBodyDesc.kinematicPositionBased() : R.RigidBodyDesc.dynamic())
      .setTranslation(...s.position).setRotation(rotation)
      .setLinvel(...s.linear_velocity).setAngvel({ x: wx, y: wy, z: wz }).setCcdEnabled(true));
    const hull = R.ColliderDesc.convexHull(multicontact ? insetHull(points[k], s) : points[k]) ?? fail(`O segmento ${s.name} não forma um casco convexo.`);
    const collider = world.createCollider(hull.setDensity(0).setFriction(friction)
      .setActiveHooks(R.ActiveHooks.FILTER_CONTACT_PAIRS), body);
    const center = new THREE.Vector3(...s.box.center);
    body.setAdditionalMassProperties(s.mass_kg, xyz(center), xyz(new THREE.Vector3(...s.inertia_kgm2)), { x: 0, y: 0, z: 0, w: 1 }, true);
    const part = { name: s.name, kind: s.name.replace(/[LR]$/, ''), body, collider, mass: s.mass_kg, center, principal: s.inertia_kgm2 };
    if (multicontact) {
      const skin = REGIONS[part.kind] && !foot;
      collider.setCollisionGroups(skin ? GROUPS.core : GROUPS.rigid);
      if (skin) part.skin = world.createCollider(R.ColliderDesc.convexHull(points[k]).setDensity(0).setFriction(friction).setCollisionGroups(GROUPS.skin), body);
      Object.assign(part, padShape(points[k]));
      // Rapier applies additional mass properties at the next step: until then mass, inertia and centre of mass read
      // zero and impulses are lost, so the pads would see infinite inverse masses on tick 0. (0.18 keeps its tick 0.)
      body.recomputeMassPropertiesFromColliders();
    }
    if (foot) {
      // The sole: the hull points within 15 mm of the lowest one, as drawn at the transition.
      const q = q4(rotation), turned = [];
      for (let i = 0; i < points[k].length; i += 3) turned.push(new THREE.Vector3(points[k][i], points[k][i + 1], points[k][i + 2]).applyQuaternion(q));
      const low = Math.min(...turned.map((p) => p.y));
      part.sole = turned.filter((p) => p.y < low + .015).map((p) => p.applyQuaternion(q.clone().invert()));
    }
    const parent = s.parent === null ? null : parts[INDEX.get(s.parent)];
    if (parent) {
      const [parentRotation, origin] = [q4(parent.body.rotation()), v3(parent.body.translation())];
      part.parent = parent;
      part.anchor = new THREE.Vector3(...s.position).sub(origin).applyQuaternion(parentRotation.clone().invert());
      world.createImpulseJoint(R.JointData.spherical(xyz(part.anchor), { x: 0, y: 0, z: 0 }), parent.body, body, true).setContactsEnabled(false);
      part.target = parentRotation.invert().multiply(q4(body.rotation()));
      // Explicit muscles stay stable while k·dt²/I and d·dt/I stay small on every axis. Twisting a limb about its own
      // length moves far less inertia than bending it, so each principal axis of the segment gets its own gains: the
      // segment's inertia about the joint on that axis (parallel axes), in series with the parent's smallest principal
      // inertia (its twist, when the joint lies on its axis; the shin's when the foot is anchored).
      const principal = s.inertia_kgm2, lever = center.lengthSq();
      const other = Math.min(...parent.principal);
      const [stiffness, strength] = MUSCLES[part.kind];
      const axes = ['x', 'y', 'z'].map((axis, i) => {
        const own = principal[i] + s.mass_kg * (lever - center[axis] ** 2), inertia = own * other / (own + other);
        const k = Math.min(stiffness, .4 * inertia * HZ * HZ);
        return [level * k, level * Math.min(3 * Math.sqrt(k * inertia), .4 * inertia * HZ), inertia];
      });
      part.k = new THREE.Vector3(...axes.map(([k]) => k));
      part.d = new THREE.Vector3(...axes.map(([, d]) => d));
      part.inertia = new THREE.Vector3(...axes.map(([, , inertia]) => inertia));
      part.strength = level * strength;
      part.gain = 1;
    }
    parts.push(part);
  });
  const feet = ['footL', 'footR'].map((name) => parts[INDEX.get(name)]);
  const mass = parts.reduce((sum, part) => sum + part.mass, 0);
  const actor = { id, parts, feet, mass, activation, allowStep, pelvis: parts[0], palm: parts[INDEX.get('handR')],
    phase: 'support', reaction: 'support', anchored, steps: 0, slipFor: 0, tipFor: 0, stepping: null,
    floorForce: new THREE.Vector3(0, mass * GRAVITY, 0), floorMoment: null, previous: null, spin: null };
  actor.height = centerOfMass(actor).center.y;
  actor.start = actor.pelvis.body.translation().y;
  // Facing: from the pelvis toward the palm (both palms in brace), on the floor.
  const reach = multicontact?.gesture === 'brace'
    ? v3(parts[INDEX.get('handL')].body.translation()).add(v3(actor.palm.body.translation())).multiplyScalar(.5) : v3(actor.palm.body.translation());
  actor.forward = flat(reach.sub(v3(actor.pelvis.body.translation()))).normalize();
  actor.upright = v3(parts[INDEX.get('neck')].body.translation()).sub(v3(actor.pelvis.body.translation()));
  return actor;
}

function centerOfMass(actor) {
  const center = new THREE.Vector3(), velocity = new THREE.Vector3();
  for (const { body, mass } of actor.parts) {
    center.addScaledVector(v3(body.worldCom()), mass);
    velocity.addScaledVector(v3(body.linvel()), mass);
  }
  return { center: center.divideScalar(actor.mass), velocity: velocity.divideScalar(actor.mass) };
}

// Angular momentum of the whole actor about the world origin.
function angularMomentum(actor) {
  const total = new THREE.Vector3();
  for (const { body, mass } of actor.parts) {
    const q = q4(body.rotation()), inertia = body.principalInertia();
    const spin = v3(body.angvel()).applyQuaternion(q.clone().invert());
    total.add(v3(body.worldCom()).cross(v3(body.linvel()).multiplyScalar(mass)))
      .add(new THREE.Vector3(spin.x * inertia.x, spin.y * inertia.y, spin.z * inertia.z).applyQuaternion(q));
  }
  return total;
}

function soleHeight(foot) {
  const [p, q] = [v3(foot.body.translation()), q4(foot.body.rotation())];
  return Math.min(...foot.sole.map((local) => local.clone().applyQuaternion(q).add(p).y));
}

// The soles of the anchored feet on the floor.
function supportPolygon(actor) {
  const points = [];
  actor.feet.forEach((foot) => {
    if (actor.stepping?.foot === foot) return;
    const [p, q] = [v3(foot.body.translation()), q4(foot.body.rotation())];
    for (const local of foot.sole) {
      const w = local.clone().applyQuaternion(q).add(p);
      points.push([w.x, w.z]);
    }
  });
  return points.length >= 3 ? hull2d(points) : [];
}

// Muscle torque on a segment (its parent takes the opposite): the held pose, plus the static torque that keeps that
// pose against gravity (staticHolds, carried in the parent's frame), within the muscle's strength.
function muscleTorque(part) {
  const parent = part.parent.body, body = part.body;
  const rotation = q4(body.rotation()), local = rotation.clone().invert();
  const error = rotationVector(q4(parent.rotation()).multiply(part.target).multiply(local)).applyQuaternion(local);
  const rate = v3(parent.angvel()).sub(v3(body.angvel())).applyQuaternion(local);
  const torque = error.multiply(part.k).add(rate.multiply(part.d)).multiplyScalar(part.gain).applyQuaternion(rotation);
  if (part.hold) torque.addScaledVector(part.hold.clone().applyQuaternion(q4(parent.rotation())), part.gain);
  return torque.clampLength(0, part.strength * part.gain);
}

function applyMuscles(actor, dt) {
  for (const part of actor.parts) {
    if (!part.parent) continue;
    const torque = muscleTorque(part);
    part.body.applyTorqueImpulse(xyz(torque.clone().multiplyScalar(dt)), true);
    part.parent.body.applyTorqueImpulse(xyz(torque.multiplyScalar(-dt)), true);
  }
}

// Guided step: the foot lifts and lands beyond the capture point along an arc, keeping its orientation, and the whole
// leg is guided with it (two-bone IK from the hip where the pelvis has it now), so it keeps carrying its share of the
// body during the swing. Muscles of a free swing leg cannot carry it (the body falls toward the lifted foot) and a foot
// pulled by forces lands hard (up to 19 mm into the floor in the stress runs).
function startStep(actor, center, capture, t) {
  const feet = actor.feet.map((foot) => flat(v3(foot.body.translation())));
  const middle = feet[0].clone().add(feet[1]).multiplyScalar(.5);
  const direction = capture.clone().sub(flat(center));
  if (direction.lengthSq() < 1e-8) direction.copy(capture).sub(middle);
  direction.normalize();
  // Swing the foot on the side the body is falling to; straight back or forward, the right one as in 0.16.
  const side = feet[1].clone().sub(feet[0]);
  const index = Math.abs(direction.dot(side.clone().normalize())) > .3 ? (direction.dot(side) > 0 ? 1 : 0) : 1;
  const foot = actor.feet[index];
  const length = Math.min(STEP.longest, Math.max(STEP.shortest, 1.3 * capture.clone().sub(middle).dot(direction) + .05));
  const shin = foot.parent, thigh = shin.parent;
  const [hip, knee, ankle] = [thigh, shin, foot].map((part) => v3(part.body.translation()));
  // Preserve the flexion of the UAL knee, including at full extension.
  const bend = actor.forward.clone();
  actor.stepping = { foot, shin, thigh, from: ankle, to: ankle.clone().addScaledVector(direction, length), started: t,
    maxReach: ankle.distanceTo(hip), rotation: foot.body.rotation(), upper: knee.distanceTo(hip), lower: ankle.distanceTo(knee), bend: bend.normalize(),
    thighRest: q4(thigh.body.rotation()), shinRest: q4(shin.body.rotation()),
    thighAxis: knee.clone().sub(hip).normalize(), shinAxis: ankle.clone().sub(knee).normalize() };
  for (const part of [thigh, shin]) part.body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
  for (const part of [thigh, shin, foot]) part.gain = 0;
  actor.phase = 'step';
  actor.steps++;
  if (actor.reaction === 'support') actor.reaction = 'step';
}

function swing(actor, t) {
  const { foot, shin, thigh, from, to, rotation, started, upper, lower, bend } = actor.stepping;
  const s = Math.min(1, (t - started) / STEP.seconds);
  const goal = from.clone().lerp(to, THREE.MathUtils.smoothstep(s, 0, 1)).addScaledVector(UP, STEP.lift * Math.sin(Math.PI * s));
  const pelvis = actor.pelvis.body;
  const hip = thigh.anchor.clone().applyQuaternion(q4(pelvis.rotation())).add(v3(pelvis.translation()));
  const axis = goal.clone().sub(hip), reach = THREE.MathUtils.clamp(axis.length(), Math.abs(upper - lower) + 1e-4, Math.min(actor.stepping.maxReach, upper + lower - 1e-4));
  axis.normalize();
  const along = (upper * upper - lower * lower + reach * reach) / (2 * reach), height = Math.sqrt(Math.max(0, upper * upper - along * along));
  const side = bend.clone().addScaledVector(axis, -bend.dot(axis)).normalize();
  const knee = hip.clone().addScaledVector(axis, along).addScaledVector(side, height), ankle = hip.clone().addScaledVector(axis, reach);
  const turn = (rest, before, now) => new THREE.Quaternion().setFromUnitVectors(before, now.normalize()).multiply(rest);
  thigh.body.setNextKinematicTranslation(xyz(hip));
  thigh.body.setNextKinematicRotation(turn(actor.stepping.thighRest, actor.stepping.thighAxis, knee.clone().sub(hip)));
  shin.body.setNextKinematicTranslation(xyz(knee));
  shin.body.setNextKinematicRotation(turn(actor.stepping.shinRest, actor.stepping.shinAxis, ankle.clone().sub(knee)));
  foot.body.setNextKinematicTranslation(xyz(ankle));
  foot.body.setNextKinematicRotation(rotation);
  return s >= 1;
}

// The static torques of the body as it stands now (after a step or a recovery).
function hold(actor, gravity) {
  const holds = staticHolds({ segments: actor.parts.map((part, i) => ({ name: part.name, parent: SEGMENTS[i].parent,
    mass_kg: part.mass, box: { center: part.center.toArray() }, position: v3(part.body.translation()).toArray(),
    quaternion: q4(part.body.rotation()).toArray() })) }, gravity);
  actor.parts.forEach((part, i) => { part.hold = holds[i]; });
}

// The new stance becomes the pose the swing leg holds; the rest of the body keeps reaching for its own.
function land(actor, gravity) {
  const { foot, shin, thigh } = actor.stepping;
  for (const part of [thigh, shin]) {
    part.body.setBodyType(R.RigidBodyType.Dynamic, true);
    part.body.setLinvel(actor.pelvis.body.linvel(), true);
    part.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }
  for (const part of [thigh, shin, foot]) {
    part.gain = 1;
    part.target = q4(part.parent.body.rotation()).invert().multiply(q4(part.body.rotation()));
  }
  actor.stepping = null;
  actor.phase = 'support';
  actor.tipFor = actor.slipFor = 0;
  actor.previous = actor.spin = actor.floorMoment = null;
  hold(actor, gravity);
}

// Letting go: the feet stay on the floor by contact and friction alone, and the body keeps its muscles.
function release(actor, t) {
  for (const foot of actor.feet) {
    if (foot.body.bodyType() !== R.RigidBodyType.KinematicPositionBased) continue;
    const [velocity, spin] = [foot.body.linvel(), foot.body.angvel()];
    foot.body.setBodyType(R.RigidBodyType.Dynamic, true);
    foot.body.setLinvel(velocity, true);
    foot.body.setAngvel(spin, true);
  }
  actor.anchored = false;
  actor.released = t;
}

// Back on anchored feet once they rest flat, holding the pose the body has now.
function anchor(actor, gravity) {
  for (const foot of actor.feet) foot.body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
  actor.anchored = true;
  actor.previous = actor.spin = actor.floorMoment = null;
  actor.tipFor = actor.slipFor = 0;
  hold(actor, gravity);
}

// Falling is a body that has gone down: pelvis below three quarters of its height or trunk tilted past 35°.
function fallen(actor) {
  const trunk = v3(actor.parts[INDEX.get('neck')].body.translation()).sub(v3(actor.pelvis.body.translation()));
  return actor.pelvis.body.translation().y < .75 * actor.start || trunk.angleTo(actor.upright) > FALL_TILT;
}

function fall(actor, t) {
  release(actor, t);
  for (const part of actor.parts) part.gain = FALL_TONE;
  actor.stepping = null;
  actor.phase = 'fall';
  actor.reaction = 'fall';
}

// Phase of one actor before this tick. The partner's palm force and A's push are what acted on it last tick. With
// multicontact, palmForce is the partner's whole contact force and contactMoment its moment about the origin.
function control(actor, t, dt, gravity, friction, pushing, palmForce, pushForce, contactMoment) {
  if (actor.phase === 'fall') return;
  if (fallen(actor)) return fall(actor, t);
  if (actor.phase === 'step') {
    if (swing(actor, t)) land(actor, gravity);
    return;
  }
  if (!actor.anchored) {
    if (t - actor.released > REANCHOR && actor.feet.every((foot) => v3(foot.body.linvel()).length() < .05 && soleHeight(foot) < .005)) anchor(actor, gravity);
    return;
  }
  const { center, velocity } = centerOfMass(actor);
  // The wrench the anchored feet must take from the floor: Newton-Euler on the whole body, filtered over 20 ms.
  const spin = angularMomentum(actor);
  const rate = (now, before) => (before ? now.clone().sub(before).divideScalar(dt) : new THREE.Vector3());
  const weight = new THREE.Vector3(0, -actor.mass * gravity, 0);
  const force = rate(velocity, actor.previous).multiplyScalar(actor.mass).sub(weight).sub(palmForce).sub(pushForce);
  const moment = rate(spin, actor.spin).sub(center.clone().cross(weight))
    .sub(contactMoment ?? v3(actor.palm.body.worldCom()).cross(palmForce)).sub(v3(actor.pelvis.body.worldCom()).cross(pushForce));
  [actor.previous, actor.spin] = [velocity, spin];
  const blend = Math.min(1, dt / .02);
  actor.floorForce.lerp(force, blend);
  actor.floorMoment = actor.floorMoment ? actor.floorMoment.lerp(moment, blend) : moment;
  const normal = actor.floorForce.y;
  const slipping = normal <= 0 || Math.hypot(actor.floorForce.x, actor.floorForce.z) > friction * normal;
  actor.slipFor = slipping ? actor.slipFor + dt : 0;
  const pressure = normal > 0 ? [actor.floorMoment.z / normal, -actor.floorMoment.x / normal] : [Infinity, Infinity];
  const tipping = outside(supportPolygon(actor), pressure) > TIP_MARGIN;
  actor.tipFor = tipping ? actor.tipFor + dt : 0;
  // Sway damping at the ankles: torque against the horizontal velocity of the centre of mass, shin against anchored foot.
  const height = Math.max(.3, actor.height), stiffness = actor.feet.reduce((sum, foot) => sum + foot.k.x, 0);
  const damping = 2 * SWAY * (pushing ? .85 : 1) * (.25 + .75 * actor.activation) * Math.sqrt(Math.max(0, stiffness - actor.mass * gravity * height) * actor.mass) * height;
  const strength = actor.feet.reduce((sum, foot) => sum + foot.strength, 0);
  const sway = flat(velocity).multiplyScalar(damping).cross(UP).clampLength(0, strength).multiplyScalar(dt / actor.feet.length);
  for (const foot of actor.feet) foot.parent.body.applyTorqueImpulse(xyz(sway), true);
  if (pushing) {
    actor.tipFor = actor.slipFor = 0;
    return;
  }
  if (actor.slipFor > SLIP || actor.tipFor > TIP) {
    const capture = flat(center).addScaledVector(flat(velocity), 1 / Math.sqrt(gravity / Math.max(.3, actor.height)));
    if (actor.allowStep && actor.steps < STEP.max) startStep(actor, center, capture, t);
    else release(actor, t);
  }
}

// Ligament stop (multicontact): past its cone about the standing pose a joint meets a passive spring and damper along
// the way back, outside the muscles (it holds a limp, falling body too). report(id, kind) on entering and leaving.
function protect(actor, report) {
  for (const part of actor.parts) {
    const guard = part.guard;
    if (!guard) continue;
    const parent = part.parent.body, body = part.body, rotation = q4(body.rotation()), local = rotation.clone().invert();
    const error = rotationVector(q4(parent.rotation()).multiply(guard.rest).multiply(local));
    const over = error.length() - guard.limit;
    if (over > 0 !== guard.on && (over > 0 || over < -LIMIT_HYSTERESIS)) {
      guard.on = over > 0;
      report(`${actor.id}/${part.name}`, guard.on ? 'protect' : 'unprotect');
    }
    if (over <= 0) continue;
    const axis = error.normalize().applyQuaternion(local);
    const rate = v3(parent.angvel()).sub(v3(body.angvel())).applyQuaternion(local).dot(axis);
    const torque = axis.clone().multiply(part.inertia).multiplyScalar(LIMIT_SHARE * HZ * (over * HZ + rate)).applyQuaternion(rotation);
    body.applyTorqueImpulse(xyz(torque.clone().divideScalar(HZ)), true);
    parent.applyTorqueImpulse(xyz(torque.divideScalar(-HZ)), true);
  }
}

function energy(actor, gravity) {
  let total = 0;
  for (const { body, mass } of actor.parts) {
    const velocity = v3(body.linvel()), spin = v3(body.angvel()).applyQuaternion(q4(body.rotation()).invert());
    const inertia = body.principalInertia();
    total += .5 * mass * velocity.lengthSq() + mass * gravity * body.worldCom().y
      + .5 * (inertia.x * spin.x ** 2 + inertia.y * spin.y ** 2 + inertia.z * spin.z ** 2);
  }
  return total;
}

function newWorld(gravity, floor, friction) {
  const world = new R.World({ x: 0, y: -gravity, z: 0 });
  world.timestep = 1 / HZ;
  world.numSolverIterations = SOLVER.iterations;
  world.numInternalPgsIterations = SOLVER.internal;
  Object.assign(world.integrationParameters, { contact_natural_frequency: SOLVER.contact_hz,
    normalizedAllowedLinearError: SOLVER.allowed, normalizedPredictionDistance: SOLVER.prediction, maxCcdSubsteps: 4 });
  const ground = floor && world.createCollider(R.ColliderDesc.cuboid(50, .1, 50).setTranslation(0, -.1, 0).setFriction(friction));
  return { world, ground };
}

// Pairs that already interpenetrate in the authored pose (a hand resting inside a thigh) never collide; adjacent
// segments are excluded by their joint. Rapier only runs the filter when the step gets an event queue.
function contactFilter(colliders) {
  const key = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const excluded = new Set();
  for (let i = 0; i < colliders.length; i++) {
    for (let j = i + 1; j < colliders.length; j++) {
      const contact = colliders[i].contactCollider(colliders[j], 0);
      if (contact && contact.distance < -1e-3) excluded.add(key(colliders[i].handle, colliders[j].handle));
    }
  }
  return {
    excluded,
    key,
    queue: new R.EventQueue(true),
    hooks: {
      filterContactPair: (a, b) => (excluded.has(key(a, b)) ? null : R.SolverFlags.COMPUTE_IMPULSE),
      filterIntersectionPair: () => true,
    },
  };
}

// Muscles hold a pose against gravity with a static torque instead of sagging until the error pays for it. Statics of
// the pose at the transition: each anchored foot takes half the weight of the rest of the body and half of what is
// left of its moment; every joint then holds the moment of what hangs from it (its child subtree, with the reaction of
// any anchored foot in it). Returned per segment, in its parent's frame, for the joint above it.
function staticHolds(state, gravity) {
  const segments = state.segments.map((s) => ({ ...s, origin: new THREE.Vector3(...s.position), rotation: new THREE.Quaternion(...s.quaternion) }));
  for (const s of segments) s.com = new THREE.Vector3(...s.box.center).applyQuaternion(s.rotation).add(s.origin);
  const weight = (s) => new THREE.Vector3(0, -s.mass_kg * gravity, 0);
  const feet = segments.filter((s) => s.name.startsWith('foot')), body = segments.filter((s) => !feet.includes(s));
  const load = body.reduce((sum, s) => sum.add(weight(s)), new THREE.Vector3()).multiplyScalar(-1 / feet.length);
  const moment = body.reduce((sum, s) => sum.add(s.com.clone().cross(weight(s))), new THREE.Vector3());
  for (const foot of feet) moment.add(foot.origin.clone().cross(load));
  const ankle = moment.multiplyScalar(-1 / feet.length);
  const children = new Map(segments.map((s) => [s.name, segments.filter((c) => c.parent === s.name)]));
  const below = (s) => [s, ...children.get(s.name).flatMap(below)];
  return segments.map((s) => {
    if (s.parent === null) return null;
    const torque = new THREE.Vector3();
    for (const part of below(s)) {
      if (feet.includes(part)) torque.add(part.origin.clone().sub(s.origin).cross(load)).add(ankle);
      else torque.add(part.com.clone().sub(s.origin).cross(weight(part)));
    }
    const parent = segments.find((p) => p.name === s.parent);
    return torque.negate().applyQuaternion(parent.rotation.clone().invert());
  });
}

export async function simulatePair(input, { runtime, gravity = GRAVITY, floor = true } = {}) {
  const config = readInteraction(input);
  const spec = structuredClone(input);
  delete spec.body_interaction;
  spec.animation = { ...spec.animation, speed_windows: [] };
  delete spec.animation.editorial_reverse;
  runtime ??= await engine();
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec, new Set(config.actors));
  const objects = config.actors.map((id) => view.getSceneObject(id));
  const mc = config.multicontact;
  const support = pairSupport(objects, config.point, mc?.gesture);
  // The authored standing pose, before any support: where the arms go when the actors let go and the centre of each
  // joint's ligament cone.
  let rest = null;
  if (mc) {
    view.draw(1 + config.at * view.fps);
    rest = objects.map((object) => captureSegments(object));
  }
  const poseAt = (seconds) => { view.draw(1 + seconds * view.fps); support(); };
  const states = objects.map((object) => segmentTransition(object, poseAt, config.at));
  const points = objects.map((object, a) => hullPoints(object, states[a].segments));
  let retreat;
  if (mc?.release != null) {
    // Clear the opposing fingers before turning the wrists toward rest.
    // Turn the extended UAL fingers outward on withdrawal.
    support(.12);
    retreat = objects.map(object => captureSegments(object).segments);
  }

  await R.init();
  // Without floor or gravity (the momentum check) nothing anchors the feet and there is nothing to balance on.
  const standing = floor && gravity > 0;
  const holds = standing ? states.map((state) => staticHolds(state, gravity)) : [];
  const { world, ground } = newWorld(gravity, floor, config.friction);
  const actors = config.actors.map((id, a) => buildActor(world, id, states[a], points[a], config.activation[a], config.allowStep[a], config.friction, standing, mc));
  actors.forEach((actor, a) => actor.parts.forEach((part, k) => { part.hold = holds[a]?.[k]; }));
  const owner = new Map(actors.flatMap((actor, a) => actor.parts.map((part) => [part.collider.handle, a])));
  const palms = actors.map((actor) => actor.palm.collider.handle);
  const { queue, hooks, excluded, key } = contactFilter(actors.flatMap((actor) => actor.parts.map((part) => part.collider)));
  const [first, second] = actors;
  const axis = flat(v3(second.pelvis.body.translation()).sub(v3(first.pelvis.body.translation()))).normalize();
  const dt = 1 / HZ, ticks = Math.ceil((config.end - config.at) * 60) * PER_SAMPLE;
  const smooth = THREE.MathUtils.smoothstep;
  const pushAt = (t) => config.push * smooth(t, 0, PUSH_RAMP) * (1 - smooth(t, PUSH_SECONDS - PUSH_RAMP, PUSH_SECONDS));

  // Multicontact: the pad layer, its events (with the joints', the gesture's and the phases'), both hands, and each
  // joint's standing pose for the ligament stop and for letting go.
  const contacts = mc && createContacts({ actors, settings: mc, dt, excluded, key: (p, q) => key(p.handle, q.handle), colliderOf: (part) => part.collider,
    rest: rest.map((state) => state.segments) });
  const events = contacts?.events;
  const hands = new Set(actors.flatMap((actor) => ['handL', 'handR'].map((name) => actor.parts[INDEX.get(name)].collider.handle)));
  const letGoAt = mc?.release == null ? Infinity : mc.release - config.at;
  let letGo = 'holding', lastPads = new THREE.Vector3(), lastMoment = new THREE.Vector3(), palmDepth = [0, 0], protections = 0;
  if (mc) {
    if (ground) ground.setCollisionGroups(GROUPS.floor);
    const restHolds = standing ? rest.map((state) => staticHolds(state, gravity)) : [];
    const away = actors.map(() => ({ L: 0, R: 0 }));
    actors.forEach((actor, a) => actor.parts.forEach((part, k) => {
      if (!part.parent) return;
      const segments = rest[a].segments;
      const pose = new THREE.Quaternion(...segments[INDEX.get(part.parent.name)].quaternion).invert().multiply(new THREE.Quaternion(...segments[k].quaternion));
      const start = rotationVector(pose.clone().invert().multiply(part.target)).length();
      part.guard = { rest: pose, limit: Math.max(LIMITS_DEG[part.kind] * Math.PI / 180, start + LIMIT_MARGIN), on: false };
      if (ARMS.has(part.kind)) away[a][part.name.slice(-1)] = Math.max(away[a][part.name.slice(-1)], start);
      if (retreat && ARMS.has(part.kind)) {
        const back = new THREE.Quaternion(...retreat[a][INDEX.get(part.parent.name)].quaternion).invert()
          .multiply(new THREE.Quaternion(...retreat[a][k].quaternion));
        part.letGo = { from: part.target.clone(), back, to: pose, hold: [part.hold, restHolds[a]?.[k]] };
      }
    }));
    // An arm that takes no part in the support (the left one in 'palms') holds the standing pose from the start: the
    // same joint rotations as there, to rounding.
    away.forEach((sides, a) => Object.entries(sides).forEach(([side, angle]) => { if (angle < 1e-6) contacts.rest(a, side); }));
  }

  const tracks = Object.fromEntries(actors.map((actor, a) => [actor.id, { model: states[a].model, frames: [] }]));
  const samples = [], transmitted = new THREE.Vector3(), window = { force: 0, palm: 0 };
  const floorAudit = mc && ground ? floorRecorder() : null;
  const metrics = { max_joint_drift_m: 0, max_penetration_m: 0, max_floor_m: 0, peak_force_n: 0, peak_palm_force_n: 0, push_work_j: 0 };
  let penetration = 0, floorDepth = [0, 0], last = new THREE.Vector3(), lastPush = 0;
  const energies = actors.map((actor) => [energy(actor, gravity)]);

  for (let tick = 0; ; tick++) {
    if (tick % PER_SAMPLE === 0) {
      for (const actor of actors) {
        tracks[actor.id].frames.push(actor.parts.flatMap(({ body }) => {
          const p = body.translation(), q = body.rotation();
          return [p.x, p.y, p.z, q.x, q.y, q.z, q.w].map(round);
        }));
      }
      const [force, palm] = [window.force, window.palm].map((impulse) => (tick ? impulse / (PER_SAMPLE * dt) : 0));
      metrics.peak_force_n = Math.max(metrics.peak_force_n, force);
      metrics.peak_palm_force_n = Math.max(metrics.peak_palm_force_n, palm);
      const depth = round(Math.min(PAD.cap, palm / PAD.stiffness));
      samples.push({ phases: actors.map((actor) => actor.phase), force_n: round(force), penetration_m: round(penetration),
        impulse_ns: round(transmitted.dot(axis)), floor_m: floorDepth.map(round), palm_force_n: round(palm),
        palm_m: contacts ? palmDepth.map(round) : [depth, depth], ...(contacts && { contacts: contacts.sample() }) });
      window.force = window.palm = 0;
      if (tick) actors.forEach((actor, a) => energies[a].push(energy(actor, gravity)));
    }
    if (tick === ticks) break;
    const t = tick * dt, push = pushAt(t);
    const report = (id, kind) => events.push({ tick, seconds: round(t), id, kind });
    if (letGo !== 'done' && t >= letGoAt) {
      // Letting go: the arms blend back to the standing pose, targets and static holds; then the body holds what it has.
      if (letGo === 'holding') {
        report('pair', 'gesture_release');
        actors.forEach((actor, a) => ['L', 'R'].forEach((side) => contacts.rest(a, side)));
      }
      // Withdraw the hands before lowering the forearms.
      const withdraw = smooth(t, letGoAt, letGoAt + .10);
      const u = smooth(t, letGoAt + .12, letGoAt + LET_GO_SECONDS);
      const s = u + .6 * u * (1 - u); // ease out before the elbows settle against the torso
      for (const part of actors.flatMap((actor) => actor.parts)) {
        if (!part.letGo) continue;
        // Keep the hands turned out while lowering the elbows.
        const turn = part.kind === 'hand' ? smooth(u, .35, 1) : s;
        part.target = part.letGo.from.clone().slerp(part.letGo.back, withdraw).slerp(part.letGo.to, turn);
        const [from, to] = part.letGo.hold;
        if (from && to) part.hold = from.clone().lerp(to, s);
      }
      letGo = s < 1 ? 'blending' : 'done';
      if (letGo === 'done' && standing) actors.filter((actor) => actor.phase === 'support' && actor.anchored).forEach((actor) => hold(actor, gravity));
    }
    for (const actor of actors) applyMuscles(actor, dt);
    if (mc) {
      for (const actor of actors) {
        protect(actor, (id, kind) => {
          protections += kind === 'protect';
          report(id, kind);
        });
      }
    }
    if (standing) {
      const phases = actors.map((actor) => actor.phase);
      if (mc) {
        // Every contact of the partner, pads and Rapier, with its moment.
        const onB = last.clone().add(lastPads).divideScalar(dt), aboutB = lastMoment.clone().divideScalar(dt), none = new THREE.Vector3();
        control(first, t, dt, gravity, config.friction, push > 0, onB.clone().negate(), axis.clone().multiplyScalar(lastPush), aboutB.clone().negate());
        control(second, t, dt, gravity, config.friction, false, onB, none, aboutB);
        actors.forEach((actor, a) => {
          if (actor.phase !== phases[a]) report(actor.id, actor.phase === 'support' ? 'land' : actor.phase);
        });
      } else {
        // The partner's contact force on each actor last tick (A→B for B, its reaction for A), and A's push.
        const onB = last.clone().divideScalar(dt), none = new THREE.Vector3();
        control(first, t, dt, gravity, config.friction, push > 0, onB.clone().negate(), axis.clone().multiplyScalar(lastPush));
        control(second, t, dt, gravity, config.friction, false, onB, none);
      }
    }
    if (push) {
      first.pelvis.body.applyImpulse(xyz(axis.clone().multiplyScalar(push * dt)), true);
      metrics.push_work_j += push * dt * v3(first.pelvis.body.linvel()).dot(axis);
    }
    lastPush = push;
    if (contacts) contacts.solve(t);
    world.step(queue, hooks);
    floorAudit?.step();

    // Contacts between the actors: impulse A→B, forces and penetration. Floor: penetration of each actor. Rapier JS
    // gives friction impulses without their direction, so impulse_ns adds normal impulses only (force_n adds both).
    penetration = 0;
    floorDepth = [0, 0];
    last = new THREE.Vector3();
    const moment = new THREE.Vector3();
    for (const part of first.parts) {
      world.contactPairsWith(part.collider, (other) => {
        if (owner.get(other.handle) !== 1) return;
        const palm = mc ? hands.has(part.collider.handle) && hands.has(other.handle) : part.collider.handle === palms[0] && other.handle === palms[1];
        world.contactPair(part.collider, other, (manifold, flipped) => {
          const normal = v3(manifold.normal());
          if (flipped) normal.negate();
          for (let i = 0; i < manifold.numContacts(); i++) {
            const impulse = manifold.contactImpulse(i);
            const total = Math.hypot(impulse, manifold.contactTangentImpulseX(i), manifold.contactTangentImpulseY(i));
            last.addScaledVector(normal, impulse);
            window.force += total;
            if (palm) window.palm += total;
            penetration = Math.max(penetration, -manifold.contactDist(i));
            if (mc) {
              // The point on A's hull, in world: the moment of the impulse on B.
              const at = v3(flipped ? manifold.localContactPoint2(i) : manifold.localContactPoint1(i))
                .applyQuaternion(q4(part.body.rotation())).add(v3(part.body.translation()));
              moment.add(at.cross(normal.clone().multiplyScalar(impulse)));
            }
          }
        });
      });
    }
    transmitted.add(last);
    if (contacts) {
      contacts.afterStep(world);
      const pads = contacts.exchange();
      transmitted.add(pads.impulse);
      window.force += pads.magnitude;
      window.palm += pads.palm;
      [lastPads, lastMoment, palmDepth] = [pads.impulse, moment.add(pads.moment), pads.palmDepth];
    }
    if (ground) {
      actors.forEach((actor, a) => {
        for (const part of actor.parts) {
          let depth = 0;
          const measure = manifold => {
            for (let i = 0; i < manifold.numContacts(); i++) depth = Math.max(depth, -manifold.contactDist(i));
          };
          world.contactPair(part.collider, ground, measure);
          if (part.skin) world.contactPair(part.skin, ground, measure);
          floorDepth[a] = Math.max(floorDepth[a], depth);
          floorAudit?.observe(tick, actor.id, part.name, depth, part.body.isKinematic());
        }
      });
    }
    metrics.max_penetration_m = Math.max(metrics.max_penetration_m, penetration);
    metrics.max_floor_m = Math.max(metrics.max_floor_m, ...floorDepth);
    for (const actor of actors) {
      for (const part of actor.parts) {
        if (!part.parent) continue;
        const anchor = part.anchor.clone().applyQuaternion(q4(part.parent.body.rotation())).add(v3(part.parent.body.translation()));
        metrics.max_joint_drift_m = Math.max(metrics.max_joint_drift_m, anchor.distanceTo(v3(part.body.translation())));
      }
    }
  }
  queue.free();
  contacts?.dispose();
  world.free();
  return {
    schema: PAIR_SCHEMA,
    at: config.at,
    tick_hz: HZ,
    sample_hz: 60,
    point: config.point,
    axis: axis.toArray().map(round),
    push_profile: { seconds: PUSH_SECONDS, ramp_s: PUSH_RAMP, impulse_ns: round(config.push * (PUSH_SECONDS - PUSH_RAMP)) },
    tracks,
    samples,
    ...(events && { events }),
    metrics: {
      ...Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, round(value)])),
      impulse_ns: round(transmitted.dot(axis)),
      reactions: actors.map((actor) => actor.reaction),
      phases: actors.map((actor) => actor.phase),
      steps: actors.map((actor) => actor.steps),
      energy_j: energies.map((list) => ({ initial: round(list[0]), max: round(Math.max(...list)), final: round(list.at(-1)) })),
      excluded_pairs: excluded.size,
      ...(floorAudit && { floor_audit: floorAudit.result() }),
      ...(contacts && {
        contacts: contacts.report(),
        protections,
        regions: Object.fromEntries(Object.values(REGIONS).map(({ region, thickness, factor }) => [region, { thickness_m: thickness,
          stiffness_n_m: mc.stiffness.map((k) => round(k * factor)) }])),
      }),
    },
  };
}
