import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  attentionAt, avoidObstacles, composeExposure, createExposure, focusAt, focusDepth, lensForGate,
  motionAt, motionHit, progressAt, segmentHit, shutterTimes,
} from '../web/optics-prototype.js';

const near = (actual, expected, tolerance = 1e-9) => assert.ok(
  [actual].flat().every((x, i) => Math.abs(x - [expected].flat()[i]) <= tolerance), `${actual} ≠ ${expected}`);
const wall = { id: 'parede', center: [0, 0, 1.5], size: [.001, 4, 3] };

// Independent of the module's collision code: dense samples against the box in its own axes.
function clearance(keys, { center, size, rotation_z = 0 }, steps = 20000) {
  const angle = rotation_z * Math.PI / 180, first = keys[0].t, last = keys.at(-1).t;
  let least = Infinity;
  for (let i = 0; i <= steps; i++) {
    const { p } = motionAt(keys, first + (last - first) * i / steps);
    const [x, y, z] = p.map((value, axis) => value - center[axis]);
    const local = [x * Math.cos(angle) + y * Math.sin(angle), y * Math.cos(angle) - x * Math.sin(angle), z];
    least = Math.min(least, Math.max(...local.map((value, axis) => Math.abs(value) - size[axis] / 2)));
  }
  return least;
}

test('motion passes the marks with their velocity, without a jump or an overshoot', () => {
  const keys = [{ t: 0, p: [0, 0, 1] }, { t: 1, p: [1, 0, 1], v: [2, .5, 0] }, { t: 3, p: [5, 2, 1] }];
  near(motionAt(keys, 1).p, [1, 0, 1]);
  near(motionAt(keys, 1).v, [2, .5, 0]);
  near(motionAt(keys, 0).v, [0, 0, 0]);
  const h = 1e-6;
  for (const side of [-h, h]) near(motionAt(keys, 1 + side).v, [2, .5, 0], 1e-4);
  for (const t of [.3, .8, 1.7, 2.9]) {
    const [a, b] = [motionAt(keys, t - h).p, motionAt(keys, t + h).p];
    near(motionAt(keys, t).v, a.map((x, i) => (b[i] - x) / (2 * h)), 1e-6);
  }
  assert.deepEqual(motionAt(keys, 9), { p: [5, 2, 1], v: [0, 0, 0] });

  const automatic = [{ t: 0, p: [0] }, { t: 1, p: [1] }, { t: 1.2, p: [4] }, { t: 2, p: [4] }, { t: 3, p: [0] }];
  let before = 0;
  for (let t = 0; t <= 2; t += .01) {
    const [x] = motionAt(automatic, t).p;
    assert.ok(x >= before - 1e-12 && x <= 4 + 1e-12);
    before = x;
  }
  assert.ok(motionAt(automatic, 1).v[0] > 0);
  near(motionAt(automatic, 1.6).p, 4);
  assert.throws(() => motionAt([{ t: 1, p: [0] }, { t: 1, p: [1] }], 1), /crescentes/);
  assert.throws(() => motionAt([{ t: 0, p: [NaN] }], 0), /Marca/);
});

test('focus from 3 to 9 metres is linear in dioptres and independent of the pan', () => {
  assert.equal(focusAt(3, 9, 0), 3);
  assert.equal(focusAt(3, 9, 1), 9);
  near(focusAt(3, 9, .5), 4.5);
  near(1 / focusAt(3, 9, .25), .75 / 3 + .25 / 9);
  near(focusAt(9, 3, .5), 4.5);
  near(focusAt(3, Infinity, .5), 6);
  assert.throws(() => focusAt(0, 9, .5), /foco/);

  const eye = [1, 1, 1], from = [4, 1, 1], to = [1, 10, 1];
  near(attentionAt(eye, from, to, 0, 1).direction, [1, 0, 0]);
  near(attentionAt(eye, from, to, 0, 1).focus, 9);
  near(attentionAt(eye, from, to, 1, 0).target, to);
  near(attentionAt(eye, from, to, 1, 0).focus, 3);
  near(attentionAt(eye, from, to, .5).focus, 4.5);
  const offAxis = attentionAt(eye, from, to, .5, 1);
  near(offAxis.focus, 9);
  near(focusDepth(eye, offAxis.target, to), 9 * Math.SQRT1_2);
  assert.equal(progressAt(1, 2, 4), 0);
  assert.equal(progressAt(3, 2, 4), .5);
  assert.equal(progressAt(5, 2, 4), 1);
  assert.equal(progressAt(2, 2, 2), 1);
});

