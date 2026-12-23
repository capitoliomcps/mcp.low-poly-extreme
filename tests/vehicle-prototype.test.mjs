import assert from 'node:assert/strict';
import test from 'node:test';
import { Euler, Vector3 } from 'three';
import { buildCar } from '../web/vehicles.js';
import { driveAt } from '../web/vehicle-prototype.js';

const RAD = Math.PI / 180;
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance,
  `${message ?? 'value'}: ${actual} != ${expected}`);
const nearAll = (actual, expected, tolerance, message) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => near(value, expected[i], tolerance, `${message ?? 'vector'}[${i}]`));
};

function toWorld({ location, rotation_z }, [x, y, z]) {
  const [c, s] = [Math.cos(rotation_z * RAD), Math.sin(rotation_z * RAD)];
  return [location[0] + c * x - s * y, location[1] + s * x + c * y, location[2] + z];
}

// Velocity of each tyre's contact patch over the ground, split along and across the wheel.
// It uses only the returned poses, so the solver's own formulas cannot hide an error.
function contactSlip(seconds, options, h = 1e-4) {
  const [before, now, after] = [-h, 0, h].map(offset => driveAt(seconds + offset, options));
  const radius = options?.wheelRadius ?? .334;
  return now.wheels.map((wheel, i) => {
    const [a, b] = [before, after].map(state => toWorld(state, state.wheels[i].position));
    const velocity = [0, 1].map(axis => (b[axis] - a[axis]) / (2 * h));
    const angle = (now.rotation_z + wheel.steer) * RAD;
    const spin = (after.wheels[i].spin - before.wheels[i].spin) * RAD / (2 * h);
    return {
      along: velocity[0] * Math.cos(angle) + velocity[1] * Math.sin(angle) + spin * radius,
      across: velocity[1] * Math.cos(angle) - velocity[0] * Math.sin(angle),
    };
  });
}

test('defaults match the axles of the real Extreme car, in the same order', () => {
  const { wheels } = driveAt(0);
  const { axles } = buildCar().userData;
  assert.deepEqual(wheels.map(wheel => wheel.id), ['rear-left', 'front-left', 'rear-right', 'front-right']);
  assert.equal(axles.length, wheels.length);
  axles.forEach(({ group, radius }, i) => {
    const [x, y, z] = wheels[i].position;
    nearAll([x, z, -y], group.position.toArray(), 1e-12, wheels[i].id);
    assert.equal(radius, z);
  });
});

test('no tyre slides sideways or along the ground in any direction, speed or rate', () => {
  for (const options of [{}, { radius: -10 }, { radius: null, rotation_z: 37 }, { radius: 6, speed: 4 },
    { speed: -5 }, { radius: -10, speed: -5 }, { radius: 40, rate: 1.5 },
    { location: [4, -3, .2], rotation_z: 210, radius: -25 }]) {
    for (const seconds of [0, .7, 5.3]) {
      for (const { along, across } of contactSlip(seconds, options)) {
        near(across, 0, 1e-6, `lateral slip ${JSON.stringify(options)}`);
        near(along, 0, 1e-6, `rolling slip ${JSON.stringify(options)}`);
      }
    }
  }
});

test('on the real Three car the tyre material touching the ground stands still', () => {
  for (const options of [{}, { radius: -10, rotation_z: 50 }, { speed: -5 }, { radius: null }]) {
    const car = buildCar();
    const { axles } = car.userData;
    const pose = seconds => {
      const { location: [x, y, z], rotation_z, wheels } = driveAt(seconds, options);
      car.position.set(x, z, -y);
      car.rotation.y = rotation_z * RAD;
      wheels.forEach(({ steer, spin }, i) => axles[i].group.rotation.set(0, steer * RAD, spin * RAD));
      car.updateMatrixWorld(true);
    };
    // A rolling point has a large jerk, so the central difference needs a finer step here.
    const h = 1e-5;
    pose(1.7);
    const marks = axles.map(({ group, radius }) =>
      group.worldToLocal(group.getWorldPosition(new Vector3()).add(new Vector3(0, -radius, 0))));
    const at = seconds => {
      pose(seconds);
      return axles.map(({ group }, i) => group.localToWorld(marks[i].clone()));
    };
    const [before, after] = [at(1.7 - h), at(1.7 + h)];
    after.forEach((point, i) => near(point.distanceTo(before[i]) / (2 * h), 0, 2e-7, `wheel ${i}`));
  }
});

