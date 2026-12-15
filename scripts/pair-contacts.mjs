// Multicontact layer of the pair simulation (0.19). Eight padded regions per actor (palms, forearms, shoulders, feet)
// carry a soft layer computed here, the single source of their contact force inside the 960 Hz Rapier step: the Rapier
// hull of a padded segment is inset by its pad, so a rigid Rapier contact (the stop) only appears once the pads are
// fully compressed. Pads are springs in series, each capped at its thickness, with damping; friction is a stick spring
// between two anchors with a static and a dynamic coefficient. Both are solved implicitly, by Gauss-Seidel sweeps on
// the contacts' effective masses, and applied as equal and opposite impulses at one world point, so momentum and
// angular momentum are kept. A region over a joint (the shoulder) shares its impulse with the bone beneath (the
// thorax), at the same point. Contacts between segments of one actor use the same layer; pairs that interpenetrate in
// the pose at the transition stay out (here and in Rapier) until they separate; an arm that holds the authored
// standing pose measures its self contacts from the overlap it has there (rest()).
import R from '@dimforge/rapier3d-compat';
import * as THREE from 'three';

// Per segment kind: region name, pad thickness (m) and stiffness factor on the actor's tissue stiffness; the shoulder
// shares its load with the thorax near the joint (half at the joint, none `reach` metres down the arm).
export const REGIONS = {
  hand: { region: 'palm', thickness: .004, factor: 1 },
  forearm: { region: 'forearm', thickness: .006, factor: 3.3 },
  upper_arm: { region: 'shoulder', thickness: .008, factor: 6, share: 'thorax', reach: .15 },
  foot: { region: 'foot', thickness: .005, factor: 4 },
};
const SWEEPS = 4;
// Arm segments: once an arm holds the authored standing pose, its self pairs take their overlap there as zero.
const ARM = new Set(['upper_arm', 'forearm', 'hand']);
// Authored overlaps rejoin once this far apart (checked every 16 ticks); a contact ends after RELEASE_TICKS apart; a
// new state is reported once it has held SETTLE_TICKS; bounding spheres closer than MARGIN are tested exactly.
const SEPARATE = .005, RELEASE_TICKS = 2, SETTLE_TICKS = 5, MARGIN = .01;

const v3 = ({ x, y, z }) => new THREE.Vector3(x, y, z);
const q4 = ({ x, y, z, w }) => new THREE.Quaternion(x, y, z, w);
const round = (value) => +value.toFixed(7) || 0;

export const regionName = (segment) => {
  const spec = REGIONS[segment.replace(/[LR]$/, '')];
  return spec ? spec.region + segment.slice(-1) : segment;
};

// The Rapier hull of a padded segment: every point moved toward the segment's long axis by the pad thickness (the
// rigid core), except the sole of a foot, which stays on the floor. points and segment as in buildActor.
export function insetHull(points, segment) {
  const spec = REGIONS[segment.name.replace(/[LR]$/, '')];
  if (!spec) return points;
  const half = segment.box.half_extents, axis = half.indexOf(Math.max(...half)), center = segment.box.center;
  const turn = new THREE.Quaternion(...segment.quaternion), heights = [];
  for (let i = 0; i < points.length; i += 3) heights.push(new THREE.Vector3(points[i], points[i + 1], points[i + 2]).applyQuaternion(turn).y);
  const sole = Math.min(...heights) + .015;
  const out = new Float32Array(points);
  for (let i = 0; i < points.length; i += 3) {
    if (spec.region === 'foot' && heights[i / 3] < sole) continue;
    const radial = [0, 1, 2].map((k) => (k === axis ? 0 : points[i + k] - center[k]));
    const shrink = Math.min(1, spec.thickness / (Math.hypot(...radial) || 1));
    for (let k = 0; k < 3; k++) out[i + k] = points[i + k] - radial[k] * shrink;
  }
  return out;
}

// The pad surface of a segment (its full hull) and a bounding sphere in its frame, for the broad phase.
export function padShape(points) {
  const center = new THREE.Box3().setFromArray(points).getCenter(new THREE.Vector3());
  let radius = 0;
  for (let i = 0; i < points.length; i += 3) radius = Math.max(radius, Math.hypot(points[i] - center.x, points[i + 1] - center.y, points[i + 2] - center.z));
  return { shape: R.ColliderDesc.convexHull(points).shape, sphere: { center, radius } };
}

