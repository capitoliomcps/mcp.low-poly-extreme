const RADIANS = Math.PI / 180;
const GRAVITY = 9.81;

// Uniform driving for the Extreme car: exact rolling geometry, checked against tyre grip.
// SceneSpec axes in metres (X forward, Y left, Z up) and every angle in degrees. A positive radius
// turns left, null or Infinity goes straight. `radius` and `speed` belong to the car's origin.
// `seconds` is elapsed simulation time. `rate` multiplies the car's physical speed
// in m/s, so grip demand and body lean scale with rate squared at fixed radius.
// Scope: speed and rate are constant. Ramps need the tangential acceleration in the grip check.
export function driveAt(seconds, options = {}) {
  const {
    speed = 8, radius = 10, rate = 1, friction = .8,
    location = [0, 0, 0], rotation_z = 0,
    rearAxle = -1.33, frontAxle = 1.29, halfTrack = .783, wheelRadius = .334, maxSteer = 40,
    // Visual suspension: degrees of lean per g, not a spring simulation.
    rollPerG = 3, pitchPerG = 1.5,
  } = options;
  const numbers = { seconds, speed, rate, friction, rotation_z, rearAxle, frontAxle, halfTrack, wheelRadius,
    maxSteer, rollPerG, pitchPerG };
  for (const [name, value] of Object.entries(numbers)) {
    if (!Number.isFinite(value)) throw new TypeError(`${name} precisa ser um número finito.`);
  }
  for (const name of ['rate', 'halfTrack', 'wheelRadius', 'maxSteer']) {
    if (numbers[name] <= 0) throw new TypeError(`${name} precisa ser maior que zero.`);
  }
  if (maxSteer >= 90) throw new TypeError('maxSteer precisa ser menor que 90 graus.');
  if (friction < .1 || friction > 2) throw new TypeError('friction precisa ficar entre 0,1 e 2.');
  if (frontAxle <= rearAxle) throw new TypeError('frontAxle precisa ficar à frente de rearAxle.');
  if (radius !== null && (typeof radius !== 'number' || Number.isNaN(radius) || radius === 0)) {
    throw new TypeError('radius precisa ser um número diferente de zero, ou null para reta.');
  }
  if (!Array.isArray(location) || location.length !== 3 || !location.every(Number.isFinite)) {
    throw new TypeError('location precisa ter três números finitos.');
  }

  // The rear wheels do not steer, so the turn centre lies on the rear axle line. The origin sits ahead of
  // that line: its path makes the angle `drift` with the nose. Aligning them would drag the rear sideways.
  const bend = radius === null ? 0 : 1 / radius;
  const drift = Math.asin(-rearAxle * bend);
  const curvature = bend / Math.cos(drift);
  const pace = speed * rate;
  const forward = pace * Math.cos(drift);
  const yawRate = pace * bend;

  const wheels = [['left', 1], ['right', -1]].flatMap(([side, sign]) =>
    [['rear', rearAxle], ['front', frontAxle]].map(([end, x]) => {
      const y = sign * halfTrack;
      const along = 1 - curvature * y;
      const across = curvature * (x - rearAxle);
      const steer = Math.atan2(across, along) / RADIANS;
      // The negated comparison also refuses the NaN of a radius shorter than the rear overhang.
      if (!(along > 0 && Math.abs(steer) <= maxSteer)) {
        throw new RangeError(`Raio de ${Math.abs(radius)} m exige um esterço além de ${maxSteer}°.`);
      }
      const distance = forward * Math.hypot(along, across) * seconds;
      return { id: `${end}-${side}`, position: [x, y, wheelRadius], steer, distance,
        spin: -distance / wheelRadius / RADIANS };
    }));

  // In a steady turn each axle needs the centripetal acceleration of its own midpoint. The front runs wider.
  const acceleration = Math.abs(pace * yawRate);
  const demand = Math.abs(forward * yawRate) * Math.hypot(1, curvature * (frontAxle - rearAxle));
  const limit = friction * GRAVITY;
  if (demand > limit) {
    throw new RangeError(`A curva exige ${demand.toFixed(2)} m/s² e a aderência permite ${limit.toFixed(2)} m/s²`
      + ` (raio ${Math.abs(radius)} m, carro a ${Math.abs(pace).toFixed(2)} m/s, velocidade ${rate}×).`);
  }

  const start = rotation_z * RADIANS + drift;
  const half = yawRate * seconds / 2;
  const distance = pace * seconds;
  const chord = distance * (half ? Math.sin(half) / half : 1);
  const heading = start + 2 * half;
  return {
    location: [location[0] + chord * Math.cos(start + half), location[1] + chord * Math.sin(start + half), location[2]],
    rotation_z: rotation_z + 2 * half / RADIANS,
    velocity: [pace * Math.cos(heading), pace * Math.sin(heading), 0],
    distance,
    grip: { acceleration, demand, limit, use: demand / limit },
    // Load moves against the acceleration: out of the turn, and forward from the drag of the steered tyres.
    body: {
      pitch: -pitchPerG * pace * Math.sin(drift) * yawRate / GRAVITY,
      roll: rollPerG * forward * yawRate / GRAVITY,
    },
    wheels,
  };
}