test('counterproof: pointing the nose along the path tangent drags the rear axle sideways', () => {
  const at = seconds => {
    const state = driveAt(seconds);
    return { ...state, rotation_z: Math.atan2(state.velocity[1], state.velocity[0]) / RAD };
  };
  const h = 1e-4;
  const [before, now, after] = [1 - h, 1, 1 + h].map(at);
  const velocity = [0, 1].map(axis => (toWorld(after, [-1.33, 0, 0])[axis]
    - toWorld(before, [-1.33, 0, 0])[axis]) / (2 * h));
  const across = velocity[1] * Math.cos(now.rotation_z * RAD) - velocity[0] * Math.sin(now.rotation_z * RAD);
  // omega times the distance from the origin to the rear axle: .8 rad/s x 1.33 m.
  near(Math.abs(across), 1.064, 1e-4);
});

test('the origin follows the circle at uniform speed from the requested pose', () => {
  const options = { location: [4, -3, .2], rotation_z: 30 };
  const start = driveAt(0, options);
  assert.deepEqual(start.location, options.location);
  assert.equal(start.rotation_z, 30);
  const toCentre = Math.atan2(start.velocity[1], start.velocity[0]) + Math.PI / 2;
  const centre = [4 + 10 * Math.cos(toCentre), -3 + 10 * Math.sin(toCentre)];
  for (const seconds of [1, 3, 11]) {
    const state = driveAt(seconds, options);
    near(Math.hypot(state.location[0] - centre[0], state.location[1] - centre[1]), 10, 1e-9);
    near(Math.hypot(...state.velocity), 8, 1e-12);
    near(state.distance, 8 * seconds, 1e-12);
    // Unwrapped yaw: 8 m/s on 10 m is .8 rad/s, so more than one lap keeps counting.
    near(state.rotation_z, 30 + .8 * seconds / RAD, 1e-9);
  }
  const lap = driveAt(2 * Math.PI * 10 / 8, options);
  nearAll(lap.location, start.location, 1e-9);
});

test('Ackermann: every wheel axis meets one centre and the outer wheels travel farther', () => {
  const { wheels: [rearLeft, frontLeft, rearRight, frontRight] } = driveAt(2);
  assert.equal(rearLeft.steer, 0);
  assert.equal(rearRight.steer, 0);
  assert.ok(frontLeft.steer > frontRight.steer && frontRight.steer > 0);
  // cot(outer) - cot(inner) = track / wheelbase.
  near(1 / Math.tan(frontRight.steer * RAD) - 1 / Math.tan(frontLeft.steer * RAD), 1.566 / 2.62, 1e-12);
  assert.ok(frontRight.distance > rearRight.distance && rearRight.distance > frontLeft.distance
    && frontLeft.distance > rearLeft.distance);
  near(rearRight.distance - rearLeft.distance, 1.566 * .8 * 2, 1e-12);
  for (const wheel of [rearLeft, frontLeft, rearRight, frontRight]) {
    near(wheel.spin * RAD * .334, -wheel.distance, 1e-12);
  }
});

test('left and right turns mirror each other', () => {
  const [left, right] = [10, -10].map(radius => driveAt(1.3, { radius }));
  near(left.location[0], right.location[0], 1e-12);
  near(left.location[1], -right.location[1], 1e-12);
  near(left.rotation_z, -right.rotation_z, 1e-12);
  near(left.body.roll, -right.body.roll, 1e-12);
  near(left.body.pitch, right.body.pitch, 1e-12);
  [2, 3, 0, 1].forEach((other, i) => {
    near(left.wheels[i].steer, -right.wheels[other].steer, 1e-12);
    near(left.wheels[i].distance, right.wheels[other].distance, 1e-12);
  });
});

