const HZ = 240;
const STEP = 1 / HZ;

// Flight 1 has fixed attitude and horizontal wind, with metres and seconds in SceneSpec axes.
// Drag opposes air-relative motion. Lift is perpendicular to it and fades in a vertical fall.
export function simulateFlight(config, initial, seconds, heading = 0) {
  if (config.model === 'flight-2') {
    const offset = (config.resume?.tick_fraction ?? 0) * STEP;
    const track = controlledFlight(config, initial, seconds + offset, heading);
    if (offset) track.offset = offset;
    return track;
  }
  const [windX, windY] = config.wind ?? [0, 0];
  const drag = config.drag_per_meter ?? .02;
  const lift = config.lift_per_meter ?? 0;
  const gravity = config.gravity ?? 9.81;
  let position = [...initial];
  let velocity = [...(config.velocity ?? [0, 0, 0])];
  const samples = [[...position, ...velocity]];
  let touchdown = null;

  function acceleration([vx, vy, vz]) {
    const x = vx - windX;
    const y = vy - windY;
    const airspeed = Math.hypot(x, y, vz);
    const resistance = drag * airspeed;
    const sidewaysLift = lift * vz;
    return [-x * (resistance + sidewaysLift), -y * (resistance + sidewaysLift),
      -gravity - resistance * vz + lift * (x * x + y * y)];
  }

  for (let tick = 0; tick < Math.ceil(seconds * HZ); tick++) {
    const initialAcceleration = acceleration(velocity);
    const midpointVelocity = velocity.map((value, axis) => value + STEP / 2 * initialAcceleration[axis]);
    const midpointAcceleration = acceleration(midpointVelocity);
    const nextVelocity = velocity.map((value, axis) => value + STEP * midpointAcceleration[axis]);
    const next = position.map((value, axis) => value + STEP * (velocity[axis] + nextVelocity[axis]) / 2);
    if (next[2] <= 0) {
      const fraction = position[2] / (position[2] - next[2]);
      const floor = position.map((value, axis) => value + fraction * (next[axis] - value));
      floor[2] = 0;
      const incoming = velocity.map((value, axis) => value + fraction * (nextVelocity[axis] - value));
      touchdown = { seconds: (tick + fraction) * STEP, position: floor, velocity: incoming };
      samples.push([...floor, ...incoming]);
      break;
    }
    samples.push([...next, ...nextVelocity]);
    position = next;
    velocity = nextVelocity;
  }
  return { samples, touchdown };
}

function controlledFlight(config, initial, seconds, heading) {
  const radians = Math.PI / 180;
  const [windX, windY] = config.wind ?? [0, 0];
  const gravity = config.gravity ?? 9.81;
  const drag = config.drag_per_meter ?? .02;
  const lift = config.lift_per_meter ?? 0;
  const thrust = config.thrust ?? 9;
  const brake = config.brake ?? 6;
  const commands = config.controls;
  const runway = [Math.cos(heading * radians), Math.sin(heading * radians)];
  let p = [...initial];
  let v = [...(config.velocity ?? [0, 0, 0])];
  const resume = config.resume;
  let flying = resume ? resume.phase === 'airborne' : initial[2] > 0;
  if (flying && !resume) heading = horizontalHeading(heading, v, radians);
  let departure = flying ? 0 : null;
  let touchdown = null;
  let stopped = null;
  let commandIndex = 0;
  const samples = [[...p, ...v, heading, resume?.pitch ?? (flying ? commands[0].pitch ?? 0 : 0),
    resume?.bank ?? (flying ? commands[0].bank ?? 0 : 0)]];
  if (resume?.phase === 'rollout' || resume?.phase === 'stopped') {
    touchdown = {seconds: 0, position: p, velocity: v};
    stopped = Math.hypot(v[0], v[1]) / brake;
    return {samples, departure, touchdown, stopped, brake, controlled: true};
  }

  for (let tick = 0; tick < Math.ceil(seconds * HZ); tick++) {
    const time = tick * STEP;
    const commandTime = time + Math.max(0, (resume?.command_time ?? 0) - (resume?.tick_fraction ?? 0) * STEP);
    while (commandIndex + 1 < commands.length && commands[commandIndex + 1].at <= commandTime) commandIndex++;
    const cue = commands[commandIndex];
    const nextCue = commands[commandIndex + 1] ?? cue;
    const weight = nextCue === cue ? 0 : (commandTime - cue.at) / (nextCue.at - cue.at);
    const interpolate = key => (cue[key] ?? 0) + weight * ((nextCue[key] ?? 0) - (cue[key] ?? 0));
    const pitch = interpolate('pitch');
    const bank = interpolate('bank');
    const engine = thrust * interpolate('throttle');
    const h = heading * radians;
    const angle = pitch * radians;
    const roll = bank * radians;
    const forward = [Math.cos(h) * Math.cos(angle), Math.sin(h) * Math.cos(angle), Math.sin(angle)];
    const normal = [
      -Math.cos(h) * Math.sin(angle) * Math.cos(roll) + Math.sin(h) * Math.sin(roll),
      -Math.sin(h) * Math.sin(angle) * Math.cos(roll) - Math.cos(h) * Math.sin(roll),
      Math.cos(angle) * Math.cos(roll),
    ];
    const air = [v[0] - windX, v[1] - windY, v[2]];
    const airspeed = Math.hypot(...air);
    const airDirection = air.map(value => airspeed ? value / airspeed : 0);
    const incidence = airDirection.reduce((sum, value, i) => sum + value * normal[i], 0);
    const forwardFlow = Math.max(0, airDirection.reduce((sum, value, i) => sum + value * forward[i], 0));
    const strength = airspeed ** 2 * forwardFlow * Math.min(.12, Math.max(0, lift - .10 * incidence));
    const accel = air.map((value, i) => engine * forward[i] - drag * airspeed * value
      + strength * (normal[i] - incidence * airDirection[i]));
    accel[2] -= gravity;
    if (!flying && accel[2] > 0 && Math.hypot(v[0], v[1]) > 2) {
      flying = true;
      departure = time;
    }
    let next;
    if (flying) {
      next = v.map((value, i) => value + accel[i] * STEP);
    } else {
      const along = v[0] * runway[0] + v[1] * runway[1];
      const speed = Math.max(0, along + STEP * (accel[0] * runway[0] + accel[1] * runway[1] - .45));
      next = [speed * runway[0], speed * runway[1], 0];
    }
    const end = p.map((value, i) => value + STEP * (v[i] + next[i]) / 2);
    if (flying && end[2] < 0) {
      const portion = p[2] / (p[2] - end[2]);
      const floor = p.map((value, i) => value + portion * (end[i] - value));
      floor[2] = 0;
      const incoming = v.map((value, i) => value + portion * (next[i] - value));
      touchdown = { seconds: time + portion * STEP, position: floor, velocity: incoming };
      stopped = touchdown.seconds + Math.hypot(incoming[0], incoming[1]) / brake;
      const landingHeading = horizontalHeading(heading, incoming, radians);
      samples.push([...floor, ...incoming, landingHeading, pitch, bank]);
      break;
    }
    p = end;
    v = next;
    if (flying) heading = horizontalHeading(heading, v, radians);
    samples.push([...p, ...v, heading, flying ? pitch : 0, flying ? bank : 0]);
  }
  return { samples, departure, touchdown, stopped, brake, controlled: true };
}

