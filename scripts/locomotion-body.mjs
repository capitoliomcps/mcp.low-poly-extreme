import { owner, skins } from '../web/ual-rig.js';
// Bodies of the 0.20 locomotion: an original actor as 17 dynamic Rapier segments (web/body-segments.js), convex hulls
// of their own vertices, de Leva masses and inertias, spherical joints, and a muscle per joint whose gains each
// principal axis can integrate explicitly at the solver rate (k·dt²/I and d·dt/I within LIMIT, I the axis inertia
// about the joint in series with the parent's smallest one). Nothing here is kinematic: only contacts move a body.
import R from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { SEGMENTS } from '../web/body-segments.js';

export const INDEX = new Map(SEGMENTS.map(({ name }, i) => [name, i]));
const OWNER = new Map(SEGMENTS.flatMap(({ bones }, i) => bones.map((bone) => [bone, i])));
// Muscle of the joint above each segment at full activation: stiffness (N·m/rad), strength (N·m).
export const MUSCLES = {
  abdomen: [2400, 300], thorax: [2400, 300], neck: [300, 50], head: [120, 25],
  upper_arm: [250, 90], forearm: [160, 60], hand: [40, 15],
  thigh: [1000, 400], shin: [600, 400], foot: [700, 250],
};
// Share of a muscle left at zero activation, damping ratio, and the stability budget of each axis.
const PASSIVE = .05, DAMPING = 1, LIMIT = .4, FREE = 40;
// Segments held rigidly to their parent. The 0.8 kg neck between thorax and head has too little inertia for an explicit
// muscle on either side of it (the head bobs, undamped, at the gait's impacts): the head rides it as one piece and the
// muscle above the neck moves both. The trunk (pelvis, abdomen, thorax) is one piece too, as the torso of a walking
// controller: the stance hip turns it whole, instead of whipping the 8 kg pelvis under 30 kg of spine.
export const RIGID = new Set(['head', 'abdomen', 'thorax']);

export const v3 = ({ x, y, z }) => new THREE.Vector3(x, y, z);
export const q4 = ({ x, y, z, w }) => new THREE.Quaternion(x, y, z, w);
export const xyz = ({ x, y, z }) => ({ x, y, z });

// Rotation vector (axis × angle, the shorter way) of a unit quaternion.
export function rotationVector(q) {
  const sine = Math.hypot(q.x, q.y, q.z), sign = q.w < 0 ? -1 : 1;
  const factor = sine < 1e-12 ? 2 * sign : 2 * sign * Math.atan2(sine, Math.abs(q.w)) / sine;
  return new THREE.Vector3(q.x * factor, q.y * factor, q.z * factor);
}

// Each segment's vertices in its own frame, as the rig is drawn now: the points of its convex hull.
export function hullPoints(object, segments) {
  const frames = segments.map((s) => [new THREE.Vector3(...s.position), new THREE.Quaternion(...s.quaternion).invert()]);
  const points = segments.map(() => []), vertex = new THREE.Vector3();
  for (const mesh of skins(object)) for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    const s = OWNER.get(owner(mesh, i));
    mesh.getVertexPosition(i, vertex).applyMatrix4(mesh.matrixWorld);
    points[s].push(...vertex.sub(frames[s][0]).applyQuaternion(frames[s][1]).toArray());
  }
  return points.map((list) => new Float32Array(list));
}

