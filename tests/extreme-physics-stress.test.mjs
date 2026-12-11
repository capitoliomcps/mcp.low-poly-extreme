import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { SOLVER_VERSION, simulateDrop } from '../scripts/simulate-drop.mjs';

// Stress limits of the pilot (scene_spec.py): box 0.01..5 m per side, |x|,|y| <= 60 m, 0 <= z <= 20 m.
const G = 9.81;
const HZ = 240;
const SIZES = {
  min: [0.01, 0.01, 0.01],
  max: [5, 5, 5],
  flat_plate: [5, 5, 0.01],
  wall_plate: [0.01, 5, 5],
  needle: [0.01, 5, 0.01],
  pilot: [0.4, 0.4, 0.4],
};
const YAWS = [0, 45, 90, 180, 359.99, -720, 100000];

const scene = (location, scale, rotation_z = 0) => ({
  objects: [{ id: 'caixa', kind: 'cube', location, scale, rotation_z }],
  physics_drop: 'caixa',
});

// Pose = [x, y(up), z, qx, qy, qz, qw]. Lowest world height of the box: centre minus its vertical half extent.
function lowest([, y, , qx, qy, qz, qw], [width, depth, height]) {
  return y - (Math.abs(2 * (qx * qy + qz * qw)) * width / 2
    + Math.abs(1 - 2 * (qx * qx + qz * qz)) * height / 2
    + Math.abs(2 * (qy * qz - qx * qw)) * depth / 2);
}

const lowestAll = (track, size) => Math.min(...track.poses.map(pose => lowest(pose, size)));
// Highest world point of the box. Total submersion = its top below the floor top (y = 0) on some tick.
const topOf = (pose, size) => 2 * pose[1] - lowest(pose, size);
const submerged = (track, size) => track.poses.findIndex(pose => topOf(pose, size) <= 0);
const impactSeconds = height => Math.sqrt(2 * height / G);

