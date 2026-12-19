// Offline only. Each candidate owns a fresh physics world and its own probes.
import {stagedKneel, descentTiming} from './staged-kneel.mjs';
import {kneeLoad} from './assistance.mjs';
import {loadedSlip, peakImpulse10ms} from './contact-window.mjs';

export async function planRise(evaluate) {
  const attempts = [];
  let original, baseline;
  const normal = {};
  // Start at rear foot release, spreading flexion over more time than
  // a compressed descent while still reaching the ground earlier.
  const early = {start:0, end:1.03};
  let drop = normal;
  const shifts = [.90, 1, .85, 1.1];
  while (shifts.length) {
    const duration = shifts.shift();
    const forces = [];
    const releaseBlend = baseline?.smoothRelease ? .06 : 0;
    let downSlip = 0, upSlip = 0;
    let consecutive = 0, longest = 0, offset, start, end, rear;
    const take = await evaluate((_, context) => {
      if (drop === normal) Object.assign(normal, descentTiming(context));
      const {kneel, rise} = context.locomotion;
      offset = context.spec.body_interaction.at;
      start = kneel.at;
      end = rise.at;
      rear = kneel.foot === 'L' ? 'shinR' : 'shinL';
      return stagedKneel(context, duration, {...drop, releaseBlend});
    }, ({actors:[actor],world,dt,t}) => {
      if (t + offset < start) return;
      const foot = actor.body.part('foot'+rear.at(-1));
      const slip = loadedSlip(world, foot, dt, actor.body.mass*9.81);
      if (t + offset >= end) {
        upSlip += slip;
        return;
      }
      downSlip += slip;
      const force = kneeLoad(world, actor.body.part(rear), dt);
      forces.push(force);
      consecutive = force >= .1 * actor.body.mass * 9.81 ? consecutive + 1 : 0;
      longest = Math.max(longest, consecutive);
    });
    original ??= take;
    const {metrics, events, tick_hz:hz} = take.track;
    const complete = events.some(e => e.kind === 'rise_complete');
    const lost = events.some(e => e.kind === 'fall' || e.kind === 'let_go');
    const supported = longest >= hz;
    const valid = supported && complete && !lost && metrics.max_floor_m <= .003 && metrics.max_joint_drift_m < .002;
    attempts.push({release_blend_s:releaseBlend, down_slip_m:downSlip, up_slip_m:upSlip,
      shift_s:duration, drop_start_s:drop.start, drop_end_s:drop.end, knee_hold_s:longest/hz,
      knee_impulse_10ms_ns:peakImpulse10ms(forces,hz), floor_m:metrics.max_floor_m,
      drift_m:metrics.max_joint_drift_m, complete, lost, selected:valid});
    // A loaded slide above 2 cm warrants one optional comparison.
    // Never trade a stable rise for a smoother descent.
    if (baseline) {
      const improved = baseline.smoothRelease
        ? downSlip < baseline.downSlip && upSlip <= baseline.upSlip
        : downSlip <= baseline.downSlip && upSlip < baseline.upSlip;
      if (valid && improved)
        return {selected:take, attempts};
      attempts.at(-1).selected = false;
      if (baseline.smoothRelease && !supported && drop === normal) {
        drop = early;
        shifts.unshift(duration);
        continue;
      }
      baseline.attempt.selected = true;
      return {selected:baseline.take, attempts};
    }
    if (valid) {
      // With a clean descent, compare the next transfer duration only
      // above 3 cm of loaded rise slip. Keep the same descent and cue.
      const smoothRelease = downSlip > .02;
      if (!smoothRelease && (upSlip <= .03 || !shifts.length)) return {selected:take, attempts};
      const attempt = attempts.at(-1);
      attempt.selected = false;
      baseline = {take, attempt, downSlip, upSlip, smoothRelease};
      if (smoothRelease) shifts.unshift(duration);
      continue;
    }
    if (events.some(e => e.kind === 'kneel_incomplete')) break;
    // Changing the rise alone cannot extend support before the cue.
    if (!supported) {
      if (drop === early) break;
      drop = early;
      shifts.unshift(duration);
    }
  }
  attempts[0].selected = true;
  return {selected:original, attempts};
}
