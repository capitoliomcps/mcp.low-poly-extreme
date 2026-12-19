// Inverse dynamics of an actor's 17 segments (0.20.0): the joint torques that give every segment a desired angular
// acceleration relative to the one it hangs from, with one foot taken as fixed on the floor (the tree re-rooted at
// that foot), and the wrench the floor must then give that foot. Recursive Newton-Euler over the segments as Rapier
// holds them (masses, centres of mass, principal inertias); rigid joints pass everything through. Torques follow the
// muscles' convention (scripts/locomotion-body.mjs): on the anatomical child, the opposite on its parent.
import * as THREE from 'three';
import { q4, v3 } from './locomotion-body.mjs';

const GRAVITY = new THREE.Vector3(0, -9.81, 0);

// The tree re-rooted at a part: the order to visit it in, and for each part (but the root) its tree parent `from`,
// the part whose joint links them (`joint`, the anatomical child, its origin the joint centre) and whether the link
// runs against the anatomy (`reversed`: from the child up to its parent, as a stance leg does from the foot).
export function rootedTree(body, root) {
  const neighbours = new Map(body.parts.map((part) => [part, []]));
  for (const part of body.parts) if (part.parent) { neighbours.get(part).push(part.parent); neighbours.get(part.parent).push(part); }
  const order = [root], link = new Map([[root, null]]), children = new Map(body.parts.map((part) => [part, []]));
  for (let k = 0; k < order.length; k++) {
    const part = order[k];
    for (const next of neighbours.get(part)) {
      if (link.has(next)) continue;
      const joint = next.parent === part ? next : part;
      link.set(next, { from: part, joint, reversed: joint === part });
      children.get(part).push(next);
      order.push(next);
    }
  }
  return { root, order, link, children };
}

// Centre of mass, spin, world inertia tensor and origin of a segment now.
function state(part) {
  const body = part.body, frame = q4(body.rotation()).multiply(q4(body.principalInertiaLocalFrame())), d = body.principalInertia();
  const rotation = new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(frame));
  const inertia = rotation.clone().multiply(new THREE.Matrix3().set(d.x, 0, 0, 0, d.y, 0, 0, 0, d.z)).multiply(rotation.clone().transpose());
  return { center: v3(body.worldCom()), spin: v3(body.angvel()), inertia, origin: v3(body.translation()) };
}

// Linear and angular accelerations of every part for given relative ones; the root's own (`base`: linear at its centre
// of mass, angular), at rest unless given.
export function forward(body, tree, { relative = new Map(), absolute = new Map(), base = null } = {}, states = new Map(body.parts.map((part) => [part, state(part)]))) {
  const linear = new Map(), angular = new Map();
  for (const part of tree.order) {
    const link = tree.link.get(part), now = states.get(part);
    if (!link) { linear.set(part, base?.linear.clone() ?? new THREE.Vector3()); angular.set(part, base?.angular.clone() ?? new THREE.Vector3()); continue; }
    const from = states.get(link.from), joint = states.get(link.joint).origin;
    const alpha = absolute.has(part) ? absolute.get(part).clone() : angular.get(link.from).clone().add(relative.get(part) ?? new THREE.Vector3());
    const lever = joint.clone().sub(from.center), arm = now.center.clone().sub(joint);
    const atJoint = linear.get(link.from).clone().add(angular.get(link.from).clone().cross(lever)).add(from.spin.clone().cross(from.spin.clone().cross(lever)));
    linear.set(part, atJoint.add(alpha.clone().cross(arm)).add(now.spin.clone().cross(now.spin.clone().cross(arm))));
    angular.set(part, alpha);
  }
  return { linear, angular, states };
}

// The relative accelerations of a chain of joints (`chain`, from the root side, each part's relative acceleration
// unknown) that give the part at its end the wanted angular acceleration and linear acceleration of its centre of
// mass (6 conditions; 3 unknowns per joint), nearest to the ones already in `relative` (the joints' own feedback).
// Damped least squares; edits `relative` in place.
export function solveChain(body, tree, chain, end, { relative, absolute = new Map(), base = null, want, damping = 1e-3 }) {
  if (!chain.length) return;
  const { linear, angular, states } = forward(body, tree, { relative, absolute, base });
  const point = states.get(end).center;
  const b = [...want.angular.clone().sub(angular.get(end)).toArray(), ...want.linear.clone().sub(linear.get(end)).toArray()];
  // Columns: each joint's three axes; rows: angular (3) then linear (3) acceleration of the end's centre of mass.
  const columns = chain.flatMap((part) => {
    const r = point.clone().sub(states.get(tree.link.get(part).joint).origin);
    return [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((axis) => {
      const e = new THREE.Vector3(...axis), lin = e.clone().cross(r);
      return [e.x, e.y, e.z, lin.x, lin.y, lin.z];
    });
  });
  // (J Jᵀ + λ I) y = b, x = Jᵀ y.
  const A = Array.from({ length: 6 }, (_, i) => Array.from({ length: 6 }, (_, j) => columns.reduce((sum, c) => sum + c[i] * c[j], 0) + (i === j ? damping : 0)));
  const y = solve(A, b);
  chain.forEach((part, k) => {
    const dx = new THREE.Vector3(...[0, 1, 2].map((a) => columns[3 * k + a].reduce((sum, value, i) => sum + value * y[i], 0)));
    relative.set(part, (relative.get(part) ?? new THREE.Vector3()).clone().add(dx));
  });
}

// The joints between the trunk and a foot hanging from it (hip, knee, ankle), from the trunk down.
export function legChain(tree, foot) {
  const chain = [];
  for (let part = foot; tree.link.get(part) && !tree.link.get(part).reversed; part = tree.link.get(part).from) chain.unshift(part);
  return chain;
}

// The joints between the root and a part above it (the stance ankle, knee and hip up to the pelvis), from the root up.
export function rootChain(tree, part) {
  const chain = [];
  for (let at = part; tree.link.get(at); at = tree.link.get(at).from) chain.unshift(at);
  return chain;
}

// Gaussian elimination with partial pivoting.
function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[pivot][c])) pivot = r;
    [M[c], M[pivot]] = [M[pivot], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c || !M[c][c]) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => (row[i] ? row[n] / row[i] : 0));
}

