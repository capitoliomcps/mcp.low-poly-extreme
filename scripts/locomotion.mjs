// Dynamic locomotion of one or two original actors (0.20.0). From `at` the actors walk, run or stand in one Rapier
// world at 960 Hz (1920 on request): 17 segments each (scripts/locomotion-body.mjs; the trunk and the head ride as rigid
// pieces), muscles that track the planted gait reference (web/gait-reference.js) by step progress, and a
// SIMBICON-style balance: the hips of the feet that bear weight hold the trunk upright in the world, the swing hip
// places the foot by the error of the centre of mass, and the stance leg carries the body (a virtual force at the hip,
// made by joint torques). A stance foot that has landed is held by the floor as a kinematic body (the plan's fixed-foot
// experiment) while the wrench the floor gives it stays inside the soles and the friction cone; past them for 20 ms it
// is let go and real contact takes over. No force acts on a root. Baked offline, sampled at 60 Hz from `at`.
import { CONTACT_DISTANCE, slipSample } from './contact-slip.mjs';
import { confirmedFlights } from './flight-review.mjs';
import { floorRecorder } from './motion-review.mjs';
import R from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { access } from 'node:fs/promises';
import { engine } from './node-scene.mjs';
import { SEGMENTS, applySegmentPoses, segmentTransition } from '../web/body-segments.js';
import { createGaitReference, createStandReference } from '../web/gait-reference.js';
import { walkingPhase } from '../web/walking.js';
import { composite, floorLimits, inverseDynamics, legChain, rootChain, rootedTree, solveChain } from './locomotion-id.mjs';
import { INDEX, angularMomentum, applyTorque, buildBody, centerOfMass, clampToPolygon, energy, hull2d, hullPoints, muscleTorque, outside, q4, rotationVector, solePolygon, v3, xyz } from './locomotion-body.mjs';

export const LOCOMOTION_SCHEMA = 2;
const GRAVITY = 9.81, SAMPLE_HZ = 60, TABLE = 240;
const SOLVER = { iterations: 8, groundedIterations: 10, internal: 2, contact_hz: 150, allowed: 1e-4, prediction: .004 };
// Balance. Trunk held upright by the hips that bear weight: stiffness, damping, and the share of both kept about the
// vertical (a stiff yaw spins a stance foot on the floor). Virtual force on the centre of mass per kilogram: vertical
// [stiffness, damping] about the reference height; speed [sagittal, lateral] gains on the velocity error (1/s);
// [stiffness, damping] about the stand point. alpha: seconds of route speed the swing foot lands short of the point
// where an inverted pendulum would be caught.
export const BALANCE = { torso: [1800, 180], yaw: .25, vertical: [40, 8], speed: [1.5, .5], alpha: .08, stand: [40, 14],
  // Inverse dynamics (control 'id'): joint and trunk attitude feedback as accelerations, [stiffness, damping] (1/s², 1/s).
  control: 'pd', joint: [400, 40], trunk: [225, 30],
  // Centre of mass under inverse dynamics: [stiffness, damping] (1/s², 1/s) across the floor and in height.
  comAcross: [9, 6], comHeight: [25, 10] };
// A fall: pelvis below this share of its standing height or tilted past this angle from the reference; tone left.
const FALL = { height: .62, tilt: 1.05, tone: .35 };
// Protective reaction in a fall: the arms keep their tone and reach toward the floor ahead of the fall, this far below
// the horizontal (radians), elbows a little bent.
const BRACE = { below: .6, elbow: .25 };
// Radius of a sole's twist friction (m): the most a foot on the floor resists turning about the vertical, per newton.
const TWIST = .05;
// A foot bears weight above this share of body weight; a landing counts after this long on the floor.
const LOADED = .05, LANDING = .006;
// An anchored foot lets go when the floor's centre of pressure leaves the soles by `margin`, or friction would not hold,
// for `hold` seconds; the wrench is filtered over `filter` seconds.
const ANCHOR = { margin: .01, hold: .02, filter: .02 };
const TRIP = { stiffness: 8500, damping: 135 };
// Phases another controller drives entirely (scripts/assistance.mjs): muscles only, toward its targets.
const EXTERNAL = new Set(['rise', 'kneel']);
const SIDES = ['L', 'R'];
// Pairs of one actor that come this close along its reference cycle never collide: convex hulls bulge past the meshes
// (inner thighs, knees passing each other, forearms at the hips).
const SELF_MARGIN = .03;
// Hybrid: actors this close in their reference frames hand over to physics (a sample at 60 Hz ahead of a touch at
// up to 2 m/s of closing speed).
const NEAR = .04;
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const smooth5 = (u) => u * u * u * (10 - u * (15 - 6 * u));
const round = (value) => +value.toFixed(7) || 0;
const frac = (x) => x - Math.floor(x);
const other = (side) => (side === 'L' ? 'R' : 'L');

function fail(message) { throw new Error(message); }

// The locomotion block, checked against the scene. Every refusal names what to change.
export function readLocomotion(spec) {
  const input = spec?.body_interaction ?? fail('A cena não tem body_interaction.');
  const block = input.locomotion ?? fail('Use body_interaction.locomotion para a marcha física.');
  const { actors, at, friction = .8 } = input;
  if (spec.preset !== 'studio') fail('A marcha física começa no Estúdio (preset studio).');
  if (!Array.isArray(actors) || !actors.length || actors.length > 2 || new Set(actors).size !== actors.length) fail('Informe um ou dois atores distintos em actors.');
  const activation = input.activation ?? actors.map(() => 1), allowStep = input.allow_step ?? actors.map(() => true);
  if (!(Array.isArray(activation) && activation.length === actors.length && activation.every((x) => Number.isFinite(x) && x >= 0 && x <= 1))) fail('activation precisa de um valor entre 0 e 1 por ator.');
  if (!(Array.isArray(allowStep) && allowStep.length === actors.length && allowStep.every((x) => typeof x === 'boolean'))) fail('allow_step precisa de um booleano por ator.');
  if (!(Number.isFinite(friction) && friction >= .1 && friction <= 2)) fail('Use friction entre 0,1 e 2.');
  const end = ((spec.animation?.frames ?? 120) - 1) / (spec.animation?.fps ?? 24);
  if (!(Number.isFinite(at) && at > 0 && at < end && end - at <= 12)) fail('Use at maior que zero, antes do fim e com até 12 s de física.');
  const entries = actors.map((id) => {
    const entry = spec.objects?.find((object) => object.id === id);
    if (!entry || entry.kind !== 'actor' || !['male', 'female', 'universal_pro', 'universal_male', 'universal_female'].includes(entry.actor?.model ?? 'universal_pro')) fail(`O ator ${id} precisa ser um manequim UAL.`);
    if (entry.actor?.motion || (entry.actor?.pose ?? 'standing') !== 'standing' || entry.captured_walk) fail(`O ator ${id} precisa estar em pé ou andar pela rota, sem motion, pose ou passada capturada.`);
    if ((entry.scale ?? [1, 1, 1]).some((s) => Math.abs(s - 1) > 1e-9)) fail(`O ator ${id} precisa estar em escala 1.`);
    if (!['walk', 'run'].includes(entry.actor?.gait ?? 'walk')) fail(`Use gait walk ou run para ${id}.`);
    if ((entry.location ?? [0, 0, 0])[2]) fail(`O ator ${id} precisa estar no piso.`);
    const keys = entry.keyframes ?? [];
    if (!keys.length) return { entry, moving: false };
    const points = [entry.location ?? [0, 0, 0], ...keys.map((key) => key.location ?? entry.location)];
    const [a, b] = [points[0], points.at(-1)], dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
    if (!(length > .5) || points.some((p) => Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / length > .01 || Math.abs(p[2] ?? 0) > 1e-6)) {
      fail(`A rota de ${id} precisa ser reta e no piso.`);
    }
    return { entry, moving: true };
  });
  // control: 'dynamic' (physics from `at`, the default) or 'hybrid' (the reference until the first command or contact).
  const control = block.control ?? 'dynamic';
  if (!['dynamic', 'hybrid'].includes(control)) fail("Use locomotion.control 'dynamic' ou 'hybrid'.");
  const trip = block.trip ?? null;
  if (trip) {
    if (!actors.includes(trip.actor)) fail('trip.actor precisa ser um dos atores.');
    if (!['L', 'R'].includes(trip.foot)) fail('trip.foot precisa ser L ou R.');
    if (!(Number.isFinite(trip.at) && trip.at >= at && trip.at < end)) fail('trip.at precisa ficar entre at e o fim da cena.');
    if (trip.duration !== undefined && !(trip.duration >= .03 && trip.duration <= .6)) fail('trip.duration precisa ficar entre 0,03 e 0,6 s.');
    if (trip.force !== undefined && !(trip.force >= 50 && trip.force <= 1500)) fail('trip.force precisa ficar entre 50 e 1500 N.');
  }
  for (const key of ['assist', 'rise', 'kneel']) {
    const item = block[key];
    if (!item) continue;
    for (const id of [item.actor, item.helper, item.target].filter((x) => x !== undefined)) if (!actors.includes(id)) fail(`${key} cita ${id}, que não está em actors.`);
  }
  return { actors, at, end, friction, activation, allowStep, entries, trip: trip && { duration: .18, force: 650, ...trip },
    assist: block.assist ?? null, rise: block.rise ?? null, kneel: block.kneel ?? null, resumeRoute: block.resume_route ?? true, control };
}

// Joint targets of a reference by gait phase, in a table: every segment's rotation relative to its parent, the pelvis and
// thighs in the object frame, the feet, the ankles and the centre of mass (object at the origin), and the velocity of
// the centre of mass seen from each ankle.
function gaitTable(ref, state) {
  const rows = Array.from({ length: TABLE }, (_, k) => {
    const phi = k / TABLE, { segments, feet } = ref.frames({ position: [0, 0, 0], quaternion: [0, 0, 0, 1], distance: ref.distance(phi) });
    const q = segments.map((s) => new THREE.Quaternion(...s.quaternion)), p = segments.map((s) => new THREE.Vector3(...s.position));
    const com = new THREE.Vector3();
    state.segments.forEach((s, i) => com.addScaledVector(new THREE.Vector3(...s.box.center).applyQuaternion(q[i]).add(p[i]), s.mass_kg));
    return {
      rel: SEGMENTS.map(({ parent }, i) => (parent === null ? q[i].clone() : q[INDEX.get(parent)].clone().invert().multiply(q[i]))),
      pelvis: q[0], thigh: { L: q[INDEX.get('thighL')], R: q[INDEX.get('thighR')] },
      ankle: { L: p[INDEX.get('footL')], R: p[INDEX.get('footR')] }, feet, com: com.divideScalar(state.mass_kg),
    };
  });
  const rate = Number.isFinite(ref.cycle) ? TABLE / ref.cycle : 0;
  rows.forEach((row, k) => {
    const next = rows[(k + 1) % TABLE];
    row.comVelocity = Object.fromEntries(SIDES.map((side) => [side, next.com.clone().sub(next.ankle[side]).sub(row.com.clone().sub(row.ankle[side])).multiplyScalar(rate)]));
    row.rise = (next.com.y - row.com.y) * rate;
  });
  return rows;
}

function sampleTable(table, phi) {
  const x = frac(phi) * TABLE, k = Math.floor(x), u = x - k, a = table[k], b = table[(k + 1) % TABLE];
  return {
    rel: a.rel.map((q, i) => q.clone().slerp(b.rel[i], u)), pelvis: a.pelvis.clone().slerp(b.pelvis, u),
    thigh: { L: a.thigh.L.clone().slerp(b.thigh.L, u), R: a.thigh.R.clone().slerp(b.thigh.R, u) },
    ankle: { L: a.ankle.L.clone().lerp(b.ankle.L, u), R: a.ankle.R.clone().lerp(b.ankle.R, u) },
    com: a.com.clone().lerp(b.com, u), feet: (u < .5 ? a : b).feet, rise: a.rise + (b.rise - a.rise) * u,
    comVelocity: { L: a.comVelocity.L.clone().lerp(b.comVelocity.L, u), R: a.comVelocity.R.clone().lerp(b.comVelocity.R, u) },
  };
}

// Which foot carries the step at a gait phase, and when that step began (seconds before the phase).
function entryStep(ref, phi) {
  if (!Number.isFinite(ref.cycle)) return { stance: 'L', stepStart: 0 };
  const stance = frac(phi - ref.strike.L) < .5 ? 'L' : 'R';
  return { stance, stepStart: -frac(phi - ref.strike[stance]) * ref.cycle };
}

// The assistance module (scripts/assistance.mjs), when present and asked for: its per-tick callback, and the ankle
// torque of the feet on the floor while it drives a kneel or a rise (supportTorque, when it exports one).
async function assistance(config, context) {
  if (!config.assist && !config.rise && !config.kneel) return {};
  const file = new URL('./assistance.mjs', import.meta.url);
  try { await access(file); } catch { fail('A ajuda, o levantar e o ajoelhar precisam de scripts/assistance.mjs.'); }
  const module = await import(file.href);
  return { help: module.createAssistance(context), supportTorque: module.supportTorque ?? null };
}

