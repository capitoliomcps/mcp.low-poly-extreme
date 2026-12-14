// Assisted shoulder swivel about the shoulder-wrist axis. The driver converts
// opposing palm loads to outward elbow motion in the actors' local frames.
// Artistic parameters in SI units, not measured properties of a human arm.
const HZ = 240;
const limit = Math.PI / 12;

function oscillator(touch, release, forceAt, lever, inertia, stiffness, damping) {
  // Index by source time only. Sampling a reverse edit or seeking backwards
  // must not change the integration path. Two seconds cover the damped tail.
  const states = [[0,0,0]];
  function advance([angle, speed, impulse], t, dt) {
    const load = forceAt(t + dt / 2);
    const torque = lever * load - stiffness * angle - damping * speed;
    speed += dt * torque / inertia;
    angle += dt * speed;
    return [angle,speed,impulse + dt*load];
  }
  return seconds => {
    const elapsed = Math.max(0, Math.min(seconds - touch, release - touch + 2));
    const tick = Math.floor(elapsed * HZ);
    while (states.length <= tick) {
      const i = states.length - 1;
      states.push(advance(states[i],touch+i/HZ,1/HZ));
    }
    return advance(states[tick],touch+tick/HZ,elapsed-tick/HZ);
  };
}

// Reduced supported torso. Integrate per metre of vertical lever arm, then
// scale by each actor's hand-to-hip height (linear spring, fixed hip axis).
export function supportedResponse(touch, release, forceAt) {
  const motion = oscillator(touch, release, forceAt, 1, 4, 210, 52);
  return seconds => motion(seconds)[0];
}

export function armResponse(touch, release, forceAt) {
  const motion = oscillator(touch, release, forceAt, .09, .075, 8, 1.25);
  return seconds => {
    const [angle, speed, impulse] = motion(seconds);
    // Smooth mechanical transmission: unit slope to 12°, zero slope at
    // 18° of driver travel (15° of actual swivel). Apply its derivative too.
    const onset = limit * .8, width = 2 * (limit - onset);
    const u = Math.min(1, Math.max(0, (Math.abs(angle)-onset)/width));
    const swivel_rad = u === 0 ? angle : Math.sign(angle) * (onset + width*u*(1-u/2));
    return {swivel_rad, speed_rad_s:speed*(1-u), limited:u>0, impulse_x_ns:[-impulse,impulse]};
  };
}