// state: a segmentTransition result (frames, masses, boxes, velocities). activation: 0..1. hz: solver rate. rest: each
// segment's world rotation standing (x, y, z, w): it sets the soles.
// SOLE: the collider's sole is the mesh's own contact, flattened only within this height of its lowest point, so the
// hull the physics collides with stays the mesh the viewer draws (a wider band floated the mesh 7–9 mm off the floor
// at heel strike). SUPPORT: the wider band, flattened, that the controller uses as the support polygon.
export const SOLE = .001, SUPPORT = .015;
export function buildBody(world, { id, state, points, activation, friction, hz, rest = null }) {
  const level = PASSIVE + (1 - PASSIVE) * activation;
  const parts = [];
  state.segments.forEach((s, k) => {
    const [qx, qy, qz, qw] = s.quaternion, [wx, wy, wz] = s.angular_velocity;
    const standing = rest ? new THREE.Quaternion(...rest[k]) : new THREE.Quaternion(qx, qy, qz, qw);
    let sole = null;
    if (/^foot[LR]$/.test(s.name)) {
      // The sole as the foot stands: hull points within SUPPORT of the lowest, brought down onto its plane (a mesh sole
      // that rocks on one or two vertices gives the floor no centre of pressure to work with). The collider keeps the
      // mesh's own contact, flattened within SOLE only.
      const list = Array.from({ length: points[k].length / 3 }, (_, i) => new THREE.Vector3(points[k][3 * i], points[k][3 * i + 1], points[k][3 * i + 2]));
      const low = Math.min(...list.map((v) => v.clone().applyQuaternion(standing).y)), down = standing.clone().invert();
      sole = [];
      for (const v of list) {
        const y = v.clone().applyQuaternion(standing).y, shift = new THREE.Vector3(0, low - y, 0).applyQuaternion(down);
        if (y < low + SUPPORT) sole.push(v.clone().add(shift));
        if (y < low + SOLE) v.add(shift);
      }
      points[k] = new Float32Array(list.flatMap((v) => v.toArray()));
    }
    const body = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(...s.position).setRotation({ x: qx, y: qy, z: qz, w: qw })
      .setLinvel(...s.linear_velocity).setAngvel({ x: wx, y: wy, z: wz }).setCcdEnabled(true));
    const hull = R.ColliderDesc.convexHull(points[k]) ?? (() => { throw new Error(`O segmento ${s.name} não forma um casco convexo.`); })();
    const collider = world.createCollider(hull.setDensity(0).setFriction(friction).setActiveHooks(R.ActiveHooks.FILTER_CONTACT_PAIRS), body);
    const center = new THREE.Vector3(...s.box.center);
    body.setAdditionalMassProperties(s.mass_kg, xyz(center), xyz(new THREE.Vector3(...s.inertia_kgm2)), { x: 0, y: 0, z: 0, w: 1 }, true);
    // Rapier applies additional mass properties at the next step; the controller reads them on tick 0.
    body.recomputeMassPropertiesFromColliders();
    const part = { name: s.name, kind: s.name.replace(/[LR]$/, ''), side: /[LR]$/.test(s.name) ? s.name.slice(-1) : null,
      body, collider, mass: s.mass_kg, center, shape: hull.shape };
    const parent = s.parent === null ? null : parts[INDEX.get(s.parent)];
    if (parent && RIGID.has(part.kind)) {
      const [parentRotation, origin] = [q4(parent.body.rotation()), v3(parent.body.translation())];
      part.parent = parent;
      part.rigid = true;
      part.anchor = new THREE.Vector3(...s.position).sub(origin).applyQuaternion(parentRotation.clone().invert());
      const frame = parentRotation.clone().invert().multiply(q4({ x: qx, y: qy, z: qz, w: qw }));
      world.createImpulseJoint(R.JointData.fixed(xyz(part.anchor), { x: frame.x, y: frame.y, z: frame.z, w: frame.w }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 }),
        parent.body, body, true).setContactsEnabled(false);
    } else if (parent) {
      const [parentRotation, origin] = [q4(parent.body.rotation()), v3(parent.body.translation())];
      part.parent = parent;
      part.anchor = new THREE.Vector3(...s.position).sub(origin).applyQuaternion(parentRotation.clone().invert());
      world.createImpulseJoint(R.JointData.spherical(xyz(part.anchor), { x: 0, y: 0, z: 0 }), parent.body, body, true).setContactsEnabled(false);
      const principal = s.inertia_kgm2, lever = center.lengthSq(), other = Math.min(...parent.principal);
      const [stiffness, strength] = MUSCLES[part.kind];
      // Inertia this muscle turns about each axis: the segment and whatever rides it rigidly, about the joint.
      const riders = state.segments.filter((c) => c.parent === s.name && RIGID.has(c.name.replace(/[LR]$/, '')));
      const extra = (i, axis) => riders.reduce((sum, c) => {
        const com = new THREE.Vector3(...c.center_of_mass).sub(new THREE.Vector3(...s.position)).applyQuaternion(new THREE.Quaternion(...s.quaternion).invert());
        return sum + c.inertia_kgm2[i] + c.mass_kg * (com.lengthSq() - com[axis] ** 2);
      }, 0);
      const axes = ['x', 'y', 'z'].map((axis, i) => {
        const own = principal[i] + s.mass_kg * (lever - center[axis] ** 2) + extra(i, axis), inertia = own * other / (own + other);
        const k = Math.min(stiffness, LIMIT * inertia * hz * hz);
        return [k, Math.min(2 * DAMPING * Math.sqrt(k * inertia), LIMIT * inertia * hz), inertia];
      });
      part.k = new THREE.Vector3(...axes.map(([k]) => level * k));
      part.d = new THREE.Vector3(...axes.map(([, d]) => level * d));
      part.inertia = new THREE.Vector3(...axes.map(([, , inertia]) => inertia));
      // Gains of the same muscle moving only its own segment (a foot off the floor): natural frequency at most FREE.
      part.kFree = new THREE.Vector3(...axes.map(([k, , inertia]) => level * Math.min(k, inertia * FREE * FREE)));
      part.dFree = new THREE.Vector3(...axes.map(([k, d, inertia]) => level * Math.min(d, 2 * DAMPING * Math.sqrt(Math.min(k, inertia * FREE * FREE) * inertia))));
      part.strength = level * strength;
    }
    part.principal = s.inertia_kgm2;
    if (sole) part.sole = sole;
    parts.push(part);
  });
  const mass = parts.reduce((sum, part) => sum + part.mass, 0);
  return { id, parts, mass, level, part: (name) => parts[INDEX.get(name)] };
}