function horizontalHeading(heading, velocity, radians) {
  if (Math.hypot(velocity[0], velocity[1]) <= .1) return heading;
  const direction = Math.atan2(velocity[1], velocity[0]) / radians;
  return heading + ((direction - heading) % 360 + 540) % 360 - 180;
}

function controlledState(track, seconds) {
  const { samples, departure, touchdown, stopped, brake } = track;
  if (touchdown && seconds >= touchdown.seconds) {
    const [vx, vy] = touchdown.velocity;
    const initialSpeed = Math.hypot(vx, vy);
    const atRest = seconds >= stopped;
    const elapsed = Math.min(seconds, stopped) - touchdown.seconds;
    const speed = atRest ? 0 : Math.max(0, initialSpeed - brake * elapsed);
    const distance = elapsed * (initialSpeed + speed) / 2;
    const fraction = initialSpeed ? distance / initialSpeed : 0;
    const [x, y] = touchdown.position;
    return { position: [x + vx * fraction, y + vy * fraction, 0], speed, landed: true,
      velocity: speed ? [vx * speed / initialSpeed, vy * speed / initialSpeed, 0] : [0, 0, 0],
      phase: atRest ? 'stopped' : 'rollout',
      attitude: { rotation_z: samples.at(-1)[6], pitch: 0, roll: 0 } };
  }
  const tick = Math.min(Math.max(seconds * HZ, 0), samples.length - 1);
  const index = Math.floor(tick);
  const before = samples[index];
  const after = samples[index + 1] ?? before;
  const span = touchdown && index === samples.length - 2 ? touchdown.seconds * HZ - index : 1;
  const fraction = Math.min(1, (tick - index) / Math.max(Number.EPSILON, span));
  const pose = before.map((value, i) => value + fraction * (after[i] - value));
  const phase = departure !== null && seconds >= departure ? 'airborne' : 'runway';
  return { position: pose.slice(0, 3), velocity: pose.slice(3, 6), speed: Math.hypot(...pose.slice(3, 6)), landed: false, phase,
    attitude: { rotation_z: pose[6], pitch: pose[7], roll: pose[8] } };
}

export function flightStateAt(track, seconds) {
  if (track.controlled) return controlledState(track, seconds + (track.offset ?? 0));
  const { samples, touchdown } = track;
  if (touchdown && seconds >= touchdown.seconds) {
    return { position: [...touchdown.position], speed: 0, landed: true };
  }
  const tick = Math.min(Math.max(seconds * HZ, 0), samples.length - 1);
  const index = Math.floor(tick);
  const before = samples[index];
  const after = samples[index + 1] ?? before;
  const span = touchdown && index === samples.length - 2 ? touchdown.seconds * HZ - index : 1;
  const fraction = Math.min(1, (tick - index) / Math.max(Number.EPSILON, span));
  const pose = before.map((value, axis) => value + fraction * (after[axis] - value));
  return { position: pose.slice(0, 3), velocity: pose.slice(3, 6), speed: Math.hypot(pose[3], pose[4], pose[5]), landed: false };
}

// Keep the integrator on the original grid, including across repeated fractional cuts.
export function flightAnchor(track, seconds) {
  const tick = (seconds + (track.offset ?? 0)) * HZ;
  const index = Math.floor(tick + 1e-9);
  const fraction = Math.max(0, tick - index);
  if (!fraction || !track.controlled || index + 1 >= track.samples.length) return null;
  const [x,y,z,vx,vy,vz,rotation_z,pitch,roll] = track.samples[index];
  return {fraction, position:[x,y,z], velocity:[vx,vy,vz], rotation_z,pitch,roll};
}