test('the pan takes the short way at an even angular speed and keeps the horizon', () => {
  const at = degrees => [Math.cos(degrees * Math.PI / 180) * 5, Math.sin(degrees * Math.PI / 180) * 5, 0];
  for (let i = 0; i <= 10; i++) {
    near(attentionAt([0, 0, 0], at(170), at(-150), i / 10).target, at(170 + 4 * i));
  }
  const raised = p => [p[0], p[1], 5];
  for (let u = 0; u <= 1; u += .1) {
    near(attentionAt([0, 0, 0], raised(at(0)), raised(at(175)), u).direction[2], Math.SQRT1_2);
  }
});

test('focusDepth matches the depth BokehPass sees through a Three.js camera', () => {
  const eye = [2, -7, 1.6], target = [0, 1, 1], subject = [3, 2, .5];
  const three = ([x, y, z]) => new THREE.Vector3(x, z, -y);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(three(eye));
  camera.lookAt(three(target));
  camera.updateMatrixWorld();
  near(focusDepth(eye, target, subject), -three(subject).applyMatrix4(camera.matrixWorldInverse).z);
  assert.ok(focusDepth(eye, target, [2, -20, 1]) < 0);
});

test('lensForGate gives Three.js the field of view of the real lens in each format', () => {
  const angles = (aspect, options) => {
    const camera = new THREE.PerspectiveCamera(50, aspect);
    camera.filmGauge = options.filmGauge ?? 35;
    camera.setFocalLength(lensForGate(32, aspect, options));
    const vertical = Math.tan(camera.fov * Math.PI / 360);
    return [vertical * aspect, vertical];
  };
  for (const filmGauge of [35, 36]) for (const aspect of [16 / 9, 1, 9 / 16]) {
    near(angles(aspect, { fit: 'horizontal', filmGauge })[0], 18 / 32);
    near(angles(aspect, { fit: 'vertical', filmGauge })[1], 12 / 32);
    near(Math.max(...angles(aspect, { filmGauge })), 18 / 32);
  }
  assert.throws(() => lensForGate(32, 1, { fit: 'x' }), /Ajuste/);
});

test('a wall thinner than any frame step is caught on straight, curved and turned paths', () => {
  const fast = [{ t: 0, p: [-50, 0, 1] }, { t: .02, p: [50, 0, 1] }];
  const hit = motionHit(fast, [wall], 0);
  assert.equal(hit.obstacle, wall);
  near(hit.t, .01, 1e-6);
  assert.ok(motionHit(fast, [{ ...wall, size: [0, 4, 3] }], 0));
  assert.ok(motionHit(fast, [{ ...wall, rotation_z: 30 }], 0));
  assert.equal(motionHit(fast.map(k => ({ ...k, p: [k.p[0], 2.2, 1] })), [wall], .1), null);
  assert.ok(motionHit(fast.map(k => ({ ...k, p: [k.p[0], 2.2, 1] })), [wall], .25));
  assert.equal(motionHit(fast.map(k => ({ ...k, p: [k.p[0], 0, 4] })), [wall]), null);

  // Both marks are on the same side: only the curve goes through and comes back.
  const bulge = [{ t: 0, p: [-.1, -1, 1], v: [2, 0, 0] }, { t: 1, p: [-.1, 1, 1], v: [-2, 0, 0] }];
  assert.equal(segmentHit(bulge[0].p, bulge[1].p, [wall]), null);
  assert.ok(motionHit(bulge, [wall], 0));
  assert.equal(segmentHit([-2, 0, 1], [2, 0, 1], [wall]).u.toFixed(3), '0.500');
});

test('avoidObstacles goes round walls and keeps the marks, the times and the camera radius', () => {
  const keys = [{ t: 0, p: [-3, 0, 1] }, { t: 2, p: [3, .5, 2] }, { t: 3, p: [4, 3, 2] }];
  for (const rotation_z of [0, 25, -70]) {
    const turned = { ...wall, rotation_z };
    assert.ok(motionHit(keys, [turned]));
    const safe = avoidObstacles(keys, [turned]);
    assert.ok(safe.length > keys.length);
    assert.equal(motionHit(safe, [turned]), null);
    assert.ok(clearance(safe, turned) >= .25 - 1e-4, `${clearance(safe, turned)}`);
    for (const { t, p } of keys) near(motionAt(safe, t).p, p);
  }
  const bulge = [{ t: 0, p: [-.5, -1, 1], v: [6, 0, 0] }, { t: 1, p: [-.5, 1, 1], v: [-6, 0, 0] }];
  const eased = avoidObstacles(bulge, [wall]);
  assert.equal(eased.length, 2);
  assert.ok(clearance(eased, wall) >= .25 - 1e-4);

  const free = [{ t: 0, p: [-3, 5, 1] }, { t: 1, p: [3, 5, 1] }];
  for (const t of [0, .4, 1]) assert.deepEqual(motionAt(avoidObstacles(free, [wall]), t), motionAt(free, t));
  assert.throws(() => avoidObstacles([{ t: 0, p: [0, 0, 1] }, keys[1]], [wall]), /dentro do obstáculo parede/);
  const cell = [[-1, 0, .1, 2.2], [1, 0, .1, 2.2], [0, -1, 2.2, .1], [0, 1, 2.2, .1]]
    .map(([x, y, w, d]) => ({ center: [x, y, 1], size: [w, d, 3] }));
  assert.throws(() => avoidObstacles([{ t: 0, p: [0, 0, 1] }, { t: 1, p: [4, 0, 1] }], cell), /Sem contorno/);
});