// Centre of mass and its velocity.
export function centerOfMass(body) {
  const center = new THREE.Vector3(), velocity = new THREE.Vector3();
  for (const part of body.parts) {
    center.addScaledVector(v3(part.body.worldCom()), part.mass);
    velocity.addScaledVector(v3(part.body.linvel()), part.mass);
  }
  return { center: center.divideScalar(body.mass), velocity: velocity.divideScalar(body.mass) };
}

// Muscle torque on a segment toward a target rotation relative to its parent (world vector; the parent takes the
// opposite): per-axis stiffness on the error and damping on the relative spin, in the segment's frame.
export function muscleTorque(part, target, free = false) {
  const parent = part.parent.body, body = part.body;
  const rotation = q4(body.rotation()), local = rotation.clone().invert();
  const error = rotationVector(q4(parent.rotation()).multiply(target).multiply(local)).applyQuaternion(local);
  const rate = v3(parent.angvel()).sub(v3(body.angvel())).applyQuaternion(local);
  return error.multiply(free ? part.kFree : part.k).add(rate.multiply(free ? part.dFree : part.d)).applyQuaternion(rotation);
}

export function applyTorque(part, torque, dt) {
  part.body.applyTorqueImpulse(xyz(torque.clone().multiplyScalar(dt)), true);
  part.parent.body.applyTorqueImpulse(xyz(torque.clone().multiplyScalar(-dt)), true);
}

export function energy(body, gravity) {
  let total = 0;
  for (const { body: b, mass } of body.parts) {
    const velocity = v3(b.linvel()), spin = v3(b.angvel()).applyQuaternion(q4(b.rotation()).invert()), inertia = b.principalInertia();
    total += .5 * mass * velocity.lengthSq() + mass * gravity * b.worldCom().y + .5 * (inertia.x * spin.x ** 2 + inertia.y * spin.y ** 2 + inertia.z * spin.z ** 2);
  }
  return total;
}

// Angular momentum of the body about the world origin.
export function angularMomentum(body) {
  const total = new THREE.Vector3();
  for (const { body: b, mass } of body.parts) {
    const q = q4(b.rotation()).multiply(q4(b.principalInertiaLocalFrame())), inertia = b.principalInertia();
    const spin = v3(b.angvel()).applyQuaternion(q.clone().invert());
    total.add(v3(b.worldCom()).cross(v3(b.linvel()).multiplyScalar(mass)))
      .add(new THREE.Vector3(spin.x * inertia.x, spin.y * inertia.y, spin.z * inertia.z).applyQuaternion(q));
  }
  return total;
}

// Convex hull of 2D points (monotone chain), counter-clockwise; and the signed distance of a point outside it.
export function hull2d(points) {
  if (points.length < 3) return [...points];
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
export function outside(polygon, [x, y]) {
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

// The point of a convex polygon (counter-clockwise, [x, z]) nearest to a point: the point itself when inside.
export function clampToPolygon(polygon, point) {
  if (!polygon.length) return point;
  if (!Number.isFinite(point[0] + point[1])) return polygon.reduce((m, q) => [m[0] + q[0] / polygon.length, m[1] + q[1] / polygon.length], [0, 0]);
  if (polygon.length === 1) return polygon[0];
  if (polygon.length >= 3 && outside(polygon, point) <= 0) return point;
  let best = null, distance = Infinity;
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length], dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    const q = [a[0] + t * dx, a[1] + t * dy], d = Math.hypot(point[0] - q[0], point[1] - q[1]);
    if (d < distance) [best, distance] = [q, d];
  });
  return best;
}

// The sole of a foot on the floor, in world [x, z].
export function solePolygon(foot) {
  const p = v3(foot.body.translation()), q = q4(foot.body.rotation());
  return hull2d(foot.sole.map((local) => { const w = local.clone().applyQuaternion(q).add(p); return [w.x, w.z]; }));
}
