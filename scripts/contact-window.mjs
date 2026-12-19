import {Vector3} from 'three';

// Tick forces are interval averages. For a piecewise constant force the
// maximum integral occurs with one edge of the window on a tick boundary.
// 10 ms spans 9.6 ticks at 960 Hz and 19.2 at 1920 Hz.
export function peakImpulse10ms(forces, hz) {
  const ticks = hz / 100, full = Math.floor(ticks), fraction = ticks - full;
  if (forces.length < ticks) return null;
  let sum = 0, peak = 0;
  for (let i = 0; i < forces.length; i++) {
    sum += forces[i];
    if (i >= full) sum -= forces[i - full];
    if (i + 1 < full) continue;
    const edge = Math.max(forces[i - full] ?? 0, forces[i + 1] ?? 0);
    peak = Math.max(peak, sum + fraction * edge);
  }
  return peak / hz;
}

// Adjacent colliders can receive the first impact before the knee sensor.
// Count only static floor contacts in the flat locomotion test world.
// This diagnostic must never substitute for the localized knee support test.
export function floorImpulse(world, part) {
  const collider = part.body.collider(0);
  let impulse = 0;
  world.contactPairsWith(collider, other => {
    if (other.parent() != null) return;
    world.contactPair(collider, other, manifold => {
      for (let i = 0; i < manifold.numContacts(); i++) {
        impulse += manifold.contactImpulse(i);
      }
    });
  });
  return impulse;
}

// Sliding distance during one tick of loaded dynamic contact. Average the
// speeds (not vectors) so a sole twisting about its centre still counts.
export function loadedSlip(world, foot, dt, weight) {
  if (foot.hold) return 0; // kinematic anchors have no dynamic floor contact
  const body = foot.body, collider = body.collider(0);
  let impulse = 0, weightedSpeed = 0;
  world.contactPairsWith(collider, other => {
    if (other.parent() != null) return;
    world.contactPair(collider, other, (m, flipped) => {
      for (let i = 0; i < m.numContacts(); i++) {
        const j = m.contactImpulse(i);
        if (j <= 0) continue;
        const local = flipped ? m.localContactPoint2(i) : m.localContactPoint1(i);
        const point = new Vector3().copy(local).applyQuaternion(body.rotation()).add(body.translation());
        const v = body.velocityAtPoint(point);
        weightedSpeed += j * Math.hypot(v.x, v.z);
        impulse += j;
      }
    });
  });
  return impulse >= .05 * weight * dt ? dt * weightedSpeed / impulse : 0;
}