test('random sets of obstacles never let a routed camera through', () => {
  let seed = 7, routed = 0;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let run = 0; run < 60; run++) {
    const obstacles = Array.from({ length: 6 }, () => ({
      center: [random() * 8 - 4, random() * 8 - 4, 1.5], size: [.02 + random(), .5 + random() * 3, 3],
      rotation_z: random() * 180,
    }));
    const keys = [-6, 0, 6].map((x, i) => ({ t: i * 2, p: [x, random() * 8 - 4, 1 + random()] }));
    let safe;
    try { safe = avoidObstacles(keys, obstacles, .2); } catch (error) {
      assert.match(error.message, /dentro do|Sem contorno/);
      continue;
    }
    routed++;
    for (const obstacle of obstacles) assert.ok(clearance(safe, obstacle, 2000) >= .2 - 1e-4);
  }
  assert.ok(routed > 20, `${routed}`);
});

test('the shutter is centred on the frame and trimmed at the cuts without repeated instants', () => {
  near(shutterTimes(1, 24, 180, 4, 0, 6), [-3, -1, 1, 3].map(k => 1 + k / 384));
  const span = 1 / 48;
  for (const [t, open, close] of [[0, 0, span / 2], [6, 6 - span / 2, 6], [.005, 0, .005 + span / 2]]) {
    const times = shutterTimes(t, 24, 180, 8, 0, 6);
    assert.equal(new Set(times).size, 8);
    assert.ok(times.every(x => x > open && x < close));
    near(times.reduce((sum, x) => sum + x) / 8, (open + close) / 2);
    near(times[1] - times[0], (close - open) / 8);
  }
  assert.deepEqual(shutterTimes(2, 24, 0, 8, 0, 6), [2]);
  assert.deepEqual(shutterTimes(0, 24, 180, 1, 0, 6), [0]);
  assert.deepEqual(shutterTimes(7, 24, 180, 1, 0, 6), [6]);
  assert.throws(() => shutterTimes(1, 24, 400, 8, 0, 6), /Obturador/);
  assert.throws(() => shutterTimes(1, 24, 180, 0, 0, 6), /Amostragem/);
});

test('exposure averages light, not sRGB codes, and leaves still pixels alone', () => {
  const opaque = v => Uint8ClampedArray.of(v, v, v, 255);
  assert.deepEqual([...composeExposure([opaque(0), opaque(255)])], [188, 188, 188, 255]);
  const ramp = Uint8ClampedArray.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : i >> 2);
  assert.deepEqual(composeExposure(Array(64).fill(ramp)), ramp);

  // Transparent pixels carry no colour: red half the time is red at half coverage.
  const red = Uint8ClampedArray.of(255, 0, 0, 255), empty = Uint8ClampedArray.of(0, 255, 0, 0);
  assert.deepEqual([...composeExposure([red, empty])], [255, 0, 0, 128]);
  assert.deepEqual([...composeExposure([empty])], [0, 0, 0, 0]);

  const image = { width: 1, height: 1, data: opaque(0) }, exposure = createExposure(4);
  exposure.add(image);
  image.data.fill(255);
  exposure.add(image);
  assert.equal(exposure.resolve(image), image);
  assert.deepEqual([...image.data], [188, 188, 188, 255]);
  assert.throws(() => createExposure(4).resolve(), /sem subquadros/);
  assert.throws(() => composeExposure([red, ramp]), /Subquadro/);
});

test('motion, shutter and exposure together leave an even streak', () => {
  const keys = [{ t: 0, p: [0], v: [24 * 16] }, { t: 1, p: [24 * 16], v: [24 * 16] }];
  const frames = shutterTimes(.5, 24, 180, 8, 0, 1).map(t => {
    const frame = new Uint8ClampedArray(384 * 4).map((_, i) => i % 4 === 3 ? 255 : 0);
    frame.fill(255, Math.floor(motionAt(keys, t).p[0]) * 4, Math.floor(motionAt(keys, t).p[0]) * 4 + 4);
    return frame;
  });
  const lit = [...composeExposure(frames)].filter((x, i) => i % 4 === 0 && x);
  assert.deepEqual(lit, Array(8).fill(99)); // 1/8 of the light, sRGB encoded
});