// Two sides in series (a rigid side has no pad), each pad capped at its thickness: the load at a total compression,
// its slope there and each side's compression. Past both caps the load stays and the stop takes the rest.
export function padLaw(sides, depth) {
  const pads = sides.filter((side) => side.k < Infinity);
  const caps = pads.map((side) => side.k * side.t).sort((a, b) => a - b);
  const compression = (force) => pads.reduce((sum, side) => sum + Math.min(side.t, force / side.k), 0);
  let force = caps.at(-1) ?? 0, slope = 0, previous = 0;
  // Piecewise linear: between successive caps only the pads not yet capped compress.
  for (const cap of caps) {
    const soft = pads.filter((side) => side.k * side.t > previous + 1e-12);
    if (soft.length && depth <= compression(cap)) {
      slope = 1 / soft.reduce((sum, side) => sum + 1 / side.k, 0);
      force = previous + slope * (depth - compression(previous));
      break;
    }
    previous = cap;
  }
  return { force, slope, depths: sides.map((side) => (side.k < Infinity ? Math.min(side.t, force / side.k) : 0)) };
}

// actors: [{id, parts: [{name, kind, body, parent?, shape, sphere}]}] in actor order. settings: the multicontact block.
// excluded: the Rapier filter's set of excluded pairs, key(colliderA, colliderB) its key and colliderOf(part) the
// part's Rapier collider, so authored overlaps leave both layers together. rest (optional): per actor, the segments
// ({position, quaternion}) of the authored standing pose, in part order.
export function createContacts({ actors, settings, dt, excluded, key, colliderOf, rest }) {
  const { stiffness, damping, static_friction: stick, dynamic_friction: slide } = settings;
  const items = actors.flatMap((actor, a) => actor.parts.map((part, index) => {
    const spec = REGIONS[part.kind] ?? null, region = regionName(part.name);
    return { a, index, part, spec, region, name: `${actor.id}/${region}`,
      share: spec?.share ? actor.parts.find((other) => other.name === spec.share) : null,
      k: spec ? stiffness[a] * spec.factor : Infinity, t: spec ? spec.thickness : 0 };
  }));
  // Query-only colliders keep the original convex hulls in WASM. They never
  // participate in dynamics and never add mass to the articulated bodies.
  const geometry = new R.World({x:0,y:0,z:0});
  for (const item of items) item.surface = geometry.createCollider(new R.ColliderDesc(item.part.shape));
  const pose = (item) => {
    const { body, sphere } = item.part;
    [item.p, item.q] = [v3(body.translation()), q4(body.rotation())];
    item.surface.setTranslation(item.p);
    item.surface.setRotation(item.q);
    item.c = sphere.center.clone().applyQuaternion(item.q).add(item.p);
  };
  items.forEach(pose);
  const query = ({ x, y }, prediction) => x.surface.contactCollider(y.surface, prediction);
  // Pairs with a pad, minus joints; a before b by actor, then region name.
  const pairs = [];
  items.forEach((p, i) => items.slice(i + 1).forEach((q) => {
    if (!p.spec && !q.spec) return;
    if (p.a === q.a && (p.part.parent === q.part || q.part.parent === p.part)) return;
    const [x, y] = p.a < q.a || (p.a === q.a && p.region < q.region) ? [p, q] : [q, p];
    const pair = { x, y, id: `${x.name}|${y.name}`, self: x.a === y.a, palms: x.a !== y.a && x.spec?.region === 'palm' && y.spec?.region === 'palm',
      series: 1 / ((x.k < Infinity ? 1 / x.k : 0) + (y.k < Infinity ? 1 / y.k : 0)), rapier: key(colliderOf(x.part), colliderOf(y.part)),
      anchor: null, state: null, pending: null, settled: 0, apart: 0, held: false };
    const contact = query(pair, 0);
    if (contact && contact.distance < -1e-3) {
      pair.held = true;
      excluded.add(pair.rapier);
    }
    pairs.push(pair);
  }));
  // The authored standing pose is free of contact force: there the hulls of a hanging arm overlap those of its own
  // body (forearm and hand in hip and thigh by 7 to 37 mm, shoulder in abdomen by 0.25 mm in apoio-multiplo) while
  // the meshes stay 0 to 1.7 mm apart. Once an arm holds that pose (it takes no part in the support, or the actors let
  // go, see rest()), each self pair of that arm measures compression past its overlap there; Rapier leaves out the
  // pairs whose cores already overlap there. Other pairs, and the arm while it supports, are unchanged.
  if (rest) {
    const at = (item) => {
      const { position: [x, y, z], quaternion: [qx, qy, qz, qw] } = rest[item.a][item.index];
      return [{ x, y, z }, { x: qx, y: qy, z: qz, w: qw }];
    };
    for (const item of items) {
      const [position, rotation] = at(item);
      item.surface.setTranslation(position);
      item.surface.setRotation(rotation);
    }
    for (const pair of pairs) {
      const sides = [pair.x, pair.y].filter((item) => ARM.has(item.part.kind)).map((item) => item.part.name.slice(-1));
      const contact = pair.self && sides.length ? query(pair, 0) : null;
      if (!contact || contact.distance >= 0) continue;
      const core = colliderOf(pair.x.part).shape.contactShape(...at(pair.x), colliderOf(pair.y.part).shape, ...at(pair.y), 0);
      pair.standing = { sides, overlap: -contact.distance, core: !!core && core.distance < 0 };
    }
    items.forEach(pose);
  }
  const resting = new Set();

  const events = [], stats = { touches: 0, self: 0, peak: {}, pad: 0, cone: 0, stiffness: 0, damping: 0 };
  let tick = 0, active = [], maxOverrun = 0;
  const emit = (id, kind, extra) => events.push({ tick, seconds: round(tick * dt), id, kind, ...extra });
  // One side of a contact: its bodies and weights. A shoulder hands part of the load to the thorax near the joint.
  const sideOf = (item, point) => {
    const w = item.share ? .5 * Math.max(0, 1 - point.distanceTo(item.p) / item.spec.reach) : 0;
    return w ? [[item.part.body, 1 - w], [item.share.body, w]] : [[item.part.body, 1]];
  };
  const dynamic = (body) => body.bodyType() === R.RigidBodyType.Dynamic;
  const velocityAt = (side, point) => side.reduce((sum, [body, w]) => sum.addScaledVector(
    v3(body.linvel()).add(v3(body.angvel()).cross(point.clone().sub(v3(body.worldCom())))), w), new THREE.Vector3());
  // Velocity change at the point along a unit direction per unit impulse; kinematic bodies take none (infinite mass).
  const inverseMass = (side, point, direction) => side.reduce((sum, [body, w]) => {
    if (!dynamic(body)) return sum;
    const turn = q4(body.rotation()).multiply(q4(body.principalInertiaLocalFrame())).invert(), inertia = body.principalInertia();
    const arm = point.clone().sub(v3(body.worldCom())).cross(direction).applyQuaternion(turn);
    return sum + w * w * (1 / body.mass() + arm.x ** 2 / inertia.x + arm.y ** 2 / inertia.y + arm.z ** 2 / inertia.z);
  }, 0);
  const apply = (side, impulse, point) => {
    for (const [body, w] of side) {
      if (dynamic(body)) body.applyImpulseAtPoint(impulse.clone().multiplyScalar(w), point, true);
    }
  };
  const local = (item, point) => point.clone().sub(item.p).applyQuaternion(item.q.clone().invert());
  const world = (item, point) => point.clone().applyQuaternion(item.q).add(item.p);

  return {
    dispose: () => geometry.free(),
    // The arm on `side` ('L' or 'R') of actor `a` holds the authored standing pose from now on: its self pairs that
    // overlap there measure compression past that overlap, and those whose cores overlap there leave Rapier. A pair
    // of both arms waits for both. The baseline replaces the hold of an overlap at the transition.
    rest(a, side) {
      resting.add(`${a}${side}`);
      for (const pair of pairs) {
        const standing = pair.standing;
        if (!standing || pair.x.a !== a || pair.baseline !== undefined || !standing.sides.every((s) => resting.has(`${a}${s}`))) continue;
        pair.baseline = standing.overlap;
        if (standing.core) excluded.add(pair.rapier);
        else if (pair.held) excluded.delete(pair.rapier);
        pair.held = false;
      }
    },
    events,
    // Before the Rapier step: find the contacts, solve pads and friction, apply the impulses.
    solve(t) {
      tick = Math.round(t / dt);
      items.forEach(pose);
      if (tick % 16 === 0) {
        for (const pair of pairs) {
          if (pair.held && !query(pair, SEPARATE)) {
            pair.held = false;
            excluded.delete(pair.rapier);
          }
        }
      }
      active = [];
      for (const pair of pairs) {
        const { x, y } = pair;
        const near = !pair.held && x.c.distanceTo(y.c) < x.part.sphere.radius + y.part.sphere.radius + MARGIN;
        // Once a falling arm clears its authored overlap, restore the
        // physical core for the rest of the fall, without a release impulse.
        if (pair.baseline !== undefined && actors[x.a].phase === 'fall' && !query(pair, SEPARATE)) {
          if (pair.standing.core) excluded.delete(pair.rapier);
          pair.baseline = undefined;
          pair.standing = null;
        }
        const contact = near ? query(pair, 0) : null;
        const depth = contact ? -contact.distance - (pair.baseline ?? 0) : 0;
        if (!(depth > 0)) {
          if (pair.anchor && ++pair.apart >= RELEASE_TICKS) {
            emit(pair.id, 'release');
            Object.assign(pair, { anchor: null, state: null, pending: null });
          }
          continue;
        }
        const overrun = pair.baseline !== undefined && pair.standing.core ? depth - x.t - y.t : null;
        if (overrun !== null) maxOverrun = Math.max(maxOverrun, overrun);
        pair.apart = 0;
        const normal = v3(contact.normal1).normalize(), point = v3(contact.point1).add(v3(contact.point2)).multiplyScalar(.5);
        const sides = [sideOf(x, point), sideOf(y, point)];
        const inverse = inverseMass(sides[0], point, normal) + inverseMass(sides[1], point, normal);
        const c = inverse > 0 ? 2 * damping * Math.sqrt(pair.series / inverse) : 0;
        stats.stiffness = Math.max(stats.stiffness, pair.series * dt * dt * inverse);
        stats.damping = Math.max(stats.damping, c * dt * inverse);
        if (!pair.anchor) {
          pair.anchor = [local(x, point), local(y, point)];
          stats.touches++;
          if (pair.self) stats.self++;
          emit(pair.id, pair.self ? 'self' : 'touch');
        }
        const stretch = world(x, pair.anchor[0]).sub(world(y, pair.anchor[1]));
        stretch.addScaledVector(normal, -stretch.dot(normal));
        active.push({ pair, overrun, normal, point, sides, inverse, c, stretch, law: padLaw([x, y], depth),
          normalImpulse: 0, friction: new THREE.Vector3(), slipping: false, stop: 0 });
      }
      // Gauss-Seidel: each contact sees the velocities the impulses before it left. Normal: the load at the end of
      // the step (implicit in depth and approach). Friction: the stick spring at the end of the step, within the cone.
      for (let sweep = 0; sweep < SWEEPS; sweep++) {
        for (const contact of active) {
          const { normal, point, sides, law, inverse, c, stretch, pair } = contact;
          if (!(inverse > 0)) {
            contact.normalImpulse = dt * law.force; // both sides immovable: the floor takes it
            continue;
          }
          const gain = law.slope * dt + c;
          const approach = velocityAt(sides[0], point).sub(velocityAt(sides[1], point)).dot(normal);
          // A core overlapping at rest has no Rapier stop. Project its closing
          // velocity at the shifted pad limit, correcting drift gradually.
          // Take the larger impulse, never add a second contact force.
          let stop = 0;
          if (contact.overrun !== null) {
            const bias = contact.overrun <= 0 ? contact.overrun / dt : Math.min(1, .25 * contact.overrun / dt);
            stop = contact.normalImpulse + (approach + bias) / inverse;
          }
          const total = Math.max(0, stop, contact.normalImpulse + (dt * law.force + dt * gain * approach - contact.normalImpulse) / (1 + dt * gain * inverse));
          const change = total - contact.normalImpulse;
          contact.normalImpulse = total;
          if (change) {
            apply(sides[1], normal.clone().multiplyScalar(change), point);
            apply(sides[0], normal.clone().multiplyScalar(-change), point);
          }
          const slip = velocityAt(sides[0], point).sub(velocityAt(sides[1], point));
          slip.addScaledVector(normal, -slip.dot(normal));
          const kt = law.slope || pair.series, spring = dt * (kt * dt + c);
          const pull = stretch.clone().multiplyScalar(kt * dt).addScaledVector(slip, spring).add(contact.friction);
          const along = pull.lengthSq() ? pull.clone().normalize() : normal;
          const wanted = contact.friction.clone().sub(pull.divideScalar(1 + spring * (inverseMass(sides[0], point, along) + inverseMass(sides[1], point, along))));
          contact.slipping = wanted.length() > stick * contact.normalImpulse + 1e-12;
          if (contact.slipping) wanted.setLength(slide * contact.normalImpulse);
          const delta = wanted.clone().sub(contact.friction);
          contact.friction = wanted;
          if (delta.lengthSq()) {
            apply(sides[0], delta, point);
            apply(sides[1], delta.clone().negate(), point);
          }
        }
      }
      for (const contact of active) {
        const { pair, law, stretch } = contact;
        const force = contact.normalImpulse / dt;
        if (contact.friction.length() / dt > stick * force + 1e-9) stats.cone++;
        // Sliding carries the anchors along, so the spring holds the dynamic friction.
        const kt = law.slope || pair.series, keep = slide * force / kt;
        if (contact.slipping && stretch.length() > keep) {
          const shift = stretch.clone().setLength((stretch.length() - keep) / 2);
          pair.anchor = [local(pair.x, world(pair.x, pair.anchor[0]).sub(shift)), local(pair.y, world(pair.y, pair.anchor[1]).add(shift))];
        }
        const state = law.slope === 0 && law.force > 0 ? 'cap' : contact.slipping ? 'slip' : 'stick';
        if (pair.state === null) {
          pair.state = state;
          emit(pair.id, state, { force_n: round(force) });
        } else if (state === pair.state) {
          pair.pending = null;
        } else if (state !== pair.pending) {
          [pair.pending, pair.settled] = [state, 1];
        } else if (++pair.settled >= SETTLE_TICKS) {
          if (pair.state === 'cap') emit(pair.id, 'uncap');
          emit(pair.id, state, { force_n: round(force) });
          [pair.state, pair.pending] = [state, null];
        }
        stats.peak[pair.id] = Math.max(stats.peak[pair.id] ?? 0, force);
        stats.pad = Math.max(stats.pad, ...law.depths);
      }
    },
    // After the Rapier step: the stops' impulses (pads fully compressed), added to their contacts.
    afterStep(rapier) {
      for (const contact of active) {
        rapier.contactPair(colliderOf(contact.pair.x.part), colliderOf(contact.pair.y.part), (manifold) => {
          for (let i = 0; i < manifold.numContacts(); i++) contact.stop += manifold.contactImpulse(i);
        });
      }
    },
    // Contacts of the last tick, as the track reports them, in id order.
    sample: () => active.map(({ pair, point, normal, law, normalImpulse, stop, friction }) => ({
      id: pair.id, a: pair.x.name, b: pair.y.name, point: point.toArray().map(round), normal: normal.toArray().map(round),
      depth_m: law.depths.map(round), force_n: round((normalImpulse + stop) / dt), tangent_n: round(friction.length() / dt), state: pair.state,
    })).sort((p, q) => (p.id < q.id ? -1 : 1)),
    // What the pads of actor 0 passed to actor 1 in the last solve: impulse (actor 0 takes the opposite), its moment
    // about the origin, the sum of impulse magnitudes, and the palms' share and compression (per actor).
    exchange() {
      const impulse = new THREE.Vector3(), moment = new THREE.Vector3(), palmDepth = [0, 0];
      let magnitude = 0, palm = 0;
      for (const { pair, normal, normalImpulse, friction, point, law } of active) {
        if (pair.self) continue;
        const onB = normal.clone().multiplyScalar(normalImpulse).sub(friction);
        impulse.add(onB);
        moment.add(point.clone().cross(onB));
        magnitude += onB.length();
        if (pair.palms) {
          palm += onB.length();
          law.depths.forEach((depth, i) => { palmDepth[i] = Math.max(palmDepth[i], depth); });
        }
      }
      return { impulse, moment, magnitude, palm, palmDepth };
    },
    transmitted() { return this.exchange().impulse; },
    report: () => ({
      pairs: pairs.length,
      max_standing_overrun_m: round(maxOverrun),
      standing: { pairs: pairs.filter((pair) => pair.baseline !== undefined).length,
        rapier_excluded: pairs.filter((pair) => pair.baseline !== undefined && pair.standing.core).length,
        max_baseline_m: round(Math.max(0, ...pairs.map((pair) => pair.baseline ?? 0))) },
      touches: stats.touches, self_touches: stats.self, max_pad_m: round(stats.pad), cone_excess: stats.cone,
      stability: { k_dt2_m: round(stats.stiffness), c_dt_m: round(stats.damping) },
      peak_force_n: Object.fromEntries(Object.entries(stats.peak).sort().map(([id, force]) => [id, round(force)])),
    }),
  };
}