test('a straight run is level, unsteered and the limit of a huge radius', () => {
  const straight = driveAt(2, { radius: null, speed: 30 });
  nearAll(straight.location, [60, 0, 0], 1e-12);
  assert.equal(straight.grip.demand, 0);
  assert.deepEqual([straight.rotation_z, straight.body.pitch, straight.body.roll].map(Math.abs), [0, 0, 0]);
  for (const wheel of straight.wheels) {
    near(wheel.steer, 0, 0);
    near(wheel.distance, 60, 0);
  }
  assert.deepEqual(driveAt(2, { radius: Infinity, speed: 30 }), straight);
  nearAll(driveAt(2, { radius: 1e9, speed: 30 }).location, straight.location, 1e-5);
});

test('R10 at 8 m/s holds, and the same take at 1.5x is refused', () => {
  const { grip } = driveAt(1, { radius: 10, speed: 8 });
  near(grip.acceleration, 6.4, 1e-12);
  // The front axle runs wider than the origin, so it is the first to reach the limit.
  near(grip.demand, .64 * Math.hypot(Math.sqrt(100 - 1.33 ** 2), 2.62), 1e-12);
  near(grip.limit, .8 * 9.81, 1e-12);
  assert.ok(grip.use < 1);

  assert.throws(() => driveAt(1, { radius: 10, speed: 8, rate: 1.5 }), error =>
    error instanceof RangeError && /aderência/.test(error.message) && /14[.,]76/.test(error.message));
  // Rate squares the acceleration. It is not a cheaper way to go faster.
  assert.throws(() => driveAt(1, { radius: 10, speed: 12 }), RangeError);
  assert.throws(() => driveAt(0, { rate: 1.5 }), RangeError, 'refused at the first frame too');
  // The car travels at 6 m/s. The camera clock stays unchanged.
  const slower = driveAt(1, { speed: 12, rate: .5 });
  near(slower.grip.acceleration, 3.6, 1e-12);
  assert.deepEqual(slower, driveAt(1, { speed: 6 }));
});

test('changing physical speed preserves the route and scales grip demand and body lean', () => {
  const { grip } = driveAt(0);
  const limitRate = Math.sqrt(1 / grip.use);
  near(driveAt(0, { rate: limitRate * (1 - 1e-9) }).grip.use, 1, 1e-8);
  assert.throws(() => driveAt(0, { rate: limitRate * (1 + 1e-9) }), RangeError);
  const source = driveAt(1.5, { radius: 30 });
  const faster = driveAt(1, { radius: 30, rate: 1.5 });
  nearAll(faster.location, source.location, 1e-12);
  near(faster.rotation_z, source.rotation_z, 1e-12);
  near(faster.grip.acceleration, source.grip.acceleration * 2.25, 1e-12);
  near(faster.body.roll, source.body.roll * 2.25, 1e-12);
  near(faster.body.pitch, source.body.pitch * 2.25, 1e-12);
});

test('the body leans out of the turn in the Extreme rotation order, and only the body', () => {
  const state = driveAt(1);
  assert.ok(state.body.roll > 0 && state.body.roll < 5);
  const up = new Vector3(0, 1, 0).applyEuler(new Euler(state.body.roll * RAD, 0, state.body.pitch * RAD, 'YZX'));
  assert.ok(up.z > 0, 'a left turn leans to the right, which is +Z in Three');
  assert.ok(state.body.pitch < 0, 'the drag of the steered tyres dips the nose');
  assert.ok(state.wheels.every(wheel => wheel.position[2] === .334), 'wheels stay on the ground');
});

test('impossible geometry and invalid input are refused', () => {
  for (const radius of [1, 2, 3, -3]) {
    assert.throws(() => driveAt(0, { radius, speed: 1 }), /esterço/, String(radius));
  }
  for (const options of [{ radius: 0 }, { radius: NaN }, { radius: '10' }, { speed: NaN }, { speed: Infinity },
    { rate: 0 }, { rate: -1 }, { friction: 0 }, { friction: NaN }, { friction: 3 }, { wheelRadius: 0 },
    { halfTrack: -1 }, { frontAxle: -2 }, { location: [0, 0] }, { location: [0, 0, NaN] }, { rotation_z: null },
    { maxSteer: 90 }, { rollPerG: NaN }]) {
    assert.throws(() => driveAt(0, options), TypeError, JSON.stringify(options));
  }
  assert.throws(() => driveAt(NaN), TypeError);
  assert.throws(() => driveAt(), TypeError);
});