// relative: desired angular acceleration (world) of each part relative to its tree parent; absolute: parts whose
// angular acceleration is set outright (the trunk); external: [{part, force, point}] forces on parts (the floor under a
// second foot). The root is taken at rest. Returns the joint torques by part (the anatomical child of each joint), the
// floor wrench the root needs (force, moment about the root's origin) and the accelerations used.
export function inverseDynamics(body, tree, { relative = new Map(), absolute = new Map(), base = null, external = [] } = {}) {
  const { linear, angular, states } = forward(body, tree, { relative, absolute, base });
  const force = new Map(), moment = new Map(), torques = new Map();
  for (let k = tree.order.length - 1; k >= 0; k--) {
    const part = tree.order[k], link = tree.link.get(part), now = states.get(part);
    const point = link ? states.get(link.joint).origin : now.origin;
    const f = linear.get(part).clone().sub(GRAVITY).multiplyScalar(part.mass);
    const n = angular.get(part).clone().applyMatrix3(now.inertia).add(now.spin.clone().cross(now.spin.clone().applyMatrix3(now.inertia)))
      .add(now.center.clone().sub(point).cross(f));
    for (const push of external) {
      if (push.part !== part) continue;
      f.sub(push.force);
      n.sub(push.point.clone().sub(point).cross(push.force));
      if (push.moment) n.sub(push.moment);
    }
    for (const child of tree.children.get(part)) {
      const at = states.get(tree.link.get(child).joint).origin;
      f.add(force.get(child));
      n.add(moment.get(child)).add(at.clone().sub(point).cross(force.get(child)));
    }
    force.set(part, f);
    moment.set(part, n);
    if (link && !link.joint.rigid) torques.set(link.joint, link.reversed ? n.clone().negate() : n.clone());
  }
  return { torques, floor: { force: force.get(tree.root), moment: moment.get(tree.root), point: states.get(tree.root).origin }, linear, angular };
}

// Mass, centre of mass and the composite inertia about it (world), the body taken as rigid in its current pose.
export function composite(body) {
  let mass = 0;
  const center = new THREE.Vector3(), all = body.parts.map((part) => [part, state(part)]);
  for (const [part, now] of all) { mass += part.mass; center.addScaledVector(now.center, part.mass); }
  center.divideScalar(mass);
  const inertia = new THREE.Matrix3().set(0, 0, 0, 0, 0, 0, 0, 0, 0), e = inertia.elements;
  for (const [part, now] of all) {
    const r = now.center.clone().sub(center), r2 = r.lengthSq(), m = part.mass, a = r.toArray();
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) e[j * 3 + i] += now.inertia.elements[j * 3 + i] + m * ((i === j ? r2 : 0) - a[i] * a[j]);
  }
  return { mass, center, inertia };
}

// Where a floor wrench presses (centre of pressure on y = 0, free moment about the vertical) and what of it a sole
// cannot give: the excess over the friction cone, the pressure point outside the sole (moment), a pull (force).
export function floorLimits({ force, moment, point }, polygon, friction, clampToPolygon) {
  if (!(force.y > 1e-6)) return { cop: null, residual: { force: force.length(), moment: moment.length() } };
  const rx = (moment.z - point.y * force.x) / force.y, rz = (-point.y * force.z - moment.x) / force.y;
  const cop = [point.x + rx, point.z + rz], [cx, cz] = clampToPolygon(polygon, cop);
  const flat = Math.hypot(force.x, force.z), slip = Math.max(0, flat - friction * force.y);
  const shift = new THREE.Vector3(cop[0] - cx, 0, cop[1] - cz).cross(force);
  return { cop, inside: cop[0] === cx && cop[1] === cz, ratio: flat / force.y, residual: { force: slip, moment: Math.hypot(shift.x, shift.z) } };
}
