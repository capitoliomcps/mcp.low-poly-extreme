// Measure material velocity on the foot, including rotation. The ground is
// stationary. Keep the normal impulse used by the solver completely separate.
import { Vector3 } from 'three';

export const CONTACT_DISTANCE = .002;

export function slipSample(part, actor) {
  let weight = 0, speed = 0, along = 0, across = 0, translation = 0;
  let linear, center, spinY, yaw = 0;
  return {
    add(manifold, flipped, i, impulse, distance) {
      if (!(impulse > 0 && distance < CONTACT_DISTANCE)) return;
      const local = flipped ? manifold.localContactPoint2(i) : manifold.localContactPoint1(i);
      const point = new Vector3().copy(local).applyQuaternion(part.collider.rotation()).add(part.collider.translation());
      const v = new Vector3().copy(part.body.velocityAtPoint(point)).setY(0);
      weight += impulse;
      const magnitude = v.length();
      speed += impulse * magnitude;
      // Project at each contact before averaging. linvel is at the foot COM.
      // A stationary point contributes zero even if the foot rolls over it.
      if (magnitude > 0) {
        linear ??= part.body.linvel();
        center ??= part.body.worldCom();
        spinY ??= part.body.angvel().y;
        // Use Rapier’s float32 world point and world Y, regardless of heading.
        const dx = Math.fround(point.x) - center.x, dz = Math.fround(point.z) - center.z;
        yaw += impulse * spinY * (dz * v.x - dx * v.z) / magnitude;
        translation += impulse * (linear.x * v.x + linear.z * v.z) / magnitude;
      }
      along += impulse * v.dot(actor.forward);
      across += impulse * v.dot(actor.right);
    },
    finish(tick) {
      return weight ? [tick, speed / weight, along / weight, across / weight, translation / weight, yaw / weight] : null;
    },
  };
}

function totals() {
  return {measured_ticks:0, distance_m:0, forward_m:0, right_m:0};
}

function accumulate(result, tick, speed, forward, right, hz) {
  result.measured_ticks++;
  result.distance_m += speed / hz;
  result.forward_m += forward / hz;
  result.right_m += right / hz;
  if (result.peak_speed_m_s == null || speed > result.peak_speed_m_s) {
    result.peak_speed_m_s = speed;
    // Signed components at this same tick, not their individual maxima.
    // Opposing contact velocities can cancel in the mean vector.
    result.peak_forward_m_s = forward;
    result.peak_right_m_s = right;
    result.peak_tick = tick;
  }
}

// Samples are sparse and recorded in solver order. A linked pair already
// guarantees a single continuous edit, including on reverse playback.
export function stepSlip(samples, foot, landing, end, launch, hz, firstFree) {
  let lo = 0, hi = samples.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (samples[mid][0] < landing) lo = mid + 1;
    else hi = mid;
  }
  const reception = totals(), remaining = totals();
  const result = {foot, reception, remaining};
  // Start at release even if there is initially no loaded contact. Compare
  // complete physical windows only, independent of camera rate or replay.
  const earlyTicks = Math.max(1, Math.round(.010 * hz));
  let earlyCount = 0, earlyPath = 0, earlyYaw = 0;
  let verticalPeak;
  let translation = 0, yaw = 0, complete = true, hasYaw = true;
  if (Number.isInteger(firstFree) && landing < firstFree && firstFree < launch) {
    result.after_release = {first_free_tick:firstFree, until_launch_ms:1000*(launch-firstFree)/hz,
      measured_ticks:0, distance_m:0};
  }
  for (let i = lo; i < samples.length; i++) {
    const [tick, speed, forward, right] = samples[i];
    if (tick >= launch) break;
    accumulate(tick <= end ? reception : remaining, tick, speed, forward, right, hz);
    const tail = result.after_release;
    if (tail && tick >= firstFree) {
      tail.measured_ticks++;
      tail.distance_m += speed / hz;
      // Older recordings have no fifth column. Never mix partial coverage.
      if (Number.isFinite(samples[i][4])) translation += samples[i][4] / hz;
      else complete = false;
      const vertical = samples[i][5];
      if (Number.isFinite(vertical)) {
        yaw += vertical / hz;
        if (tick - firstFree < earlyTicks) {
          earlyCount++;
          earlyPath += speed / hz;
          earlyYaw += vertical / hz;
        }
        // The strongest contribution may oppose slip. Retain the first
        // physical tick on ties, even when the edit plays backwards.
        if (!verticalPeak || Math.abs(vertical) > Math.abs(verticalPeak.projection_m_s)) {
          verticalPeak = {tick, projection_m_s:vertical, slip_speed_m_s:speed};
        }
      } else hasYaw = false;
    }
    // A marker for inspection, independent of the historical contact-episode
    // limit. Sum path length across both phases, including changes of sign.
    const distance_m = reception.distance_m + remaining.distance_m;
    if (!result.first_over_30mm && distance_m > .030 + 1e-12) {
      result.first_over_30mm = {
        tick, distance_m, phase:tick <= end ? 'reception' : 'remaining',
        since_landing_ms:1000*(tick-landing)/hz, until_launch_ms:1000*(launch-tick)/hz,
      };
    }
  }
  const tail = result.after_release;
  if (tail?.measured_ticks && complete) {
    // v(point) = v(COM) + omega x offset. Signed projections add to path
    // length, even when one of the two terms opposes the observed motion.
    tail.projection = {translation_m:translation, rotation_m:tail.distance_m - translation};
    // Keep the two original terms intact for consumers reading older tracks.
    if (hasYaw) {
      tail.rotation_axes = {vertical_m:yaw, horizontal_m:tail.projection.rotation_m - yaw};
      tail.vertical_peak = verticalPeak;
      if (launch - firstFree >= earlyTicks && earlyCount) {
        tail.first_10ms = {
          duration_ms:1000*earlyTicks/hz, measured_ticks:earlyCount,
          distance_m:earlyPath, vertical_m:earlyYaw,
        };
      }
    }
  }
  return result;
}