// Rest, plus the quaternion yaw (rad, mod 2π) the box ends with.
function yawOf([, , , , qy, , qw]) {
  return ((2 * Math.atan2(qy, qw)) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
}
function yawGap(a, b) {
  const gap = Math.abs(a - b) % (2 * Math.PI);
  return Math.min(gap, 2 * Math.PI - gap);
}

test('payload names its solver separately from the schema, with one pose per 1/240 s tick', async () => {
  const track = await simulateDrop(scene([0, 0, 1], SIZES.pilot));
  assert.equal(track.schema, 1, 'payload layout unchanged');
  assert.equal(track.solver_version, SOLVER_VERSION);
  assert.equal(SOLVER_VERSION, 2, 'bump together with every integration parameter and the cached poses');
  assert.equal(track.hz, HZ);
  assert.ok(track.poses.every(pose => pose.length === 7));
  // Substeps stay internal: free fall from 1 m lasts impactSeconds(1) of tick time regardless of the solver substeps.
  assert.ok(Math.abs(track.impact_tick - impactSeconds(1) * HZ) <= 1);
});

test('declared limit: 20 m drop lands on the analytic tick, rests on the floor and never sinks into it', async () => {
  for (const [name, size] of Object.entries(SIZES)) {
    const track = await simulateDrop(scene([0, 0, 20], size));
    const expected = impactSeconds(20) * HZ;
    assert.ok(Math.abs(track.impact_tick - expected) <= 1, `${name}: impact tick ${track.impact_tick} vs ${expected.toFixed(1)}`);
    const rest = track.poses.at(-1);
    assert.ok(Math.abs(rest[1] - size[2] / 2) <= 0.003, `${name}: rests at its half height`);
    assert.ok(Math.abs(lowest(rest, size)) <= 0.002, `${name}: resting penetration/gap within 2 mm`);
    // 19.8 m/s moves the box 8.2 cm per tick: solver v0 sank 5 cm, v1 1.2 cm (a 1 cm plate fully under the floor).
    assert.ok(lowestAll(track, size) >= -0.004, `${name}: transient penetration ${lowestAll(track, size).toFixed(4)} m`);
    assert.equal(submerged(track, size), -1, `${name}: never fully under the floor`);
    assert.deepEqual(track.poses.at(-1), track.poses.at(-2), `${name}: asleep means the last two ticks are identical`);
  }
});

test('size × yaw × height matrix: finite unit quaternions, yaw kept, rests flat inside the floor', async () => {
  for (const [name, size] of Object.entries(SIZES)) {
    for (const height of [0, 0.37, 20]) {
      for (const yaw of YAWS) {
        const track = await simulateDrop(scene([0, 0, height], size, yaw));
        const label = `${name} z=${height} yaw=${yaw}`;
        for (const pose of track.poses) {
          assert.ok(pose.every(Number.isFinite), `${label}: finite pose`);
          const norm = Math.hypot(pose[3], pose[4], pose[5], pose[6]);
          assert.ok(Math.abs(norm - 1) < 1e-5, `${label}: unit quaternion (${norm})`);
        }
        const rest = track.poses.at(-1);
        assert.ok(Math.abs(rest[1] - size[2] / 2) <= 0.003, `${label}: flat at half height`);
        assert.ok(Math.abs(lowest(rest, size)) <= 0.002, `${label}: rest contact within 2 mm`);
        assert.ok(lowestAll(track, size) >= -0.004, `${label}: penetration bound`);
        assert.equal(submerged(track, size), -1, `${label}: never fully under the floor`);
        assert.ok(yawGap(yawOf(rest), (yaw * Math.PI / 180) % (2 * Math.PI)) < 1e-3, `${label}: yaw preserved`);
        assert.ok(Math.hypot(rest[0], rest[2]) < 0.002, `${label}: vertical drop drifts under 2 mm`);
      }
    }
  }
});

test('position limits: ±60 m corners with the largest box and a diagonal yaw stay on the floor', async () => {
  for (const [x, y] of [[60, 60], [-60, 60], [60, -60], [-60, -60]]) {
    const track = await simulateDrop(scene([x, y, 20], SIZES.max, 45));
    const rest = track.poses.at(-1);
    // Studio axes: scene (x, y, z) is world (x, z, -y).
    assert.ok(Math.abs(rest[0] - x) < 0.002 && Math.abs(rest[2] + y) < 0.002, `(${x}, ${y}) keeps its position within 2 mm`);
    assert.ok(Math.abs(rest[1] - 2.5) <= 0.003, `(${x}, ${y}) rests on the floor, not on its edge`);
  }
});

test('fixed step: free fall follows semi-implicit Euler at 240 Hz and ignores the wall clock', async () => {
  const size = SIZES.pilot;
  const track = await simulateDrop(scene([0, 0, 20], size));
  assert.equal(track.hz, HZ);
  const dt = 1 / HZ;
  // Second difference over k ticks recovers g only if every step is exactly 1/240 s.
  for (const n of [100, 200, 300]) {
    const k = 20;
    const measured = (track.poses[n + k][1] - 2 * track.poses[n][1] + track.poses[n - k][1]) / (k * dt) ** 2;
    assert.ok(Math.abs(measured + G) <= 0.02, `tick ${n}: a = ${measured.toFixed(4)} m/s²`);
  }
  const first = await simulateDrop(scene([0, 0, 20], size, 33));
  const clock = { now: Date.now, perf: performance.now };
  let skew = 0;
  Date.now = () => clock.now() + (skew += 977);
  performance.now = () => clock.perf.call(performance) + (skew += 13);
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(await simulateDrop(scene([0, 0, 20], size, 33)), first, 'a jumping clock changes nothing');
  } finally {
    Date.now = clock.now;
    performance.now = clock.perf;
  }
});

test('determinism: repeated and interleaved runs are bit-identical, with no state leaking between worlds', async () => {
  const a = scene([1.5, -2, 20], SIZES.flat_plate, 71);
  const b = scene([-3, 4, 7], SIZES.needle, -33);
  const firstA = await simulateDrop(a);
  const firstB = await simulateDrop(b);
  assert.deepEqual(await simulateDrop(b), firstB);
  assert.deepEqual(await simulateDrop(a), firstA);
  const [parallelA, parallelB] = await Promise.all([simulateDrop(a), simulateDrop(b)]);
  assert.deepEqual(parallelA, firstA);
  assert.deepEqual(parallelB, firstB);
  assert.equal(JSON.stringify(firstA), JSON.stringify(await simulateDrop(a)), 'serialised track is stable');
});