export async function simulateLocomotion(spec, { runtime, hz = 960, trace = false, anchor = true, tune = {}, probe = null, assistanceFactory = assistance } = {}) {
  if (![960, 1920].includes(hz)) fail('Use 960 ou 1920 Hz.');
  const gains = { ...BALANCE, ...tune };
  const config = readLocomotion(spec);
  const scene = structuredClone(spec);
  delete scene.body_interaction;
  scene.animation = { ...scene.animation, speed_windows: [] };
  delete scene.animation.editorial_reverse;
  runtime ??= await engine();
  await runtime.preloadRiders(scene);
  const view = runtime.buildScene(scene, new Set(config.actors));
  const objects = config.actors.map((id) => view.getSceneObject(id));
  const routeAt = (a, seconds) => {
    view.draw(1 + seconds * view.fps);
    const object = objects[a];
    object.updateWorldMatrix(true, true);
    return { position: object.getWorldPosition(new THREE.Vector3()).toArray(), quaternion: object.getWorldQuaternion(new THREE.Quaternion()).toArray(),
      distance: view.getWalkState(config.actors[a])?.[0] ?? 0 };
  };
  const refs = config.actors.map((id, a) => {
    if (!config.entries[a].moving) {
      routeAt(a, config.at);
      return createStandReference(objects[a], { phase: walkingPhase(id) });
    }
    const [before, now] = [routeAt(a, config.at - .25), routeAt(a, config.at)], speed = (now.distance - before.distance) / .25;
    if (!(speed > .2)) fail(`O ator ${id} precisa estar em marcha no instante at (ou sem keyframes, parado).`);
    return createGaitReference(objects[a], { gait: config.entries[a].entry.actor?.gait ?? 'walk', speed, phase: walkingPhase(id) });
  });
  // The planted reference up to `at` (as the viewer draws it), then the transition: frames and BDF2 velocities.
  const states = objects.map((object, a) => segmentTransition(object, (seconds) => applySegmentPoses(object, refs[a].frames(routeAt(a, seconds)).segments), config.at));
  const points = objects.map((object, a) => hullPoints(object, states[a].segments));
  const entryRoute = objects.map((_, a) => routeAt(a, config.at));
  const standing = refs.map((ref, a) => ref.standing(entryRoute[a]));

  await R.init();
  const dt = 1 / hz, perSample = hz / SAMPLE_HZ, landing = Math.round(LANDING * hz);
  const world = new R.World({ x: 0, y: -GRAVITY, z: 0 });
  world.timestep = dt;
  // Retain the flight calibration for solo runs. Continuous stance and
  // assisted contacts need two more passes for the UAL joint anchors.
  const soloRun = refs.length === 1 && refs[0].gait === 'run' && !config.trip;
  world.numSolverIterations = soloRun ? SOLVER.iterations : SOLVER.groundedIterations;
  world.numInternalPgsIterations = SOLVER.internal;
  Object.assign(world.integrationParameters, { contact_natural_frequency: SOLVER.contact_hz,
    normalizedAllowedLinearError: SOLVER.allowed, normalizedPredictionDistance: SOLVER.prediction, maxCcdSubsteps: 4 });
  const ground = world.createCollider(R.ColliderDesc.cuboid(100, .1, 100).setTranslation(0, -.1, 0).setFriction(config.friction));
  const actors = config.actors.map((id, a) => {
    const body = buildBody(world, { id, state: states[a], points: points[a], activation: config.activation[a], friction: config.friction, hz, rest: standing[a].map((s) => s.quaternion) });
    const heading = new THREE.Quaternion(...entryRoute[a].quaternion), ref = refs[a], moving = config.entries[a].moving;
    body.parts.forEach((part, i) => {
      part.standing = new THREE.Quaternion(...standing[a][i].quaternion); part.target = new THREE.Quaternion();
      // The part's own hull points (collider frame = body frame) and how far they reach from its origin.
      const list = part.shape.vertices;
      part.vertices = list instanceof Float32Array ? list : Float32Array.from(list);
      let reach = 0;
      for (let k = 0; k < part.vertices.length; k += 3) reach = Math.max(reach, Math.hypot(part.vertices[k], part.vertices[k + 1], part.vertices[k + 2]));
      part.radius = reach;
    });
    for (const part of body.parts) part.subtree = body.parts.filter((p) => { for (let q = p; q; q = q.parent) if (q === part) return true; return false; });
    body.trees = Object.fromEntries(SIDES.map((side) => [side, rootedTree(body, body.part('foot' + side))]));
    // Each upper arm's long axis (shoulder to elbow) in its own frame; each forearm's standing pose and its bend axis.
    for (const side of SIDES) {
      const [arm, forearm, hand] = ['upper_arm', 'forearm', 'hand'].map((name) => states[a].segments[INDEX.get(name + side)]);
      const along = (from, to) => new THREE.Vector3(...to.position).sub(new THREE.Vector3(...from.position)).applyQuaternion(new THREE.Quaternion(...from.quaternion).invert()).normalize();
      body.part('upper_arm' + side).axis = along(arm, forearm);
      const part = body.part('forearm' + side), stand = (name) => new THREE.Quaternion(...standing[a][INDEX.get(name + side)].quaternion);
      part.straight = stand('upper_arm').invert().multiply(stand('forearm'));
      // Bend about the axis across the arm and the body's front: elbows flex forward.
      part.bend = along(arm, forearm).cross(new THREE.Vector3(0, 0, 1)).normalize();
      if (part.bend.lengthSq() < .5) part.bend.set(0, 0, 1);
    }
    const start = centerOfMass(body).center, table = gaitTable(ref, states[a]);
    // The standing pose as a table row (object frame, as the gait rows are): what a halted walker holds, and what a
    // standing actor's targets are.
    const unplace = heading.clone().invert(), sq = standing[a].map((s) => unplace.clone().multiply(new THREE.Quaternion(...s.quaternion)));
    const sp = standing[a].map((s) => new THREE.Vector3(...s.position).sub(new THREE.Vector3(...entryRoute[a].position)).applyQuaternion(unplace));
    const standRow = {
      rel: SEGMENTS.map(({ parent }, i) => (parent === null ? sq[i].clone() : sq[INDEX.get(parent)].clone().invert().multiply(sq[i]))),
      pelvis: sq[0], thigh: { L: sq[INDEX.get('thighL')], R: sq[INDEX.get('thighR')] },
      ankle: { L: sp[INDEX.get('footL')], R: sp[INDEX.get('footR')] },
      feet: { L: { stance: true, u: 0, pitch: 0 }, R: { stance: true, u: 0, pitch: 0 } },
      com: start.clone().setY(0).applyQuaternion(unplace), rise: 0, comVelocity: { L: new THREE.Vector3(), R: new THREE.Vector3() },
    };
    return { id, index: a, body, ref, table, standRow, heading, width: Math.abs(table[0].ankle.R.z - table[0].ankle.L.z) / 2, kind: moving ? ref.gait : 'stand', mode: moving ? ref.gait : 'stand',
      forward: new THREE.Vector3(1, 0, 0).applyQuaternion(heading), right: new THREE.Vector3(0, 0, 1).applyQuaternion(heading),
      speed: moving ? ref.params.stride / ref.cycle : 0, origin: start.clone(), standingPelvis: standing[a][0].position[1], allowStep: config.allowStep[a],
      step: null, recovery: null, halt: false, push: new THREE.Vector3(),
      ...entryStep(ref, ref.phase(entryRoute[a].distance)), phi: ref.phase(entryRoute[a].distance),
      load: { L: 0, R: 0 }, loaded: { L: false, R: false }, touching: { L: false, R: false }, held: { L: 0, R: 0 }, external: null,
      wrench: { force: new THREE.Vector3(0, body.mass * GRAVITY, 0), moment: null }, lastP: null, lastL: null, tipFor: 0, slipFor: 0,
      ext: { force: new THREE.Vector3(), moment: new THREE.Vector3() }, next: { force: new THREE.Vector3(), moment: new THREE.Vector3() },
      residual: { force: 0, moment: 0 },
      anchorStats: { physics_ticks: 0, floor_ticks: 0, obstacle_ticks: 0, floor_episodes: { L: 0, R: 0 } },
      stats: { residualForce: 0, residualMoment: 0, residualTicks: 0, idTicks: 0, outside: 0, steps: 0, slip: { L: 0, R: 0 }, worstSlip: 0, ratio: 0, margin: -Infinity, releases: { tip: 0, slip: 0 }, saturated: 0, torques: 0, joints: {}, drift: 0, heading: 0 } };
  });

  // Self-collision. Pairs of one actor that overlap anywhere along its reference cycle (or at the transition) never
  // collide ('rest'). Pairs that come within SELF_MARGIN along the cycle, and the two thighs, do not collide while the
  // actor walks or stands ('gait'): their convex hulls bulge past the meshes (the swing thigh hit the stance one with
  // 118 kN on every step); once the actor falls each of them collides again as soon as it is apart.
  const key = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const excluded = new Set(), gaitPairs = new Map(), enabled = new Set();
  const names = new Map(actors.flatMap((actor) => actor.body.parts.map((part) => [part.collider.handle, `${actor.id}/${part.name}`])));
  const at = (s) => [{ x: s.position[0], y: s.position[1], z: s.position[2] }, { x: s.quaternion[0], y: s.quaternion[1], z: s.quaternion[2], w: s.quaternion[3] }];
  for (const actor of actors) {
    const { parts } = actor.body, cyclic = actor.kind !== 'stand';
    const poses = cyclic ? Array.from({ length: 24 }, (_, k) => actor.ref.frames({ position: [0, 0, 0], quaternion: [0, 0, 0, 1], distance: actor.ref.distance(k / 24) }).segments) : [];
    poses.push(states[actor.index].segments);
    const near = (i, j, margin) => poses.some((pose) => { const hit = parts[i].shape.contactShape(...at(pose[i]), parts[j].shape, ...at(pose[j]), margin); return hit && hit.distance < margin; });
    for (let i = 0; i < parts.length; i++) {
      for (let j = i + 1; j < parts.length; j++) {
        const pair = key(parts[i].collider.handle, parts[j].collider.handle);
        if (near(i, j, .005)) excluded.add(pair);
        else if ((parts[i].kind === 'thigh' && parts[j].kind === 'thigh') || near(i, j, gains.selfMargin ?? SELF_MARGIN)) gaitPairs.set(pair, { actor, i, j });
      }
    }
  }
  const pairName = (pair) => pair.split(':').map((h) => names.get(+h)).sort().join('|');
  const queue = new R.EventQueue(true);
  const hooks = { filterContactPair: (a, b) => { const pair = key(a, b); return excluded.has(pair) || (gaitPairs.has(pair) && !enabled.has(pair)) ? null : R.SolverFlags.COMPUTE_IMPULSE; },
    filterIntersectionPair: () => true };
  // A fallen actor's gait pairs collide again once apart (enabling them while the hulls overlap would blow them apart).
  function releasePairs(tick, seconds) {
    for (const [pair, { actor, i, j }] of gaitPairs) {
      if (enabled.has(pair) || actor.mode !== 'fall') continue;
      const [a, b] = [actor.body.parts[i], actor.body.parts[j]];
      const hit = a.shape.contactShape(a.body.translation(), a.body.rotation(), b.shape, b.body.translation(), b.body.rotation(), 0);
      if (!hit || hit.distance > 0) {
        enabled.add(pair);
        events.push({ tick, seconds, id: actor.id, kind: 'self_pair_enabled', pair: pairName(pair) });
      }
    }
  }
  const owner = new Map(actors.flatMap((actor) => actor.body.parts.map((part) => [part.collider.handle, actor.index])));

  const events = [];
  const { help = null, supportTorque = null } = await assistanceFactory(config, { world, R, THREE, dt, hz, actors: config.actors, locomotion: spec.body_interaction.locomotion, spec });
  const ticks = Math.ceil((config.end - config.at) * SAMPLE_HZ) * perSample;
  const tracks = Object.fromEntries(actors.map((actor, a) => [actor.id, { model: states[a].model, frames: [] }]));
  const samples = [], energies = actors.map((actor) => [energy(actor.body, GRAVITY)]);
  let trip = null, assistForce = 0, grip = null, interForce = 0;
  const floorDepth = actors.map(() => 0);
  // Deepest a segment went into the floor on any tick (not only on the 60 Hz samples), where and when; and the force
  // between the actors, kept per tick so a sample can report its mean over the interval and the peak.
  // Both fixed and spherical joints attach at the child's origin. Measure
  // after each solver step, including impacts between stored poses.
  const jointPoint = new THREE.Vector3(), jointRotation = new THREE.Quaternion();
  let jointPeak = null;
  const floorAudit = floorRecorder();
  const running = new Map(actors.filter(actor => actor.kind === 'run').map(actor => [actor.id, []]));
  const slipAudit = new Map([...running.keys()].map(id => [id, {L:[], R:[]}]));
  const floorWorst = actors.map(() => ({ depth: 0, tick: -1, seconds: 0, part: null }));
  let forceSum = 0, forceTicks = 0, forcePeak = 0;
  // How far the pose itself puts an actor's hulls into the floor (0 when they rest on it): the handover's own
  // penetration, measured on the pose before the solver moves anything.
  const below = (pose, a) => Math.max(0, ...pose.map((s, i) => {
    const q = new THREE.Quaternion(...s.quaternion), p = new THREE.Vector3(...s.position), list = points[a][i];
    let low = Infinity;
    for (let k = 0; k < list.length; k += 3) low = Math.min(low, new THREE.Vector3(list[k], list[k + 1], list[k + 2]).applyQuaternion(q).add(p).y);
    return -low;
  }));
  const entryFloor = states.map((state, a) => below(state.segments, a));

  // Hybrid (locomotion.control 'hybrid'; tune.control forces physics throughout, for comparison): the reference drives
  // every actor with its exact frames until the first command (trip, kneel, rise) or until the actors come within
  // NEAR of each other; then every actor at once takes the reference's pose and velocities at that instant and physics
  // carries on. With neither, the reference drives to the end.
  const hybrid = config.control === 'hybrid' && !tune.control;
  // Commands fall on whole ticks (scene seconds less `at`, rounded): the handover and the command share one tick.
  const cueTick = (at) => Math.round((at - config.at) * hz);
  const cues = [['trip', config.trip?.at], ['kneel', config.kneel?.at], ['rise', config.rise?.at]]
    .filter(([, at]) => Number.isFinite(at)).map(([kind, at]) => [kind, cueTick(at)]).sort((a, b) => a[1] - b[1]);
  let physics = !hybrid, physicsStart = null, reference = null;
  // Same material-point check as audit-gait, on the emitted reference samples.
  // The pivot changes when heel/toe roll lifts the old point off the floor.
  const referenceSlip = actors.map(() => ({ max: 0, pivot: {} }));
  function measureReference(a, pose) {
    const state = referenceSlip[a], local = new THREE.Vector3();
    for (const side of SIDES) {
      if (!pose.feet?.[side]?.stance) { delete state.pivot[side]; continue; }
      const i = INDEX.get('foot' + side), list = points[a][i], segment = pose.segments[i];
      const rotation = new THREE.Quaternion(...segment.quaternion);
      const position = new THREE.Vector3(...segment.position);
      const point = k => local.fromArray(list, k).applyQuaternion(rotation).add(position);
      let low = Infinity, offset = 0;
      for (let k = 0; k < list.length; k += 3) {
        const y = point(k).y;
        if (y < low) { low = y; offset = k; }
      }
      const old = state.pivot[side];
      if (old && point(old.offset).y < low + .0001) {
        state.max = Math.max(state.max, Math.hypot(local.x - old.x, local.z - old.z));
      } else {
        const { x, z } = point(offset);
        state.pivot[side] = { offset, x, z };
      }
    }
  }
  const referenceAt = (t) => actors.map((actor, a) => actor.ref.frames(routeAt(a, config.at + t)));
  // Hull distance between two actors in reference frames (bounding spheres first).
  function nearest(poses) {
    let least = Infinity;
    const [pa, pb] = actors.map((actor) => actor.body.parts);
    for (let i = 0; i < pa.length; i++) {
      const si = poses[0].segments[i], ci = new THREE.Vector3(...si.position);
      for (let j = 0; j < pb.length; j++) {
        const sj = poses[1].segments[j];
        if (ci.distanceTo(new THREE.Vector3(...sj.position)) > .9) continue;
        const hit = pa[i].shape.contactShape(...at(si), pb[j].shape, ...at(sj), NEAR);
        if (hit) least = Math.min(least, hit.distance);
      }
    }
    return least;
  }
  function startPhysics(tick, t, reason, gap = null) {
    actors.forEach((actor, a) => {
      const state = segmentTransition(objects[a], (s) => applySegmentPoses(objects[a], actor.ref.frames(routeAt(a, s)).segments), config.at + t);
      entryFloor[a] = below(state.segments, a);
      actor.body.parts.forEach((part, i) => {
        const s = state.segments[i], [qx, qy, qz, qw] = s.quaternion, [vx, vy, vz] = s.linear_velocity, [wx, wy, wz] = s.angular_velocity;
        part.body.setTranslation({ x: s.position[0], y: s.position[1], z: s.position[2] }, true);
        part.body.setRotation({ x: qx, y: qy, z: qz, w: qw }, true);
        part.body.setLinvel({ x: vx, y: vy, z: vz }, true);
        part.body.setAngvel({ x: wx, y: wy, z: wz }, true);
      });
      // The controllers start from the reference at that instant: its step, its feet on the floor.
      const route = routeAt(a, config.at + t), feet = actor.ref.frames(route).feet;
      actor.phi = actor.ref.phase(route.distance);
      const step = entryStep(actor.ref, actor.phi);
      actor.stance = step.stance;
      actor.stepStart = t + step.stepStart;
      actor.origin = centerOfMass(actor.body).center;
      for (const side of SIDES) {
        const on = !!feet?.[side]?.stance;
        Object.assign(actor, { loaded: { ...actor.loaded, [side]: on }, touching: { ...actor.touching, [side]: on }, held: { ...actor.held, [side]: on ? landing : 0 } });
        actor.load[side] = on ? actor.body.mass * GRAVITY / SIDES.filter((s) => feet?.[s]?.stance).length : 0;
      }
      actor.lastP = actor.lastL = null;
      actor.step = actor.recovery = null;
      actor.halt = false;
      actor.push.set(0, 0, 0);
      for (const side of SIDES) { actor.body.part('foot' + side).pin = null; actor.body.part('foot' + side).barred = false; }
    });
    physicsStart = { tick, seconds: round(t), reason, ...(gap !== null && { gap_m: round(gap) }) };
    events.push({ tick, seconds: round(t), kind: 'physics_start', reason, ...(gap !== null && { gap_m: round(gap) }) });
    energies.forEach((list, a) => list.splice(0, list.length, energy(actors[a].body, GRAVITY)));
  }

  for (let tick = 0; ; tick++) {
    const t = tick * dt, seconds = round(t);
    if (!physics) {
      const cue = cues.find(([, at]) => tick >= at);
      if (tick % perSample === 0 || cue) reference = referenceAt(t);
      const gap = !cue && actors.length === 2 && tick % perSample === 0 ? nearest(reference) : Infinity;
      if (cue || gap < NEAR) {
        startPhysics(tick, t, cue ? cue[0] : 'contact', cue ? null : gap);
        physics = true;
      } else {
        if (tick % perSample === 0) {
          reference.forEach((pose, a) => measureReference(a, pose));
          actors.forEach((actor, a) => tracks[actor.id].frames.push(reference[a].segments.flatMap((s) => [...s.position, ...s.quaternion].map(round))));
          samples.push({ phases: actors.map((actor) => actor.kind), floor_m: actors.map(() => 0), force_n: 0,
            support: reference.map((pose) => [!!pose.feet?.L?.stance, !!pose.feet?.R?.stance]), authority: 'reference' });
        }
        if (tick === ticks) break;
        continue;
      }
    }
    if (tick % perSample === 0) {
      for (const actor of actors) {
        tracks[actor.id].frames.push(actor.body.parts.flatMap(({ body }) => {
          const p = body.translation(), q = body.rotation();
          return [p.x, p.y, p.z, q.x, q.y, q.z, q.w].map(round);
        }));
      }
      samples.push({ phases: actors.map((actor) => actor.external ?? actor.mode), floor_m: floorDepth.map(round),
        force_n: round(forceTicks ? forceSum / forceTicks : 0),
        support: actors.map((actor) => [actor.loaded.L, actor.loaded.R]), ...(grip && { grip }), ...(hybrid && { authority: 'physics' }) });
      forceSum = forceTicks = 0;
      if (tick) actors.forEach((actor, a) => energies[a].push(energy(actor.body, GRAVITY)));
    }
    if (tick === ticks) break;
    for (const actor of actors) {
      [actor.ext, actor.next] = [actor.next, { force: new THREE.Vector3(), moment: new THREE.Vector3() }];
    }

    // Trip: a bounded spring-damper on the chosen foot, from its spot when it begins, horizontal only; it ends on time.
    if (config.trip && !trip && tick >= cueTick(config.trip.at)) {
      const actor = actors[config.actors.indexOf(config.trip.actor)], foot = actor.body.part('foot' + config.trip.foot);
      trip = { actor, foot, anchor: v3(foot.body.translation()), until: t + config.trip.duration, impulse: 0 };
      events.push({ tick, seconds, id: actor.id, kind: 'trip', foot: config.trip.foot, stance: actor.loaded[config.trip.foot] });
      if (actor.mode === actor.kind) actor.mode = 'stumble';
      // A swing foot caught by an obstacle cannot reach ahead: the obstacle holds it, it carries the body, and the
      // other foot takes a quick step to where the capture point will be. A planted foot that is caught is let go.
      if (actor.mode !== 'fall' && actor.kind !== 'stand') {
        if (config.trip.foot !== actor.stance && actor.allowStep && gains.recoveryStep !== false) recover(actor, t, tick, seconds);
        else if (foot.hold) letGo(actor, config.trip.foot, tick, seconds, 'trip');
      }
    }
    if (trip && trip.until !== null) {
      if (t < trip.until) {
        if (!trip.foot.hold) {
          const p = v3(trip.foot.body.translation()), v = v3(trip.foot.body.linvel());
          const force = trip.anchor.clone().sub(p).multiplyScalar(TRIP.stiffness).addScaledVector(v, -TRIP.damping).setY(0).clampLength(0, config.trip.force);
          trip.foot.body.applyImpulse(xyz(force.clone().multiplyScalar(dt)), true);
          trip.impulse += force.length() * dt;
          trip.actor.next.force.add(force);
          trip.actor.next.moment.add(p.clone().cross(force));
        }
      } else {
        events.push({ tick, seconds, id: trip.actor.id, kind: 'trip_end', impulse_ns: round(trip.impulse) });
        trip.until = null;
        trip.foot.pin = null;
      }
    }

    for (const actor of actors) control(actor, t, tick, seconds);
    if (help) {
      const result = help({ tick, seconds: t, dt, actors: actors.map((actor) => {
        const { center, velocity } = centerOfMass(actor.body);
        return { id: actor.id, model: tracks[actor.id].model, phase: actor.mode, com: center.toArray(), velocity: velocity.toArray(),
          support: { ...actor.loaded }, fallen: actor.mode === 'fall', impacted: !!actor.fall?.contacts.length,
          parts: actor.body.parts.map((part) => ({ name: part.name, parent: part.parent?.name ?? null, body: part.body, target: part.target, mass: part.mass, standing: part.standing })) };
      }) }) ?? {};
      for (const actor of actors) {
        actor.external = result.phases?.[actor.id] ?? null;
        // After a staged rise the feet may straddle a new centre. Keep the
        // ankle feedback there without suppressing fall detection or contact.
        actor.ankleBalance = actor.kind === 'stand' && actor.mode !== 'fall' &&
          result.ankleBalance === actor.id && !!supportTorque;
      }
      for (const actor of actors) for (const side of result.release?.[actor.id] ?? []) {
        if (actor.body.part('foot'+side).hold)
          events.push({tick,seconds,id:actor.id,kind:'foot_release',foot:side});
        letGo(actor,side,tick,seconds,null);
      }
      assistForce = result.force_n ?? 0;
      grip = result.grip ?? grip;
      for (const event of result.events ?? []) events.push({ tick, seconds, ...event });
    }
    for (const actor of actors) muscles(actor);
    if (tick % perSample === 0) releasePairs(tick, seconds);
    // The solver has already applied the collision impulse when measure runs.
    // Keep the head COM speed on both sides of the first loaded floor contact.
    for (const actor of actors) {
      if (actor.fall && !actor.fall.head)
        actor.headSpeedBefore = round(v3(actor.body.part('head').body.linvel()).length());
    }
    world.step(queue, hooks);
    measure(tick, seconds);
    probe?.({ tick, t, dt, world, ground, actors });
  }
  const travelled = actors.map((actor, a) => round(new THREE.Vector3(...tracks[actor.id].frames.at(-1).slice(0, 3)).sub(new THREE.Vector3(...states[a].segments[0].position)).dot(actor.forward)));
  queue.free();
  world.free();

  // ---- per actor, before the step: mode, targets, plan, anchoring ----
  function control(actor, t, tick, seconds) {
    actor.time = t;
    const { body } = actor, pelvis = body.part('pelvis').body, qP = q4(pelvis.rotation());
    const { center, velocity } = centerOfMass(body);
    const row = actor.halt ? actor.standRow : actor.kind === 'stand' ? actor.table[0] : sampleTable(actor.table, actor.phi);
    actor.stats.drift = Math.max(actor.stats.drift, Math.abs(center.clone().sub(actor.origin).dot(actor.right)));
    if (actor.mode !== 'fall' && !EXTERNAL.has(actor.external)) {
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(qP), want = new THREE.Vector3(0, 1, 0).applyQuaternion(actor.heading.clone().multiply(row.pelvis));
      if (pelvis.translation().y < FALL.height * actor.standingPelvis || up.angleTo(want) > FALL.tilt) {
        actor.mode = 'fall';
        // The way it falls: the centre of mass's horizontal velocity, or where the trunk leans when it barely moves.
        const lean = up.clone().setY(0), drift = velocity.clone().setY(0);
        actor.fallDirection = (drift.lengthSq() > .04 ? drift : lean.lengthSq() > 1e-6 ? lean : actor.forward.clone()).normalize();
        actor.fall = { tick, seconds, contacts: [], head: null };
        events.push({ tick, seconds, id: actor.id, kind: 'fall', direction: actor.fallDirection.toArray().map(round) });
        for (const part of body.parts) {
          if (!part.parent || part.rigid || /arm|hand/.test(part.kind)) continue;
          part.k.multiplyScalar(FALL.tone); part.d.multiplyScalar(FALL.tone); part.strength *= FALL.tone;
        }
        for (const side of SIDES) { letGo(actor, side, tick, seconds, 'fall'); actor.body.part('foot' + side).pin = null; }
        actor.step = actor.recovery = null;
      }
    }
    actor.plan = null;
    // A recovery step that never lands (the swing foot cannot reach its spot) gives the caught foot back to the floor.
    if (actor.recovery && t - actor.recovery.start > 2 * actor.recovery.half) {
      for (const side of SIDES) actor.body.part('foot' + side).pin = null;
      events.push({ tick, seconds, id: actor.id, kind: 'recovery_step_missed', foot: actor.recovery.side });
      actor.recovery = null;
    }
    if (actor.mode === 'fall') {
      // Passive: low tone holding the relative pose it fell with (no target pulls a body on the floor upright); the arms
      // brace, reaching for the floor ahead of the fall.
      for (const part of body.parts) {
        if (!part.parent) continue;
        part.fallen ??= q4(part.parent.body.rotation()).invert().multiply(q4(part.body.rotation()));
        part.target.copy(part.fallen);
      }
      const reach = actor.fallDirection.clone().multiplyScalar(Math.cos(BRACE.below)).add(new THREE.Vector3(0, -Math.sin(BRACE.below), 0));
      for (const side of SIDES) {
        const arm = body.part('upper_arm' + side), forearm = body.part('forearm' + side), rotation = q4(arm.body.rotation());
        const out = actor.right.clone().multiplyScalar(side === 'R' ? .25 : -.25), aim = reach.clone().add(out).normalize();
        const turn = new THREE.Quaternion().setFromUnitVectors(arm.axis.clone().applyQuaternion(rotation).normalize(), aim);
        arm.target.copy(q4(arm.parent.body.rotation()).invert().multiply(turn.multiply(rotation)));
        forearm.target.copy(forearm.straight.clone().multiply(new THREE.Quaternion().setFromAxisAngle(forearm.bend, BRACE.elbow)));
      }
    } else if (EXTERNAL.has(actor.external)) {
      // Another controller sets the targets after this; the feet stay where they are while the floor holds them.
      body.parts.forEach((part, i) => part.target.copy(actor.table[0].rel[i]));
    } else if (actor.kind === 'stand' || actor.halt) {
      standPlan(actor, row, center, velocity, tick, seconds);
    } else {
      gaitPlan(actor, t, center, velocity, qP, tick, seconds);
    }
    if (anchor) anchorFeet(actor, tick, seconds);
    reaction(actor, center, velocity, tick, seconds);
    if (trace && tick % 16 === 0) {
      actor.trace ??= [];
      actor.trace.push({ t: seconds, phi: +frac(actor.phi).toFixed(3), stance: actor.plan?.stance.join('') ?? '', loaded: SIDES.filter((s) => actor.loaded[s]).join(''),
        fixed: SIDES.filter((s) => body.part('foot' + s).hold).join(''), mode: actor.external ?? actor.mode,
        com: center.toArray().map((x) => +x.toFixed(3)), vel: velocity.toArray().map((x) => +x.toFixed(2)), u: +((t - actor.stepStart) / (actor.ref.cycle / 2)).toFixed(2),
        feet: SIDES.map((side) => {
          const foot = body.part('foot' + side), p = v3(foot.body.translation()), q = q4(foot.body.rotation());
          const low = foot.sole.reduce((best, local) => { const w = local.clone().applyQuaternion(q).add(p); return w.y < best.y ? w : best; }, new THREE.Vector3(0, Infinity, 0));
          const v = v3(foot.body.velocityAtPoint(xyz(low)));
          return `${side}${actor.loaded[side] ? '*' : ' '}${Math.round(actor.load[side])}N y${(low.y * 1000).toFixed(0)} vs${Math.hypot(v.x, v.z).toFixed(2)} x${p.x.toFixed(2)}`;
        }).join(' '),
        tilt: +(new THREE.Vector3(0, 1, 0).applyQuaternion(qP).angleTo(new THREE.Vector3(0, 1, 0).applyQuaternion(actor.heading.clone().multiply(row.pelvis))) * 180 / Math.PI).toFixed(1),
        worst: body.parts.filter((part) => part.parent && !part.rigid).map((part) => [part.name, rotationVector(q4(part.parent.body.rotation()).multiply(part.target).multiply(q4(part.body.rotation()).invert())).length()])
          .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, angle]) => `${name}:${(angle * 180 / Math.PI).toFixed(0)}`).join(' ') });
    }
  }

  // Weight shares of two feet for a force on the centre of mass: the floor's centre of pressure the force asks for
  // (where its line through the centre of mass meets the floor), between the soles. Shifting the pressure first is
  // what moves the centre of mass (to stand on the left foot, the right one pushes first).
  function pressureShares(body, force, center, sides) {
    if (sides.length < 2 || !(force.y > 1e-6)) return Object.fromEntries(sides.map((side) => [side, 1]));
    const p = center.clone().setY(0).addScaledVector(force.clone().setY(0), -center.y / force.y);
    const [a, b] = sides.map((side) => {
      const sole = solePolygon(body.part('foot' + side));
      return new THREE.Vector3(sole.reduce((x, q) => x + q[0], 0) / sole.length, 0, sole.reduce((z, q) => z + q[1], 0) / sole.length);
    });
    const across = b.clone().sub(a), t = THREE.MathUtils.clamp(p.sub(a).dot(across) / Math.max(1e-6, across.lengthSq()), 0, 1);
    return { [sides[0]]: 1 - t, [sides[1]]: t };
  }

  // Two-bone IK of a leg toward an ankle path (world) with a foot pitch: joint targets of thigh, shin and foot.
  function legTargets(actor, side, path, pitch, qP) {
    const { body, ref, heading } = actor, local = heading.clone().invert();
    const hip = v3(body.part('thigh' + side).body.translation()).applyQuaternion(local);
    const legs = ref.legPose(side, hip, path.clone().applyQuaternion(local), pitch).map(({ q }) => heading.clone().multiply(q));
    body.part('thigh' + side).target.copy(qP.clone().invert().multiply(legs[0]));
    body.part('shin' + side).target.copy(legs[0].clone().invert().multiply(legs[1]));
    body.part('foot' + side).target.copy(legs[1].clone().invert().multiply(legs[2]));
  }

  // The middle of the part of a sole on the floor (world [x, z]).
  function soleMiddle(foot) {
    const poly = contactPolygon(foot);
    return poly.reduce((m, q) => [m[0] + q[0] / poly.length, m[1] + q[1] / poly.length], [0, 0]);
  }

  // A standing actor pushed off its feet (a helper holding someone up, a halted walker shoved) steps: the foot nearer
  // the capture point goes to it while the other keeps the weight, and the hold point follows the body. Returns the
  // feet that carry this tick, or null when no step is under way.
  function standStep(actor, center, velocity, tick, seconds) {
    const { body, ref } = actor;
    let step = actor.step;
    if (!step) {
      // Off unless asked for (tune.reactStep): measured, a step taken while the body is being pushed costs the
      // helper its balance sooner than holding its ground and letting the floor go when it must.
      if (gains.reactStep !== true || !actor.allowStep || actor.mode === 'fall' || EXTERNAL.has(actor.external)) return null;
      const feet = SIDES.filter((side) => actor.loaded[side] || body.part('foot' + side).hold);
      if (feet.length < 2) return null;
      const h = Math.max(.3, center.y), omega = Math.sqrt(GRAVITY / h);
      const xi = new THREE.Vector3(center.x + velocity.x / omega, 0, center.z + velocity.z / omega);
      const polygon = hull2d(feet.flatMap((side) => contactPolygon(body.part('foot' + side))));
      const gap = outside(polygon, [xi.x, xi.z]);
      if (!(gap > (gains.stepMargin ?? .03))) return null;
      // The foot that has less to travel to the capture point steps; a tie goes to the one carrying less.
      const reach = (side) => { const m = soleMiddle(body.part('foot' + side)); return Math.hypot(m[0] - xi.x, m[1] - xi.z); };
      const side = [...feet].sort((a, b) => (reach(a) - reach(b)) || (actor.load[a] - actor.load[b]))[0];
      const base = soleMiddle(body.part('foot' + other(side))), direction = new THREE.Vector3(xi.x - base[0], 0, xi.z - base[1]);
      if (direction.lengthSq() < 1e-6) return null;
      direction.normalize();
      // A little beyond the capture point, as far as the support foot's leg can still reach.
      const target = xi.clone().addScaledVector(direction, gains.stepOvershoot ?? .06), span = target.clone().sub(new THREE.Vector3(base[0], 0, base[1]));
      if (span.length() > (gains.stepReach ?? .6)) target.copy(new THREE.Vector3(base[0], 0, base[1]).addScaledVector(span.normalize(), gains.stepReach ?? .6));
      // The feet stay on their own sides: a step along the route keeps the stance width, a step across goes outward.
      const own = soleMiddle(body.part('foot' + side)), along = Math.abs(direction.dot(actor.right)) < .35;
      if (along) target.addScaledVector(actor.right, own[0] * actor.right.x + own[1] * actor.right.z - (target.x * actor.right.x + target.z * actor.right.z));
      else {
        const across = target.dot(actor.right), least = .4 * (own[0] * actor.right.x + own[1] * actor.right.z);
        if ((side === 'R' ? across : -across) < Math.abs(least)) target.addScaledVector(actor.right, (side === 'R' ? Math.abs(least) : -Math.abs(least)) - across);
      }
      actor.step = { side, from: v3(body.part('foot' + side).body.translation()), target, start: actor.time, duration: gains.stepTime ?? .28 };
      step = actor.step;
      events.push({ tick, seconds, id: actor.id, kind: 'recovery_step', reason: 'capture_point', foot: side, gap_m: round(gap) });
    }
    const w = THREE.MathUtils.clamp((actor.time - step.start) / step.duration, 0, 1), s = smooth5(w);
    const path = step.from.clone().lerp(step.target, s);
    path.y = THREE.MathUtils.lerp(step.from.y, ref.leg[step.side].height, s) + (ref.params.clearance ?? .06) * Math.sin(Math.PI * w) ** 2;
    legTargets(actor, step.side, path, 0, q4(body.part('pelvis').body.rotation()));
    if (w >= 1 || (w > .6 && actor.touching[step.side] && actor.loaded[step.side])) {
      actor.step = null;
      // The body has moved with the push: hold where it is now.
      actor.origin.set(center.x, actor.origin.y, center.z);
      const foot = v3(body.part('foot' + step.side).body.translation());
      events.push({ tick, seconds, id: actor.id, kind: 'recovery_step_landed', foot: step.side, error_m: round(Math.hypot(foot.x - step.target.x, foot.z - step.target.z)) });
      return SIDES.filter((side) => actor.loaded[side]);
    }
    return [other(step.side)].filter((side) => actor.loaded[side] || body.part('foot' + side).hold);
  }

  // Standing: hold the standing pose, the centre of mass over the point it started at, both feet carrying.
  function standPlan(actor, row, center, velocity, tick, seconds) {
    const { body } = actor, stepping = actor.step?.side ?? null;
    body.parts.forEach((part, i) => part.target.copy(row.rel[i]));
    if (actor.ankleBalance) return;
    // Feet on the floor stay flat in the world: the ankles do not pull the shins back to the standing angles, the
    // force on the centre of mass balances.
    for (const side of SIDES) {
      if (!actor.loaded[side] || side === stepping || gains.control === 'id') continue;
      const flat = actor.heading.clone().multiply(row.thigh[side]).multiply(row.rel[INDEX.get('shin' + side)]).multiply(row.rel[INDEX.get('foot' + side)]);
      body.part('foot' + side).target.copy(q4(body.part('shin' + side).body.rotation()).invert().multiply(flat));
    }
    const [kh, dh] = gains.stand, [kv, dv] = gains.vertical;
    // What the other actor (or the trip) pushes with, filtered over 50 ms and kept within what the floor can hold:
    // the legs hold against it instead of waiting for the drift.
    actor.push.lerp(actor.ext.force, Math.min(1, dt / .05));
    // While a step is under way the body goes with the push (the step catches it); otherwise it is held where it stands.
    // A body still moving (a halted walker, a shoved helper) is not yanked back to its hold point: the steps slow it.
    const pull = actor.origin.clone().sub(center), calm = 1 - THREE.MathUtils.smoothstep(Math.hypot(velocity.x, velocity.z), .15, .5);
    if (stepping) pull.set(0, pull.y, 0);
    else { pull.x *= calm; pull.z *= calm; }
    const force = new THREE.Vector3(kh * pull.x - dh * velocity.x, GRAVITY + kv * calm * pull.y - dv * velocity.y, kh * pull.z - dh * velocity.z)
      .multiplyScalar(body.mass * body.level);
    if (gains.feedforward !== false) { force.x -= actor.push.x; force.z -= actor.push.z; }
    force.y = THREE.MathUtils.clamp(force.y, .4 * GRAVITY * body.mass * body.level, 1.5 * GRAVITY * body.mass * body.level);
    // The floor can only give so much sideways: the plan asks for no more than the friction cone holds.
    const flat = Math.hypot(force.x, force.z), limit = config.friction * force.y;
    if (flat > limit) { force.x *= limit / flat; force.z *= limit / flat; }
    const stance = standStep(actor, center, velocity, tick, seconds) ?? SIDES.filter((side) => actor.loaded[side]);
    // Each foot carries the share of the force that puts the pressure under the centre of mass (between the ankles):
    // shares by measured load would feed back (the more loaded leg pushes harder and takes more).
    actor.plan = { stance, share: pressureShares(body, force, center, stance), swing: stepping ? [stepping] : [], torso: actor.heading.clone().multiply(row.pelvis), force: stance.length ? force : null };
    actor.plan.id = idSupport(actor, ['L', 'R']);
    if (actor.plan.id) actor.plan.id.accel = comAccel(actor, center, velocity, { position: actor.origin, velocity: new THREE.Vector3() }, SIDES.filter((side) => actor.touching[side]));
  }

  // Inverse dynamics needs a foot on the floor to root the body at: the one that carries most (with the other's share
  // of the floor wrench, when it bears too).
  // sides: the feet that may carry; trailing: the foot unloading over the double support and the share it may keep.
  // The root is the foot longest on the floor (a foot just landed still rolls and would be thrown by a root's torques);
  // the second foot's share of the floor wrench is kept between `min` and `max`.
  function idSupport(actor, sides, trailing = null) {
    if (gains.control !== 'id') return null;
    const on = sides.filter((side) => actor.touching[side] || actor.body.part('foot' + side).hold);
    if (!on.length) return null;
    const [root, second = null] = [...on].sort((a, b) => actor.held[b] - actor.held[a]);
    let [min, max] = [0, 1];
    if (second && trailing) [min, max] = second === trailing.side ? [0, trailing.keep] : [1 - trailing.keep, 1];
    return { root, second, min, max };
  }

  // The acceleration of the centre of mass toward a goal (position, velocity, acceleration): springs and dampers across
  // and in height, the horizontal part kept to what the feet on the floor can give (the pressure point it asks for, on
  // the line from the centre of mass along the force, inside their soles).
  function comAccel(actor, center, velocity, goal, sides) {
    const [kh, dh] = gains.comAcross, [kv, dv] = gains.comHeight;
    const a = goal.position.clone().sub(center), w = goal.velocity.clone().sub(velocity);
    const accel = new THREE.Vector3(kh * a.x + dh * w.x, kv * a.y + dv * w.y, kh * a.z + dh * w.z).add(goal.accel ?? new THREE.Vector3());
    accel.y = THREE.MathUtils.clamp(accel.y, -.5 * GRAVITY, .5 * GRAVITY);
    const polygon = hull2d(sides.flatMap((side) => contactPolygon(actor.body.part('foot' + side))));
    if (polygon.length && center.y > .1) {
      const lever = center.y / (GRAVITY + accel.y), p = [center.x - accel.x * lever, center.z - accel.z * lever], [x, z] = clampToPolygon(polygon, p);
      accel.x = (center.x - x) / lever;
      accel.z = (center.z - z) / lever;
    }
    return accel;
  }

  // The part of a sole on the floor now (world [x, z]): its points within 10 mm of the floor.
  function contactPolygon(foot) {
    const p = v3(foot.body.translation()), q = q4(foot.body.rotation());
    const low = foot.sole.map((local) => local.clone().applyQuaternion(q).add(p)).filter((w) => w.y < .01).map((w) => [w.x, w.z]);
    return low.length >= 3 ? hull2d(low) : low.length ? low : solePolygon(foot);
  }

  // Walking and running, after Coros et al. 2010 (generalized biped walking control): steps from heel strike to heel
  // strike. The swing foot goes where an inverted pendulum would be caught, landing `alpha` seconds of route speed short
  // of it, on the reference's lift and two-bone leg; the legs on the floor carry the weight and the speed error as one
  // force at the hips, handed from the trailing leg to the leading one over the double support.
  function gaitPlan(actor, t, center, velocity, qP) {
    const { body, ref, heading } = actor, half = actor.recovery ? actor.recovery.half : ref.cycle / 2, lift = Math.max(0, 2 * ref.params.duty - 1);
    let u = (t - actor.stepStart) / half;
    const coming = other(actor.stance);
    // The step ends when the swing foot touches the floor (geometry, not load: the leg must stop reaching at once).
    // A scuff mid-swing, or a touch behind the centre of mass, is not a landing.
    const ahead = v3(body.part('foot' + coming).body.translation()).sub(center).dot(actor.forward) > -(gains.behind ?? .05);
    if ((gains.touchSwitch ?? true ? actor.touching[coming] : actor.held[coming] === landing) && u > (gains.earliest ?? .6) && ahead) {
      if (probe) actor.landing = { t, side: coming, target: actor.from?.target?.clone() ?? null, foot: v3(body.part('foot' + coming).body.translation()), center: center.clone(), velocity: velocity.clone(), u };
      const previous = actor.stance;
      actor.stance = coming;
      // The step just ended, as measured: its duration and the centre of mass's advance along the route.
      const along = center.dot(actor.forward);
      if (actor.landedAt) actor.lastStep = { T: t - actor.landedAt.t, d: along - actor.landedAt.along };
      actor.landedAt = { t, along };
      actor.stepStart = t;
      actor.from = null;
      // The landing leg holds the hip angle it landed with (the reference's would swing it to the reference's spot),
      // and its knee starts from the bend it landed with (the swing IK's), not the reference's straight stance.
      const [thigh, shin] = ['thigh', 'shin'].map((name) => body.part(name + coming));
      actor.landed = q4(shin.parent.body.rotation()).invert().multiply(q4(shin.body.rotation()));
      actor.landedHip = q4(thigh.parent.body.rotation()).invert().multiply(q4(thigh.body.rotation()));
      // Every leg joint starts the step from where it is: the new targets come in over `settle` seconds.
      actor.switched = new Map(SIDES.flatMap((side) => ['thigh', 'shin', 'foot'].map((name) => {
        const part = body.part(name + side);
        return [part, q4(part.parent.body.rotation()).invert().multiply(q4(part.body.rotation()))];
      })));
      u = 0;
      if (actor.recovery) {
        // The recovery step landed: the obstacle is behind, the caught foot (which carried the body) is free again,
        // and the trip ends here.
        body.part('foot' + previous).pin = null;
        events.push({ tick: Math.round(t * hz), seconds: round(t), id: actor.id, kind: 'recovery_step_landed', foot: actor.recovery.side, caught: previous });
        actor.recovery = null;
        if (trip && trip.actor === actor && trip.until !== null) {
          events.push({ tick: Math.round(t * hz), seconds: round(t), id: actor.id, kind: 'trip_end', impulse_ns: round(trip.impulse) });
          trip.until = null;
        }
        // resume_route false: the walk stops here, the actor stands where the step caught it.
        if (!config.resumeRoute) {
          actor.halt = true;
          actor.mode = 'stand';
          actor.origin.set(center.x, actor.origin.y, center.z);
          events.push({ tick: Math.round(t * hz), seconds: round(t), id: actor.id, kind: 'halt' });
        }
      } else if (actor.mode === 'stumble' && !trip?.until) actor.mode = actor.kind;
    }
    const support = actor.stance, swing = other(support);
    actor.phi = ref.strike[support] + .5 * Math.min(u, 1);
    const row = sampleTable(actor.table, actor.phi);
    body.parts.forEach((part, i) => part.target.copy(row.rel[i]));
    if (actor.landedHip) body.part('thigh' + support).target.copy(actor.landedHip);
    if (actor.landed) body.part('shin' + support).target.copy(actor.landed.clone().slerp(row.rel[INDEX.get('shin' + support)], smooth5(Math.min(1, (t - actor.stepStart) / (gains.settle ?? .12)))));
    const footWorld = (side, pitch) => heading.clone().multiply(new THREE.Quaternion().setFromAxisAngle(AXIS_Z, pitch).multiply(ref.leg[side].footQ));
    // A foot on the floor keeps the reference's pitch in the world: flat, then rolling onto the toe late in the stance.
    for (const side of gains.control === 'id' ? [] : [support, ...(actor.loaded[swing] ? [swing] : [])]) {
      const foot = body.part('foot' + side), world = foot.hold ? q4(foot.hold.q) : footWorld(side, row.feet[side].pitch);
      foot.target.copy(q4(body.part('shin' + side).body.rotation()).invert().multiply(world));
    }
    // Stance leg by IK (gains.stanceIK): the hip and knee aim at the leg that connects the hip where it is to the
    // foot where it is planted, so the leg's own muscles hold that line instead of pulling the hip back to where the
    // reference's absolute pose says it should be (measured: that pull brakes the body by 4–9 m/s² in the run).
    if (gains.stanceIK && gains.control !== 'id' && (body.part('foot' + support).hold || actor.loaded[support])) {
      const local = heading.clone().invert();
      const hip = v3(body.part('thigh' + support).body.translation()).applyQuaternion(local);
      const ankle = v3(body.part('foot' + support).body.translation()).applyQuaternion(local);
      const legs = ref.legPose(support, hip, ankle, 0).map(({ q }) => heading.clone().multiply(q));
      body.part('thigh' + support).target.copy(qP.clone().invert().multiply(legs[0]));
      body.part('shin' + support).target.copy(legs[0].clone().invert().multiply(legs[1]));
    }
    // The swing under way at `at` finishes as the reference drew it; placement starts with the first step in physics.
    if ((actor.from !== undefined || gains.firstIK || gains.hermite || actor.recovery) && (!actor.loaded[swing] || u >= lift || actor.recovery)) {
      const foot = body.part('foot' + swing), ankle = v3(foot.body.translation());
      // hermite (experiment, off by default): the first swing after the handover starts with the ankle's own velocity
      // (velocityAtPoint at the body origin: linvel is the centre of mass's) and ends at rest over the spot.
      if (!actor.from) {
        actor.from = { p: ankle.clone(), u };
        if (gains.hermite && !actor.swung) actor.from.v0 = v3(foot.body.velocityAtPoint(xyz(ankle))).setY(0);
        actor.swung = true;
      }
      const h = Math.max(.3, center.y), flat = velocity.clone().setY(0);
      const caught = flat.clone().multiplyScalar(Math.sqrt(h / GRAVITY + flat.lengthSq() / (4 * GRAVITY * GRAVITY)));
      caught.addScaledVector(actor.right, ((gains.sideways ?? 1) - 1) * caught.dot(actor.right));
      // Across while high, then down: the foot reaches its spot by 70% of the swing and sets down vertically.
      // minSwing (experiment, default .2): shortest share of a step the remaining swing is spread over (a handover
      // mid-swing otherwise asks the foot for 6–10 m/s and it overshoots its spot by 15–22 cm).
      const w = THREE.MathUtils.clamp((u - actor.from.u) / Math.max(gains.minSwing ?? .2, 1 - actor.from.u), 0, 1), s = smooth5(Math.min(1, w / (gains.across ?? .7)));
      // The landing spot follows the centre of mass until late in the swing, then stays: the foot comes down still.
      // A recovery step keeps following it to the end.
      // xiLive (experiment, off by default): the spot keeps following ξ until the touch.
      if (w < (gains.freeze ?? .55) || actor.recovery || gains.xiLive) {
        if ((gains.placement ?? 'dcm') === 'dcm') {
          // Divergent component of motion (ξ = c + v/ω₀): where it will be at the planned touchdown if the pressure stays on
          // the stance foot, less the offset a periodic walk at the route speed keeps ahead of and inside the new foot.
          const omega = Math.sqrt(GRAVITY / h), grow = Math.exp(omega * half), stance = v3(body.part('foot' + support).body.translation()).setY(0);
          const xi = center.clone().setY(0).addScaledVector(flat, 1 / omega);
          const due = stance.clone().add(xi.sub(stance).multiplyScalar(Math.exp(omega * Math.max(.05, half - (t - actor.stepStart)))));
          const side = swing === 'R' ? 1 : -1, wide = 2 * actor.width * (gains.dcmWidth ?? 1);
          // landShift: metres the foot lands short of that spot, back toward the centre of mass (a foot planted far
          // ahead brakes the body: measured 0,25–0,37 m ahead at touchdown in the run).
          // periodMeasured (experiment, off by default): the periodic offset b = v·T/(e^{ωT} − 1) from the last step as
          // measured (its duration and the centre of mass's mean speed over it), not from the plan.
          const step = gains.periodMeasured && actor.lastStep?.T > .05 ? actor.lastStep : null;
          const back = step ? Math.max(0, step.d / step.T) * step.T / (Math.exp(omega * step.T) - 1) : actor.speed * half / (grow - 1);
          actor.from.target = due.addScaledVector(actor.forward, -back - (gains.landShift ?? 0)).addScaledVector(actor.right, side * wide / (grow + 1));
        } else {
          actor.from.target = center.clone().setY(0).add(caught).addScaledVector(actor.forward, -gains.alpha * actor.speed - (gains.landShift ?? 0))
            .addScaledVector(actor.right, swing === 'R' ? actor.width : -actor.width);
        }
        // landUnder (experiment, off by default): pull the spot along the route toward where the centre of mass will be
        // at the planned touchdown, so the sole's line to the centre of mass stops pointing backward.
        if (gains.landUnder > 0) {
          const under = center.clone().setY(0).addScaledVector(flat, Math.max(0, half - (t - actor.stepStart)));
          const ahead = actor.from.target.clone().sub(under).dot(actor.forward);
          actor.from.target.addScaledVector(actor.forward, -gains.landUnder * ahead);
        }
      }
      const { target } = actor.from;
      const path = actor.from.p.clone().lerp(target, s);
      if (actor.from.v0) {
        // Cubic Hermite across the floor: p0 with v0 at the start, the spot with zero horizontal velocity at `across`.
        const across = gains.across ?? .7, x = Math.min(1, w / across);
        const T = across * Math.max(gains.minSwing ?? .2, 1 - actor.from.u) * half, x2 = x * x, x3 = x2 * x;
        const flatPath = actor.from.p.clone().setY(0).multiplyScalar(2 * x3 - 3 * x2 + 1).addScaledVector(actor.from.v0, (x3 - 2 * x2 + x) * T)
          .addScaledVector(target.clone().setY(0), 3 * x2 - 2 * x3);
        path.x = flatPath.x; path.z = flatPath.z;
      }
      // Lift and set down at rest, on the floor a little before the step is due (an early floor finds the foot slow).
      // Down only once the foot is over its spot (a lagging leg set down early lands short), or when the step is late.
      const off = ankle.clone().setY(0).distanceTo(target.clone().setY(0));
      if (gains.overSpot && w >= (gains.descend ?? .65) && off > .03 && u < 1.2) actor.from.hold = Math.max(actor.from.hold ?? 0, w);
      const lowerFrom = Math.max(gains.descend ?? .65, gains.overSpot && actor.from.hold && off > .03 ? w : (actor.from.hold ?? 0));
      const high = smooth5(Math.min(1, w / .3)) - smooth5(THREE.MathUtils.clamp((w - lowerFrom) / .3, 0, 1));
      // Due on the floor and not there yet (the leg lags its path by a centimetre or two): keep reaching down.
      const late = w >= 1 ? (gains.reach ?? .01) + (gains.seek ?? .4) * Math.max(0, u - 1) : 0;
      path.y = THREE.MathUtils.lerp(actor.from.p.y, ref.leg[swing].height, s) + ref.params.clearance * high - late;
      // swingDamp (experiment, off by default): Cartesian damping of the swing foot about its path, in seconds. The leg
      // aims ahead of the path by minus τ times the foot's horizontal velocity relative to the path's.
      if (gains.swingDamp > 0) {
        const plain = path.clone(), last = actor.from.last;
        if (last && t > last.t) {
          const relative = v3(foot.body.velocityAtPoint(xyz(ankle))).sub(plain.clone().sub(last.path).divideScalar(t - last.t)).setY(0);
          path.addScaledVector(relative, -gains.swingDamp);
        }
        actor.from.last = { path: plain, t };
      }
      // The swing ankle's goal for the Cartesian leg (tune.cartSwing): the path before swingDamp, and its velocity.
      if (gains.cartSwing) {
        const goal = path.clone(), last = actor.from.goal;
        actor.from.goal = { side: swing, p: goal, v: last && t > last.t ? goal.clone().sub(last.p).divideScalar(t - last.t) : actor.from.v0?.clone() ?? new THREE.Vector3(), t };
        if (gains.swingDamp > 0) actor.from.goal.p.copy(actor.from.last.path);
      }
      if (probe) { actor.path = path.clone(); actor.pathParts = { u, w, s, high, target: target.toArray(), from: actor.from.p.toArray(), fu: actor.from.u }; }
      // The swing foot stays level (the reference's toe drops after toe-off and scuffs) and lifts its toe to land heel first.
      legTargets(actor, swing, path, ref.params.strike * smooth5(THREE.MathUtils.clamp((w - .5) / .4, 0, 1)), qP);
    }
    if (actor.switched) {
      const blend = smooth5(Math.min(1, (t - actor.stepStart) / (gains.blend ?? .12)));
      if (blend >= 1) actor.switched = null;
      else for (const [part, from] of actor.switched) part.target.copy(from.clone().slerp(part.target, blend));
    }
    const [kv, dv] = gains.vertical, [ks, kc] = gains.speed;
    // Height held softly about the reference's mean (the stance leg's arc makes the bob; tracking the reference's own
    // bob through the leg force threw the body into the air at mid-stance).
    actor.meanHeight ??= actor.table.reduce((sum, r) => sum + r.com.y, 0) / actor.table.length;
    const [goal, rising] = (gains.trackBob ?? (gains.slipRun === true && ref.gait === 'run')) ? [row.com.y, row.rise] : [actor.meanHeight, 0];
    const up = THREE.MathUtils.clamp(GRAVITY + kv * (goal - center.y) + dv * (rising - velocity.y), 0, (gains.verticalMax ?? (gains.slipRun === true && ref.gait === 'run' ? 2.4 : 1.6)) * GRAVITY);
    const force = new THREE.Vector3(0, up, 0).addScaledVector(actor.forward, ks * (actor.speed - velocity.dot(actor.forward)))
      .addScaledVector(actor.right, -kc * velocity.dot(actor.right)).multiplyScalar(body.mass * body.level);
    // Double support: the pressure point the force asks for sets the shares, and the trailing foot is unloaded by the
    // time it lifts.
    const share = pressureShares(body, force, center, [support, swing]);
    share[swing] = Math.min(share[swing], actor.loaded[swing] && lift > 0 ? 1 - smooth5(Math.min(1, u / lift)) : 0);
    share[support] = 1 - share[swing];
    actor.plan = { stance: [support, swing], share, swing: [swing], torso: heading.clone().multiply(row.pelvis), force };
    actor.plan.id = idSupport(actor, actor.loaded[swing] ? [support, swing] : [support], { side: swing, keep: lift > 0 ? 1 - smooth5(Math.min(1, u / lift)) : 0 });
    if (actor.plan.id) {
      // The reference's centre of mass over the stance foot (where it planted), at the reference's pace.
      const ankle = v3(body.part('foot' + support).body.translation()), base = row.ankle[support].clone().applyQuaternion(heading);
      // Across: the reference's centre of mass over the planted foot, at its pace; in height, held about its mean (the
      // stance leg's arc makes the bob: tracking the reference's own threw the body into the air).
      actor.meanHeight ??= actor.table.reduce((sum, r) => sum + r.com.y, 0) / actor.table.length;
      const bob = gains.bob ?? 'position';
      const position = ankle.clone().add(row.com.clone().applyQuaternion(heading).sub(base)).setY(bob === 'mean' ? actor.meanHeight : row.com.y);
      const pace = row.comVelocity[support].clone().applyQuaternion(heading);
      if (bob !== 'full') pace.y = 0;
      actor.plan.id.accel = comAccel(actor, center, velocity, { position, velocity: pace }, SIDES.filter((side) => actor.touching[side]));
    }
  }

  // The recovery step after a trip on the swing foot (the stumble): the caught foot cannot reach ahead, so the obstacle
  // holds it where it was caught and it carries the body, while the foot that was carrying lets go and takes a quick
  // step to where the capture point will be. resume_route decides whether the walk goes on after it lands.
  function recover(actor, t, tick, seconds) {
    const { body, ref } = actor, caught = config.trip.foot, side = other(caught);
    const [thigh, shin] = ['thigh', 'shin'].map((name) => body.part(name + caught));
    actor.stance = caught;
    actor.stepStart = t;
    actor.from = null;
    actor.landed = q4(shin.parent.body.rotation()).invert().multiply(q4(shin.body.rotation()));
    actor.landedHip = q4(thigh.parent.body.rotation()).invert().multiply(q4(thigh.body.rotation()));
    actor.recovery = { side, start: t, half: ref.cycle / 2 * (gains.recoveryTime ?? .55) };
    actor.switched = new Map(SIDES.flatMap((s) => ['thigh', 'shin', 'foot'].map((name) => {
      const part = body.part(name + s);
      return [part, q4(part.parent.body.rotation()).invert().multiply(q4(part.body.rotation()))];
    })));
    const foot = body.part('foot' + caught);
    foot.barred = false;
    foot.pin = { p: { ...foot.body.translation() }, q: { ...foot.body.rotation() } };
    events.push({ tick, seconds, id: actor.id, kind: 'recovery_step', reason: 'trip', foot: side, caught });
  }

  // Anchoring: a landed stance foot is held by the floor (kinematic) until the step moves on, unless it was let go for
  // its wrench and has not landed again.
  function anchorFeet(actor, tick, seconds) {
    const { body } = actor;
    for (const side of SIDES) {
      const foot = body.part('foot' + side);
      if (!actor.loaded[side]) foot.barred = false;
      // A pinned foot (a caught swing foot: the obstacle holds it) stays where it was caught; a foot that is stepping
      // lets go at once.
      const want = actor.mode !== 'fall' && (!!foot.pin || (EXTERNAL.has(actor.external) ? !!foot.hold
        : actor.kind === 'stand' || actor.halt ? (actor.loaded[side] || !!foot.hold) && !(actor.step && actor.step.side === side)
          : side === actor.stance && (actor.held[side] >= landing || !!foot.hold)
            // anchorLate (experiment, off by default): a landed foot is anchored only once the trailing foot is off.
            && (!gains.anchorLate || !!foot.hold || !actor.touching[other(side)])));
      if (want && !foot.hold && !foot.barred) {
        foot.body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
        foot.hold = foot.pin ? { p: { ...foot.pin.p }, q: { ...foot.pin.q } } : { p: foot.body.translation(), q: foot.body.rotation() };
      } else if (!want && foot.hold) {
        letGo(actor, side, tick, seconds, null);
      }
      if (foot.hold) {
        foot.body.setNextKinematicTranslation(foot.hold.p);
        foot.body.setNextKinematicRotation(foot.hold.q);
      }
    }
  }

  function letGo(actor, side, tick, seconds, reason) {
    const foot = actor.body.part('foot' + side);
    foot.pin = null;
    if (!foot.hold) return;
    foot.body.setBodyType(R.RigidBodyType.Dynamic, true);
    foot.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    foot.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    foot.hold = null;
    if (reason) {
      foot.barred = true;
      events.push({ tick, seconds, id: actor.id, kind: 'let_go', foot: side, reason });
    }
  }

  // The wrench the floor gives the actor: Newton-Euler on the whole body (filtered), less the other actor and the
  // trip. While feet are anchored it must lie inside the soles on the floor and the friction cone.
  function reaction(actor, center, velocity, tick, seconds) {
    const { body } = actor, momentum = velocity.clone().multiplyScalar(body.mass), spin = angularMomentum(body);
    const fixed = SIDES.filter((side) => body.part('foot' + side).hold);
    if (actor.lastP && fixed.length) {
      const weight = new THREE.Vector3(0, -body.mass * GRAVITY, 0);
      const force = momentum.clone().sub(actor.lastP).divideScalar(dt).sub(weight).sub(actor.ext.force);
      const moment = spin.clone().sub(actor.lastL).divideScalar(dt).sub(center.clone().cross(weight)).sub(actor.ext.moment);
      const blend = Math.min(1, dt / ANCHOR.filter);
      // Start the filter from the static wrench (pressure under the centre of mass) and judge only once it has settled.
      if (!actor.wrench.moment) {
        actor.wrench.force.set(0, body.mass * GRAVITY, 0);
        actor.wrench.moment = new THREE.Vector3(center.x, 0, center.z).cross(actor.wrench.force);
        actor.settle = 3 * ANCHOR.filter;
      }
      actor.settle = Math.max(0, (actor.settle ?? 0) - dt);
      actor.wrench.force.lerp(force, blend);
      actor.wrench.moment.lerp(moment, blend);
      const normal = actor.wrench.force.y, flat = Math.hypot(actor.wrench.force.x, actor.wrench.force.z);
      const soles = SIDES.filter((side) => body.part('foot' + side).hold || actor.loaded[side]).flatMap((side) => {
        const foot = body.part('foot' + side), p = v3(foot.body.translation()), q = q4(foot.body.rotation());
        return foot.sole.map((local) => { const w = local.clone().applyQuaternion(q).add(p); return [w.x, w.z]; });
      });
      const pressure = normal > 0 ? [actor.wrench.moment.z / normal, -actor.wrench.moment.x / normal] : [Infinity, Infinity];
      const margin = outside(hull2d(soles), pressure), ratio = normal > 0 ? flat / normal : Infinity;
      if (!actor.settle) {
        actor.stats.margin = Math.max(actor.stats.margin, Math.min(margin, 1));
        actor.stats.ratio = Math.max(actor.stats.ratio, Math.min(ratio, 10));
      }
      actor.tipFor = 0; // the ankle torque is held to what the soles can give (muscles); `margin` is a check
      actor.slipFor = ratio > config.friction && !actor.settle ? actor.slipFor + dt : 0;
      // The anchored feet share the normal force by how near the centre of pressure lies to each.
      const near = fixed.map((side) => {
        const p = v3(body.part('foot' + side).body.translation());
        return normal > 0 ? 1 / (.02 + Math.hypot(pressure[0] - p.x, pressure[1] - p.z)) : 1;
      });
      fixed.forEach((side, i) => { actor.load[side] = Math.max(0, normal) * near[i] / near.reduce((a, b) => a + b, 0); });
      // The anchors' own vertical reaction over the last step, unfiltered: the whole external force less what the floor
      // gave the parts it touches (measure()), shared between anchored feet as the load is (tune.anchorLimit).
      const anchors = force.y - (actor.floorFree ?? 0), sum = near.reduce((a, b) => a + b, 0);
      actor.anchorY = Object.fromEntries(fixed.map((side, i) => [side, anchors * near[i] / sum]));
      // An actor that can step answers a wrench beyond the friction cone with a step (the standing actor's capture point
      // leaves its feet; the recovery step is under way), not by letting the floor go: only an actor that cannot step,
      // or one already stepping, is let go.
      // A pinned foot is held by an obstacle, not by the floor: its friction cone is not the floor's.
      const pinned = fixed.some((side) => body.part('foot' + side).pin);
      const steps = gains.stepInsteadOfRelease === true && actor.allowStep && actor.mode !== 'fall' && (actor.kind === 'stand' || actor.halt || !!actor.recovery || !!actor.step);
      if (!gains.keepAnchor && !pinned && !steps && (actor.tipFor > ANCHOR.hold || actor.slipFor > ANCHOR.hold)) {
        const reason = actor.tipFor > ANCHOR.hold ? 'tip' : 'slip';
        actor.stats.releases[reason]++;
        for (const side of fixed) letGo(actor, side, tick, seconds, reason);
        actor.tipFor = actor.slipFor = 0;
      }
    } else if (!fixed.length) {
      actor.wrench.force.set(0, body.mass * GRAVITY, 0);
      actor.wrench.moment = null;
    }
    [actor.lastP, actor.lastL] = [momentum, spin];
  }

  // ---- muscles: PD on every joint; the hips of the bearing feet hold the trunk; the stance legs carry the body ----
  // Joint torques by inverse dynamics: every joint driven toward its target as an acceleration (stiffness, damping per
  // unit inertia), the trunk toward its attitude in the world through the stance hip, the body rooted at the foot on
  // the floor; a second foot on the floor takes its share of the floor wrench. What the floor would have to give beyond
  // its friction cone and the soles (the root residual) is measured, never applied.
  function idTorques(actor) {
    const { body, plan } = actor, { root: first, second, min, max } = plan.id, pelvis = body.part('pelvis');
    body.trees.pelvis ??= rootedTree(body, pelvis);
    const tree = body.trees.pelvis;
    const [kp, kd] = gains.joint.map((x) => x * body.level), [kt, dt2] = gains.trunk.map((x) => x * body.level);
    // Each target's own spin (from the last tick, in the world): the damping tracks it instead of braking a moving target.
    const pace = new Map();
    for (const part of tree.order) {
      const link = tree.link.get(part);
      if (!link || link.joint.rigid) continue;
      // Only the swinging leg's targets move on a path worth following; filtered over 20 ms (targets jump at a switch).
      const swinging = gains.pace && plan.swing?.includes(part.side) && /thigh|shin|foot/.test(part.kind) && !actor.loaded[part.side];
      const raw = part.lastTarget && swinging ? rotationVector(part.target.clone().multiply(part.lastTarget.clone().invert())).divideScalar(dt).clampLength(0, 20) : new THREE.Vector3();
      part.pace = (part.pace ?? new THREE.Vector3()).lerp(raw, Math.min(1, dt / .02));
      pace.set(part, part.pace.clone().multiplyScalar(gains.pace ?? 0).applyQuaternion(q4(link.from.body.rotation())));
      part.lastTarget = part.target.clone();
    }
    // Every joint toward its target (stiffness, damping per unit inertia).
    const relative = new Map();
    for (const part of tree.order) {
      const link = tree.link.get(part);
      if (!link || link.joint.rigid) continue;
      relative.set(part, rotationVector(q4(link.from.body.rotation()).multiply(part.target).multiply(q4(part.body.rotation()).invert())).multiplyScalar(kp)
        .addScaledVector(v3(part.body.angvel()).sub(v3(link.from.body.angvel())).sub(pace.get(part)), -kd).clampLength(0, gains.reachLimit ?? 200));
    }
    // The trunk: the centre of mass's acceleration and the attitude in the world.
    const attitude = rotationVector(plan.torso.clone().multiply(q4(pelvis.body.rotation()).invert()));
    attitude.y *= gains.yaw;
    const base = { linear: plan.id.accel?.clone() ?? new THREE.Vector3(), angular: attitude.multiplyScalar(kt).addScaledVector(v3(pelvis.body.angvel()), -dt2) };
    // Feet on the floor stay where they are: their legs move as the trunk requires (any slide or turn damped).
    const onFloor = [first, second].filter(Boolean);
    if (probe) actor.idInput = { relative, base, root: first };
    // The floor wrench the body needs (at the pelvis), shared out to the feet at points of their soles within friction.
    // What the feet cannot give comes off the trunk's accelerations (the whole body's mass and composite inertia), so
    // the torques ask only for motion the floor can carry: a few passes.
    const whole = composite(body), inverse = whole.inertia.clone().invert(), origin = v3(pelvis.body.translation());
    let result = null, external = [], asked = null;
    for (let pass = 0; pass < (gains.passes ?? 3); pass++) {
      for (const side of onFloor) {
        const foot = body.part('foot' + side);
        relative.delete(foot); relative.delete(foot.parent); relative.delete(foot.parent.parent);
      }
      for (const part of tree.order) {
        const link = tree.link.get(part);
        if (!link || link.joint.rigid || relative.has(part)) continue;
        const [k, d] = part.side && /thigh|shin|foot/.test(part.kind) && gains.swingJoint ? gains.swingJoint.map((x) => x * body.level) : [kp, kd];
        relative.set(part, rotationVector(q4(link.from.body.rotation()).multiply(part.target).multiply(q4(part.body.rotation()).invert())).multiplyScalar(k)
          .addScaledVector(v3(part.body.angvel()).sub(v3(link.from.body.angvel())).sub(pace.get(part)), -d).clampLength(0, gains.reachLimit ?? 200));
      }
      for (const side of onFloor) {
        const foot = body.part('foot' + side);
        solveChain(body, tree, legChain(tree, foot), foot, { relative, base, want: { linear: v3(foot.body.linvel()).multiplyScalar(-kd), angular: v3(foot.body.angvel()).multiplyScalar(-kd) } });
      }
      const plain = inverseDynamics(body, tree, { relative, base }), need = plain.floor;
      if (probe && pass === 0) actor.idFirst = plain;
      const all = floorLimits(need, hull2d(onFloor.flatMap((side) => contactPolygon(body.part('foot' + side)))), config.friction, clampToPolygon);
      const shares = { [first]: 1 };
      if (second && all.cop) {
        const middle = (side) => { const poly = contactPolygon(body.part('foot' + side)); return poly.reduce((m, q) => [m[0] + q[0] / poly.length, m[1] + q[1] / poly.length], [0, 0]); };
        const [a, b] = [middle(first), middle(second)], across = [b[0] - a[0], b[1] - a[1]], length = across[0] ** 2 + across[1] ** 2 || 1;
        const t = THREE.MathUtils.clamp(((all.cop[0] - a[0]) * across[0] + (all.cop[1] - a[1]) * across[1]) / length, min, max);
        Object.assign(shares, { [first]: 1 - t, [second]: t });
        shares.offset = [all.cop[0] - a[0] - t * across[0], all.cop[1] - a[1] - t * across[1]];
      }
      external = [];
      for (const side of onFloor) {
        if (!(shares[side] > 0)) continue;
        const foot = body.part('foot' + side), poly = contactPolygon(foot);
        const force = need.force.clone().multiplyScalar(shares[side]);
        force.y = Math.max(0, force.y);
        const flat = Math.hypot(force.x, force.z), limit = config.friction * force.y;
        if (flat > limit) { force.x *= limit / flat; force.z *= limit / flat; }
        const mid = poly.reduce((m, q) => [m[0] + q[0] / poly.length, m[1] + q[1] / poly.length], [0, 0]);
        const aim = second && shares.offset ? [mid[0] + shares.offset[0], mid[1] + shares.offset[1]] : all.cop ?? mid;
        const [x, z] = clampToPolygon(poly, aim);
        external.push({ part: foot, force, point: new THREE.Vector3(x, 0, z) });
      }
      result = inverseDynamics(body, tree, { relative, base, external });
      // The unmet wrench, about the centre of mass, comes off the free limbs first (the swing leg, the arms: their
      // accelerations scaled down), then off the trunk's linear and angular acceleration.
      const about = (floor) => floor.moment.clone().add(origin.clone().sub(whole.center).cross(floor.force));
      let unmet = result.floor, moment = about(unmet);
      asked ??= { force: unmet.force.length(), moment: moment.length() };
      if (unmet.force.length() < 1 && moment.length() < 1) break;
      const held = new Set(onFloor.flatMap((side) => legChain(tree, body.part('foot' + side))));
      // The swing leg places the next foot (the walk's balance): only the arms and the neck give way before the trunk.
      const free = [...relative.keys()].filter((part) => !held.has(part) && (gains.limbsFirst === 'all' || !/thigh|shin|foot/.test(part.kind)));
      if (free.length && gains.limbsFirst !== false) {
        const still = new Map([...relative].map(([part, value]) => [part, held.has(part) ? value : new THREE.Vector3()]));
        const share = about(inverseDynamics(body, tree, { relative, base, external }).floor).sub(about(inverseDynamics(body, tree, { relative: still, base, external }).floor));
        const cut = share.lengthSq() > 1e-9 ? THREE.MathUtils.clamp(moment.dot(share) / share.lengthSq(), 0, 1) : 0;
        if (cut > 0) {
          for (const part of free) relative.get(part).multiplyScalar(1 - cut);
          result = inverseDynamics(body, tree, { relative, base, external });
          unmet = result.floor;
          moment = about(unmet);
          if (unmet.force.length() < 1 && moment.length() < 1) break;
        }
      }
      base.linear.addScaledVector(unmet.force, -1 / whole.mass);
      base.angular.sub(moment.applyMatrix3(inverse));
    }
    // The root residual: what the trunk would still need from outside (never applied), as first asked (beyond the
    // floor's friction and soles) and as left after the trunk gave it up.
    const force = result.floor.force.length(), moment = result.floor.moment.clone().add(origin.clone().sub(whole.center).cross(result.floor.force)).length();
    actor.residual = { force, moment, asked };
    actor.stats.askedForce = Math.max(actor.stats.askedForce ?? 0, asked.force);
    actor.stats.askedMoment = Math.max(actor.stats.askedMoment ?? 0, asked.moment);
    if (probe) {
      // plan.id.accel targets the whole body. The floating base belongs to
      // the pelvis and may already have been updated for an unused next pass.
      // Read the last solved accelerations, before torque clamping, instead.
      const com = new THREE.Vector3(), groundForce = new THREE.Vector3();
      for (const part of body.parts) com.addScaledVector(result.linear.get(part), part.mass / whole.mass);
      for (const push of external) groundForce.add(push.force);
      actor.idBalance = {
        time: actor.time, target: plan.id.accel?.toArray() ?? null, pelvis: result.linear.get(pelvis).toArray(),
        com: com.toArray(), ground: groundForce.toArray(), residual: result.floor.force.toArray(),
      };
    }
    if (probe) actor.idFeet = external.map((e) => ({ part: e.part.name, force: e.force.toArray().map((x) => +x.toFixed(0)), point: [+e.point.x.toFixed(3), +e.point.z.toFixed(3)] }));
    actor.stats.idTicks++;
    actor.stats.residualForce = Math.max(actor.stats.residualForce, force);
    actor.stats.residualMoment = Math.max(actor.stats.residualMoment, moment);
    if (force > 5 || moment > 5) actor.stats.residualTicks++;
    return result.torques;
  }

  function muscles(actor) {
    const { body, plan } = actor;
    if (probe) actor.idBalance = null;
    let torques = plan?.id ? idTorques(actor) : null;
    if (torques && [...torques.values()].some((torque) => !Number.isFinite(torque.x + torque.y + torque.z))) {
      // A singular moment (no foot, the solve degenerate): this tick falls back to the joints' own muscles.
      actor.stats.idFailures = (actor.stats.idFailures ?? 0) + 1;
      if (probe && !actor.nanReported) { actor.nanReported = true; actor.nanAt = { t: actor.time, accel: plan.id.accel?.toArray(), input: actor.idInput }; }
      torques = null;
    }
    if (torques) {
      for (const [part, torque] of torques) {
        actor.stats.torques++;
        if (torque.length() > part.strength) {
          torque.setLength(part.strength);
          actor.stats.saturated++;
          actor.stats.joints[part.name] = (actor.stats.joints[part.name] ?? 0) + 1;
        }
        applyTorque(part, torque, dt);
      }
      if (probe) actor.torques = torques;
      return;
    }
    actor.residual = { force: 0, moment: 0 };
    torques = new Map();
    // A leg bears weight while its foot touches the floor now and carries load (filtered), or is anchored.
    const bearing = SIDES.filter((side) => body.part('foot' + side).hold || (actor.loaded[side] && actor.touching[side]));
    // The knee and ankle of a leg on the floor are compliant: the leg force carries the body, not stiff joint targets.
    const supporting = plan ? [...new Set([...bearing, ...(plan.stance?.slice(0, 1) ?? [])])] : [];
    const soft = new Map(supporting.flatMap((side) => [[body.part('shin' + side), gains.knee ?? 1], [body.part('foot' + side), gains.ankle ?? 1]]));
    // Offline running experiment only. Fade joint tracking back in after
    // touchdown, keeping the planned support force and torque limits intact.
    if (actor.kind === 'run' && gains.absorptionSeconds > 0) {
      for (const side of supporting) {
        const elapsed = actor.held[side] * dt;
        const weight = .15 + .85 * smooth5(Math.min(1, elapsed / gains.absorptionSeconds));
        for (const kind of ['shin', 'foot']) {
          const part = body.part(kind + side);
          soft.set(part, weight * soft.get(part));
        }
      }
    }
    // phased (experiment, off by default): the supporting knee and ankle are compliant only while the centre of mass
    // falls (absorption); once it rises they are stiff and the knee target opens toward straight (push-off).
    // anchorLimit (experiment, off by default): an anchored leg's joint-space tracking is scaled down while its anchor
    // gives more vertical reaction than the plan asked of that leg over the same step. Asked and realized go through the
    // same filter (same lag); the denominator is held to a tenth of the weight; the scale moves smoothly (tau).
    if (gains.anchorLimit) {
      const { tau = .02, min = .2, floor = .1 } = gains.anchorLimit, blend = Math.min(1, dt / tau), low = floor * body.mass * GRAVITY;
      actor.pdScale ??= { L: 1, R: 1 }; actor.anchorF ??= { L: { asked: 0, real: 0 }, R: { asked: 0, real: 0 } };
      for (const side of SIDES) {
        const f = actor.anchorF[side], held = body.part('foot' + side).hold && actor.anchorY?.[side] !== undefined;
        f.asked += ((held ? actor.asked?.[side] ?? 0 : 0) - f.asked) * blend;
        f.real += ((held ? actor.anchorY[side] : 0) - f.real) * blend;
        const ratio = f.real / Math.max(low, f.asked), want = held && ratio > 1 ? Math.max(min, 1 / ratio) : 1;
        actor.pdScale[side] += (want - actor.pdScale[side]) * blend;
        if (actor.pdScale[side] < 1) for (const kind of ['thigh', 'shin', 'foot']) { const part = body.part(kind + side); soft.set(part, (soft.get(part) ?? 1) * actor.pdScale[side]); }
      }
    }
    const pushed = new Map();
    if (gains.phased && supporting.length) {
      const { soft: give = .3, stiff = 1, extend = .5 } = gains.phased, rising = centerOfMass(body).velocity.y >= 0;
      for (const side of supporting) {
        for (const kind of ['shin', 'foot']) { const part = body.part(kind + side); soft.set(part, (rising ? stiff : give) * soft.get(part)); }
        const shin = body.part('shin' + side);
        if (rising && extend > 0) pushed.set(shin, shin.target.clone().slerp(new THREE.Quaternion(), extend));
      }
    }
    for (const part of body.parts) {
      if (!part.parent || part.rigid) continue;
      const free = part.kind === 'foot' && !bearing.includes(part.side);
      torques.set(part, muscleTorque(part, pushed.get(part) ?? part.target, free).multiplyScalar(soft.get(part) ?? 1));
    }
    if (plan && !gains.noGravity) {
      // Gravity compensation of every limb off the floor (arms, neck and head, a swing leg): its muscles carry its weight.
      const carried = new Set(bearing.flatMap((side) => ['thigh', 'shin', 'foot'].map((name) => body.part(name + side))));
      for (const [part, torque] of torques) {
        if (carried.has(part)) continue;
        let mass = 0;
        const com = new THREE.Vector3();
        for (const piece of part.subtree) { mass += piece.mass; com.addScaledVector(v3(piece.body.worldCom()), piece.mass); }
        torque.add(com.divideScalar(mass).sub(v3(part.body.translation())).cross(new THREE.Vector3(0, mass * GRAVITY, 0)));
      }
    }
    // cartSwing (experiment, off by default): the free leg's ankle follows its goal as a point, by the hip's and knee's
    // own torques (Jacobian transpose of a force at the ankle, never applied to the ankle itself), within each joint's
    // strength. ω and ζ set the stiffness and damping of the point; the leg's mass sets the force; `joint` scales the
    // joint-space tracking it adds to.
    const goal = actor.from?.goal;
    if (plan && gains.cartSwing && goal && goal.t === actor.time && !bearing.includes(goal.side)) {
      const { omega = 30, zeta = 1, joint = 1 } = gains.cartSwing;
      const [thigh, shin, foot] = ['thigh', 'shin', 'foot'].map((name) => body.part(name + goal.side));
      const ankle = v3(foot.body.translation()), rate = v3(foot.body.velocityAtPoint(xyz(ankle)));
      const mass = thigh.mass + shin.mass + foot.mass;
      const force = goal.p.clone().sub(ankle).multiplyScalar(omega * omega).addScaledVector(goal.v.clone().sub(rate), 2 * zeta * omega).multiplyScalar(mass);
      force.y += (1 - joint) * mass * GRAVITY; // the share of the leg's weight the scaled joint-space term no longer carries
      for (const part of [thigh, shin]) torques.get(part).multiplyScalar(joint).add(ankle.clone().sub(v3(part.body.translation())).cross(force));
      if (probe) actor.cartForce = force.clone();
    }
    // With no foot on the floor for a moment (a bounce, the run's flight), the stance hip still holds the trunk:
    // the leg turns instead, and the trunk keeps its attitude for the landing.
    const holding = bearing.length ? bearing : (plan?.stance?.slice(0, 1) ?? []);
    if (plan && holding.length && !gains.noTorso) {
      // The trunk (pelvis, abdomen, thorax) is one rigid piece; damping its spin, not the pelvis's own, keeps d·dt/I
      // within budget. Every other muscle on it (free hips, neck, shoulders) turns it too: the bearing hips make up
      // the rest, shared by load (an unloaded leg would be flung around).
      const trunk = ['pelvis', 'abdomen', 'thorax'].map((name) => body.part(name)), pieces = new Set(trunk);
      const inertia = (part) => part.principal[0] + part.principal[1] + part.principal[2];
      const spin = trunk.reduce((sum, part) => sum.addScaledVector(v3(part.body.angvel()), inertia(part)), new THREE.Vector3()).divideScalar(trunk.reduce((sum, part) => sum + inertia(part), 0));
      const [K, D] = gains.torso.map((x) => x * body.level);
      const torso = rotationVector(plan.torso.clone().multiply(q4(body.part('pelvis').body.rotation()).invert())).multiplyScalar(K).addScaledVector(spin, -D);
      torso.y *= gains.yaw;
      // A bearing hip turns the trunk in proportion to the weight its leg carries; the rest of its own muscle stays
      // (a leg just landed keeps its swing tone instead of going limp). Every other muscle on the trunk (free hips,
      // neck, shoulders) turns it too; the bearing hips make up the rest.
      const weight = (side) => (bearing.length ? THREE.MathUtils.clamp(plan.share ? plan.share[side] ?? 0 : 1 / bearing.length, 0, 1) : 1);
      for (const side of holding) torques.get(body.part('thigh' + side)).multiplyScalar(1 - weight(side));
      const others = new THREE.Vector3();
      for (const [part, torque] of torques) if (pieces.has(part.parent)) others.add(torque);
      if (probe) actor.debugTorso = { torso: torso.clone(), others: others.clone() };
      const need = torso.negate().sub(others), total = holding.reduce((sum, side) => sum + weight(side), 0);
      for (const side of holding) {
        const thigh = body.part('thigh' + side), share = need.clone().multiplyScalar(total > 1e-6 ? weight(side) / total : 1 / holding.length);
        // About the thigh's own long axis the leg turns only as far as the foot's twist friction holds it (a thigh has
        // 0.02 kg·m² about that axis: more spins it at hundreds of rad/s when the foot slides or lifts).
        const axis = v3(body.part('shin' + side).body.translation()).sub(v3(thigh.body.translation())).normalize();
        const twist = share.dot(axis), hold = config.friction * Math.max(0, actor.load[side]) * TWIST;
        share.addScaledVector(axis, THREE.MathUtils.clamp(twist, -hold, hold) - twist);
        torques.get(thigh).add(share);
      }
    }
    const carries = {};
    if (plan?.force && !gains.noForce) {
      // The legs on the floor push the centre of mass with the planned force (Jacobian transpose from each sole up to
      // the trunk), in the planned shares. A sole pushes only along a line from a point of itself through the centre
      // of mass: each leg keeps its share of the weight and its centre of pressure moves onto its sole.
      const center = centerOfMass(body).center;
      const share = (side) => plan.share?.[side] ?? actor.load[side] + 1;
      const legs = plan.stance.filter((side) => bearing.includes(side) && share(side) > 0), total = legs.reduce((sum, side) => sum + share(side), 0);
      for (const side of legs) {
        const force = plan.force.clone().multiplyScalar(share(side) / total);
        const [thigh, shin, foot] = ['thigh', 'shin', 'foot'].map((name) => body.part(name + side));
        if (force.y > 1e-6 && center.y > .05) {
          const [x, z] = clampToPolygon(solePolygon(foot), [center.x - force.x * center.y / force.y, center.z - force.z * center.y / force.y]);
          force.copy(center.clone().sub(new THREE.Vector3(x, 0, z)).multiplyScalar(force.y / center.y));
        }
        for (const part of [thigh, shin, foot]) {
          // The torque that makes this joint's turn deliver the force at the centre of mass: with the foot held by the
          // floor only what is not in the part's own subtree turns, so the lever is that set's centre of mass and the
          // share of the total mass it carries (the whole body's centre of mass is up to 20% of the hip's torque away,
          // measured by virtual work). A free foot moves too: the whole body.
          if (gains.jtMoving && foot.hold) {
            const pivot = movingCenter(body, part);
            torques.get(part).add(v3(part.body.translation()).sub(pivot).cross(force).multiplyScalar(pivot.share));
          } else torques.get(part).add(v3(part.body.translation()).sub(center).cross(force));
        }
        carries[side] = force.y;
      }
    }
    actor.asked = carries;
    const ankleFeedback = EXTERNAL.has(actor.external) || actor.ankleBalance;
    // An anchored foot transmits only what its sole could: the ankle torque keeps the centre of pressure on the sole
    // (forward to the toe, back to the heel, side to side), for the normal force it carries.
    for (const side of SIDES) {
      const foot = body.part('foot' + side);
      if (!(foot.hold || bearing.includes(side)) || !torques.has(foot) || (foot.hold && gains.ankleFree)) continue;
      // The weight this leg is set to carry (not the measured load: a falling body measures none, and an ankle held to
      // that would let the leg fold); while another controller drives a kneel or a rise, the measured one.
      const torque = torques.get(foot), normal = Math.max(0, carries[side] ?? (ankleFeedback ? actor.load[side] : 0)), ankle = v3(foot.body.translation()), q = q4(foot.body.rotation());
      if (ankleFeedback && bearing.includes(side) && supportTorque) torque.copy(supportTorque(actor, bearing, normal, side));
      const reach = foot.sole.map((local) => local.clone().applyQuaternion(q).add(ankle).sub(ankle));
      const ahead = Math.max(0, ...reach.map((r) => r.dot(actor.forward))), behind = Math.max(0, ...reach.map((r) => -r.dot(actor.forward)));
      const width = Math.max(.02, ...reach.map((r) => Math.abs(r.dot(actor.right))));
      const pitch = THREE.MathUtils.clamp(torque.dot(actor.right), -ahead * normal, behind * normal);
      const roll = THREE.MathUtils.clamp(torque.dot(actor.forward), -width * normal, width * normal);
      const yaw = torque.y;
      torques.set(foot, actor.right.clone().multiplyScalar(pitch).addScaledVector(actor.forward, roll).add(new THREE.Vector3(0, yaw, 0)));
    }
    for (const [part, torque] of torques) {
      actor.stats.torques++;
      if (torque.length() > part.strength) {
        torque.setLength(part.strength);
        actor.stats.saturated++;
        actor.stats.joints[part.name] = (actor.stats.joints[part.name] ?? 0) + 1;
      }
      applyTorque(part, torque, dt);
    }
    if (probe) actor.torques = torques;
  }

  // Centre of mass of everything that is not in a part's own subtree (what turns when the part's joint turns with the
  // part's side of the chain held, the foot planted), and that set's share of the body's mass: the whole body's centre
  // of mass moves by that share of the set's displacement.
  function movingCenter(body, part) {
    const c = new THREE.Vector3();
    let mass = 0;
    for (const piece of body.parts) {
      if (part.subtree.includes(piece)) continue;
      c.addScaledVector(v3(piece.body.worldCom()), piece.mass);
      mass += piece.mass;
    }
    c.divideScalar(mass);
    c.share = mass / body.mass;
    return c;
  }

  // ---- after the step: floor depth, loads and slip of the free feet, contacts between actors ----
  // How far a part's hull reaches below the floor (m, 0 when it stays above it), from its own vertices.
  function floorReach(part) {
    const p = part.body.translation();
    if (p.y - part.radius > .02) return 0;
    const { x: qx, y: qy, z: qz, w: qw } = part.body.rotation(), v = part.vertices;
    let low = Infinity;
    for (let k = 0; k < v.length; k += 3) {
      const vx = v[k], vy = v[k + 1], vz = v[k + 2];
      const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
      const y = vy + qw * ty + (qz * tx - qx * tz) + p.y;
      if (y < low) low = y;
    }
    return Math.max(0, -low);
  }

  function measure(tick, seconds) {
    floorAudit.step();
    interForce = 0;
    actors.forEach((actor, a) => {
      floorDepth[a] = 0;
      // Count completed physics steps only. Two planted feet share a tick. A foot
      // pinned by an obstacle is not evidence of static friction at the floor.
      const coverage = actor.anchorStats;
      coverage.physics_ticks++;
      let floorHeld = false, obstacleHeld = false;
      for (const side of SIDES) {
        const foot = actor.body.part('foot' + side);
        const planted = !!foot.hold && !foot.pin;
        if (planted && foot.lastFloorHold !== foot.hold) coverage.floor_episodes[side]++;
        foot.lastFloorHold = planted ? foot.hold : null;
        floorHeld ||= planted;
        obstacleHeld ||= !!foot.hold && !!foot.pin;
      }
      if (floorHeld) coverage.floor_ticks++;
      if (obstacleHeld) coverage.obstacle_ticks++;
      actor.floorFree = 0;
      for (const part of actor.body.parts) {
        let normal = 0, touching = false;
        const slip = part.kind === 'foot' && !part.hold && !actor.fall && running.has(actor.id)
          ? slipSample(part, actor) : null;
        world.contactPair(part.collider, ground, (manifold, flipped) => {
          for (let i = 0; i < manifold.numContacts(); i++) {
            const impulse = manifold.contactImpulse(i), distance = manifold.contactDist(i);
            normal += impulse;
            touching ||= distance < CONTACT_DISTANCE;
            slip?.add(manifold, flipped, i, impulse, distance);
          }
        });
        // The penetration is the lowest point of the part's own hull, not the manifold's distance: a degenerate
        // manifold reported 1.7 m for a forearm resting on the floor.
        if (part.parent) {
          const parent = part.parent.body;
          jointRotation.copy(parent.rotation()).normalize();
          const gapSq = jointPoint.copy(part.anchor).applyQuaternion(jointRotation)
            .add(parent.translation()).distanceToSquared(part.body.translation());
          if (!Number.isFinite(gapSq)) throw Error('Invalid joint gap: ' + part.name);
          if (!jointPeak || gapSq > jointPeak.gapSq)
            jointPeak = { gapSq, tick, seconds, id: actor.id, part: part.name };
        }
        if (!part.hold) actor.floorFree += normal / dt;
        const depth = floorReach(part);
        floorAudit.observe(tick, actor.id, part.name, depth, !!part.hold);
        floorDepth[a] = Math.max(floorDepth[a], depth);
        if (depth > floorWorst[a].depth) floorWorst[a] = { depth, tick, seconds, part: part.name };
        if (actor.fall && normal > 0 && part.kind !== 'foot' && !actor.fall.contacts.some((c) => c.part === part.name)) {
          actor.fall.contacts.push({ part: part.name, seconds });
          if (part.kind === 'head' && !actor.fall.head) {
            const speed = round(v3(part.body.linvel()).length());
            actor.fall.head = { tick, seconds, speed, pre_step_com_m_s: actor.headSpeedBefore, post_step_com_m_s: speed };
          }
        }
        if (part.kind !== 'foot') continue;
        const side = part.side;
        const sample = slip?.finish(tick);
        if (sample) slipAudit.get(actor.id)[side].push(sample);
        actor.touching[side] = touching || !!part.hold;
        // The solver splits the weight between two feet on the floor arbitrarily from tick to tick: filter it.
        if (!part.hold) actor.load[side] += (normal / dt - actor.load[side]) * Math.min(1, dt / (gains.loadFilter ?? .01));
        const loaded = !!part.hold || actor.load[side] > (actor.loaded[side] ? .4 : 1) * LOADED * actor.body.mass * GRAVITY;
        if (loaded && !actor.loaded[side]) {
          actor.stats.steps++;
          events.push({ tick, seconds, id: actor.id, kind: 'touchdown', foot: side });
        }
        // Slip: the material point of the sole lowest on the floor, while the free foot bears weight.
        if (loaded && !part.hold && actor.loaded[side]) {
          const p = v3(part.body.translation()), q = q4(part.body.rotation());
          const low = part.sole.reduce((best, local) => { const w = local.clone().applyQuaternion(q).add(p); return w.y < best.y ? w : best; }, new THREE.Vector3(0, Infinity, 0));
          const v = v3(part.body.velocityAtPoint(xyz(low)));
          actor.stats.slip[side] += Math.hypot(v.x, v.z) * dt;
        } else if (!loaded && actor.loaded[side]) {
          actor.stats.worstSlip = Math.max(actor.stats.worstSlip, actor.stats.slip[side]);
          actor.stats.slip[side] = 0;
        }
        actor.loaded[side] = loaded;
        actor.held[side] = loaded ? actor.held[side] + 1 : 0;
      }
      if (running.has(actor.id) && !actor.fall) {
        const {center, velocity} = centerOfMass(actor.body);
        const footState = side => ({
          dx: v3(actor.body.part('foot' + side).body.translation()).sub(center).dot(actor.forward),
          on: actor.touching[side], held: !!actor.body.part('foot' + side).hold,
          support: actor.touching[side] && actor.load[side] >= LOADED * actor.body.mass * GRAVITY,
        });
        const L = footState('L'), R = footState('R');
        running.get(actor.id).push({tick, L, R, air: !L.on && !R.on && actor.floorFree === 0,
          x: center.dot(actor.forward), vx: velocity.dot(actor.forward), vy: velocity.y, side: actor.stance});
      }
    });
    if (actors.length === 2) {
      for (const part of actors[0].body.parts) {
        world.contactPairsWith(part.collider, (other) => {
          if (owner.get(other.handle) !== 1) return;
          world.contactPair(part.collider, other, (manifold, flipped) => {
            const normal = v3(manifold.normal());
            if (flipped) normal.negate();
            for (let i = 0; i < manifold.numContacts(); i++) {
              const impulse = manifold.contactImpulse(i), force = normal.clone().multiplyScalar(impulse / dt);
              const at = v3(flipped ? manifold.localContactPoint2(i) : manifold.localContactPoint1(i)).applyQuaternion(q4(part.body.rotation())).add(v3(part.body.translation()));
              interForce += impulse / dt;
              actors[1].next.force.add(force);
              actors[1].next.moment.add(at.clone().cross(force));
              actors[0].next.force.sub(force);
              actors[0].next.moment.sub(at.clone().cross(force));
            }
          });
        });
      }
    }
    const force = interForce + assistForce;
    forceSum += force; forceTicks++; forcePeak = Math.max(forcePeak, force);
  }

  return {
    schema: LOCOMOTION_SCHEMA,
    at: config.at,
    tick_hz: hz,
    sample_hz: SAMPLE_HZ,
    tracks,
    samples,
    events,
    metrics: {
      floor_audit: floorAudit.result(),
      ...(slipAudit.size && {slip_audit: [...slipAudit].flatMap(([id, feet]) =>
        SIDES.map(foot => ({id, foot, samples:feet[foot]})))}),
      flight_audit: Object.fromEntries([...running].map(([id, rows]) => [id, confirmedFlights(rows, hz)])),
      actors: Object.fromEntries(actors.map((actor, a) => [actor.id, {
        kind: actor.kind, phase: actor.external ?? actor.mode, fell: actor.mode === 'fall', steps: actor.stats.steps,
        distance_m: travelled[a], speed_m_s: round(travelled[a] / (config.end - config.at)), lateral_drift_m: round(actor.stats.drift),
        worst_reference_slip_m: round(referenceSlip[a].max),
        worst_stance_slip_m: round(Math.max(referenceSlip[a].max, actor.stats.worstSlip, actor.stats.slip.L, actor.stats.slip.R)),
        worst_contact_slip_m: round(Math.max(actor.stats.worstSlip, actor.stats.slip.L, actor.stats.slip.R)),
        anchored_reaction: { ...actor.anchorStats, max_friction_ratio: round(actor.stats.ratio), worst_cop_margin_m: round(actor.stats.margin), let_go: actor.stats.releases },
        ...(actor.fall && { fall: { seconds: actor.fall.seconds, direction: actor.fallDirection.toArray().map(round), first_contacts: actor.fall.contacts.slice(0, 4),
          hands_first: !!actor.fall.contacts.length && /hand|forearm/.test(actor.fall.contacts[0].part), head: actor.fall.head } }),
        saturation: round(actor.stats.saturated / Math.max(1, actor.stats.torques)),
        saturation_by_joint: Object.fromEntries(Object.entries(actor.stats.joints).map(([name, count]) => [name, round(count / ticks)])),
        max_floor_m: round(floorWorst[a].depth),
        entry_floor_m: round(entryFloor[a]),
        ...(floorWorst[a].tick >= 0 && { max_floor_at: { tick: floorWorst[a].tick, seconds: floorWorst[a].seconds, part: floorWorst[a].part } }),
        energy_j: { initial: round(energies[a][0]), max: round(Math.max(...energies[a])), final: round(energies[a].at(-1)) },
        ...(trace && { trace: actor.trace }),
      }])),
      // Deepest floor penetration of any tick of any actor (the samples only see every 16th tick).
      ...(jointPeak && {
        max_joint_drift_m: round(Math.sqrt(jointPeak.gapSq)),
        max_joint_drift_at: { tick: jointPeak.tick, seconds: round(jointPeak.seconds), id: jointPeak.id, part: jointPeak.part },
      }),
      max_floor_m: round(Math.max(...floorWorst.map((worst) => worst.depth))),
      ...(floorWorst.some((worst) => worst.tick >= 0) && { max_floor_at: (() => {
        const a = floorWorst.reduce((best, worst, i) => (worst.depth > floorWorst[best].depth ? i : best), 0);
        return { tick: floorWorst[a].tick, seconds: floorWorst[a].seconds, id: actors[a].id, part: floorWorst[a].part };
      })() }),
      max_floor_sample_m: round(Math.max(...samples.map((s) => Math.max(...s.floor_m)))),
      entry_floor_m: round(Math.max(...entryFloor)),
      max_contact_force_n: round(forcePeak),
      ...(hybrid && { hybrid: { physics_start: physicsStart } }),
      excluded_pairs: excluded.size,
      self_exclusions: { rest: [...excluded].map(pairName).sort(), gait: [...gaitPairs.keys()].map(pairName).sort(),
        enabled_after_fall: [...enabled].map(pairName).sort() },
      trip_impulse_ns: trip ? round(trip.impulse) : 0,
    },
  };
}