// Totals over unique visible physical ticks, including all eligible contacts
// before a fall. Signed integrals follow the route even in a reverse replay.
export function reviewSlip(audit, visible, hz, at, bracket) {
  return audit.map(({id, foot, samples}) => {
    const result = {id, foot, ...totals()};
    for (const [tick, speed, forward, right] of samples) {
      const edge = visible.get(tick);
      if (!edge) continue;
      accumulate(result, tick, speed, forward, right, hz);
    }
    if (result.measured_ticks) {
      result.peak_seconds = at(result.peak_tick + 1);
      Object.assign(result, bracket(visible.get(result.peak_tick)));
    }
    return result;
  });
}

// Rank whole steps by distance, then locate the peak speed *within* the
// selected step. Replayed steps keep their first complete screen passage.
export function stepSlipSummary(steps) {
  const byFoot = new Map();
  for (const [launch_tick, step] of steps) {
    const {foot, reception, remaining} = step.dynamic_slip;
    const measured_ticks = reception.measured_ticks + remaining.measured_ticks;
    if (!measured_ticks) continue;
    const item = byFoot.get(foot) ?? {foot, measured_steps:0};
    byFoot.set(foot, item);
    item.measured_steps++;
    const distance_m = reception.distance_m + remaining.distance_m;
    if (item.max_step && distance_m <= item.max_step.distance_m) continue;
    const early = (reception.peak_speed_m_s ?? -1) >= (remaining.peak_speed_m_s ?? -1);
    const peak = early ? reception : remaining;
    item.max_step = {
      start_tick:step.start_tick, landing_tick:step.speed_change.landing_tick, launch_tick,
      measured_ticks, distance_m,
      ...(step.dynamic_slip.first_over_30mm ? {first_over_30mm:step.dynamic_slip.first_over_30mm} : {}),
      ...(step.dynamic_slip.after_release ? {after_release:step.dynamic_slip.after_release} : {}),
      forward_m:reception.forward_m + remaining.forward_m,
      right_m:reception.right_m + remaining.right_m,
      peak_phase:early ? 'reception' : 'remaining',
      peak_tick:peak.peak_tick, peak_seconds:peak.peak_seconds,
      peak_speed_m_s:peak.peak_speed_m_s, peak_forward_m_s:peak.peak_forward_m_s,
      peak_right_m_s:peak.peak_right_m_s, screen_frames:peak.screen_frames, direction:peak.direction,
    };
  }
  return [...byFoot.values()].sort((a,b) => b.max_step.distance_m - a.max_step.distance_m);
}