test('start at rest and in contact: nothing moves, nothing sinks, and it falls asleep', async () => {
  for (const [name, size] of Object.entries(SIZES)) {
    for (const gap of [0, 1e-6, 0.001]) {
      const track = await simulateDrop(scene([0, 0, gap], size, 30));
      const label = `${name} gap=${gap}`;
      const heights = track.poses.map(pose => pose[1]);
      assert.ok(Math.max(...heights) - Math.min(...heights) <= size[2] / 2 + gap + 0.003, `${label}: bounded motion`);
      const rest = track.poses.at(-1);
      assert.ok(Math.abs(lowest(rest, size)) <= 0.002, `${label}: rest contact within 2 mm`);
      assert.ok(Math.abs(rest[1] - size[2] / 2) <= 0.003, `${label}: rests at half height`);
      assert.ok(Math.hypot(rest[0], rest[2]) < 0.002, `${label}: sideways drift under 2 mm`);
      assert.ok(track.poses.length <= 3 * HZ, `${label}: asleep within 3 s (${track.poses.length} ticks)`);
      if (gap === 0) assert.equal(track.impact_tick, 0, `${label}: starts in contact`);
      assert.ok(lowestAll(track, size) >= -0.003, `${label}: never penetrates`);
    }
  }
});

test('high speed beyond the declared limit: CCD keeps 100–200 m drops on the floor (no tunnelling)', async () => {
  // 150 m reaches 54 m/s = 22.6 cm per tick, deeper than the 20 cm floor: without CCD the box fell forever.
  for (const height of [100, 150, 200]) {
    for (const [name, size] of Object.entries({ min: SIZES.min, plate: SIZES.flat_plate, pilot: SIZES.pilot })) {
      const track = await simulateDrop(scene([0, 0, height], size));
      const label = `${name} from ${height} m`;
      assert.ok(Math.abs(track.impact_tick - impactSeconds(height) * HZ) <= 1, `${label}: impact tick`);
      assert.ok(Math.abs(lowest(track.poses.at(-1), size)) <= 0.002, `${label}: rests on the floor`);
      assert.equal(submerged(track, size), -1, `${label}: never fully under the floor`);
      assert.ok(lowestAll(track, size) >= -0.015, `${label}: transient penetration ${lowestAll(track, size).toFixed(4)} m`);
    }
  }
});

test('the 10 s simulation cap reports a clear refusal instead of a half-finished track', async () => {
  // 1000 m needs 14.3 s of fall; it is outside the 20 m contract and must fail loudly.
  await assert.rejects(simulateDrop(scene([0, 0, 1000], SIZES.pilot)), /não atingiu o repouso/);
});

test('carry example: release velocity is inherited, track is deterministic and lands at rest', async () => {
  const spec = JSON.parse(await readFile(new URL('../examples/extreme-transporte.json', import.meta.url), 'utf8'));
  const track = await simulateDrop(spec);
  assert.deepEqual(await simulateDrop(spec), track);
  assert.ok(track.release_velocity.every(Number.isFinite));
  assert.ok(Math.hypot(...track.release_velocity) < 3, 'a walked release stays well below the 20 m/s regime');
  const box = spec.objects.find(({ id }) => id === spec.physics_drop);
  const rest = track.poses.at(-1);
  assert.ok(Math.abs(rest[1] - box.scale[2] / 2) <= 0.003, 'rests flat on the floor');
  assert.ok(lowestAll(track, box.scale) >= -0.004, 'never sinks into the floor');
  const supportTop = spec.objects.find(({ id }) => id === spec.physics_carry.support).scale[2];
  assert.ok(track.poses.every(pose => pose[1] - box.scale[2] / 2 >= -0.02 || pose[1] > supportTop),
    'the box never ends inside the support block');
});
