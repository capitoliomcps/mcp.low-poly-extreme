import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);
const frames = 144;
const editFrame = 24;

function fixture() {
  return {
    name: 'reacao-do-carro', preset: 'studio', width: 480, height: 270, lighting: 'overcast',
    sky_color: '#969696', palette: { terrain: '#707070', foliage: '#707070', accent: '#707070' },
    animation: { frames, fps: 24 },
    camera: { location: [0, -16, 20], target: [0, 0, 0], lens: 32 },
    vehicle_impact_response: true,
    objects: [
      { id: 'obstaculo', kind: 'cube', color: '#dd7721', location: [0, 4, 0], scale: [2, 2, 2] },
      { id: 'carro', kind: 'car', color: '#176bd4', location: [-8, 0, 0],
        keyframes: [{ frame: frames, location: [8, 0, 0], rotation_z: 0 }] },
    ],
    pose_events: { obstaculo: [{ at: editFrame, location: [0, .55, 0], rotation_z: 0 }] },
  };
}

async function directoryFor(t) {
  const directory = await mkdtemp(join(tmpdir(), 'low-poly-vehicle-response-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function simulate(directory, name, spec) {
  const scene = join(directory, name + '.json');
  await writeFile(scene, JSON.stringify(spec));
  const { stdout } = await exec(process.execPath, [join(root, 'scripts/simulate-impacts.mjs'), scene],
    { maxBuffer: 12 * 1024 * 1024 });
  return { scene, impacts: JSON.parse(stdout) };
}

async function loadEvaluator(directory) {
  const file = join(directory, 'runtime.mjs');
  await build({
    stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: root },
    bundle: true, outfile: file, format: 'esm', platform: 'node', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  return import(pathToFileURL(file).href);
}

function carAt(view, frame) {
  view.draw(frame);
  view.scene.updateMatrixWorld(true);
  return view.scene.getObjectByName('carro').matrixWorld.toArray();
}

function distance(a, b) {
  return Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]);
}

test('vehicle response begins at the impact and changes its later course without rewriting the prefix', async t => {
  const directory = await directoryFor(t);
  const spec = fixture();
  const { impacts: reacting } = await simulate(directory, 'reacting', spec);
  const { impacts: repeated } = await simulate(directory, 'repeated', spec);
  const { impacts: directed } = await simulate(directory, 'directed', { ...spec, vehicle_impact_response: false });
  const car = reacting.vehicle_tracks?.carro;
  assert.ok(car, 'a car struck off-center must acquire a physical track');
  assert.ok(car.at > editFrame && car.at < 95, JSON.stringify(car.at));
  assert.equal(car.hz, 240);
  assert.ok(reacting.tracks.obstaculo[0].impact_at !== undefined);
  assert.deepEqual(reacting, repeated);
  assert.ok(!directed.vehicle_tracks?.carro, 'without opt-in the car remains directed');
  assert.ok(directed.tracks.obstaculo[0].impact_at !== undefined);

  const { buildScene } = await loadEvaluator(directory);
  const saved = buildScene({ ...spec, impact_poses: reacting });
  const original = buildScene({ ...spec, impact_poses: directed });
  const rehearsal = buildScene(spec);
  rehearsal.setImpactDraft(reacting);
  for (const frame of [1, car.at - .0001, 120, 30, frames, car.at, car.at + 1.75, 1, 96]) {
    assert.deepEqual(carAt(rehearsal, frame), carAt(saved, frame), 'different rehearsal at frame ' + frame);
    if (frame < car.at) assert.deepEqual(carAt(saved, frame), carAt(original, frame), 'earlier pose changed');
  }
  assert.ok(distance(carAt(saved, car.at - .0001), carAt(saved, car.at)) < .075,
    'the transition to physical motion must not visibly jump');
  assert.ok(distance(carAt(saved, 120), carAt(original, 120)) > 0.25);
  const savedLate = carAt(saved, 120);
  const originalLate = carAt(original, 120);
  assert.ok(Math.abs(savedLate[2] - originalLate[2]) > .01, 'the off-center collision changes the car heading');
  rehearsal.setImpactDraft(null);
  assert.deepEqual(carAt(rehearsal, 120), carAt(original, 120), 'discarding the rehearsal restores the original route');
});

test('a redirect before the obstruction prevents the handoff', async t => {
  const directory = await directoryFor(t);
  const spec = { ...fixture(), route_redirects: { carro: [{ at: 5, end: frames, points: [[8, -6]] }] } };
  const { impacts } = await simulate(directory, 'detour', spec);
  assert.ok(!impacts.vehicle_tracks?.carro);
  assert.equal(impacts.tracks.obstaculo[0].impact_at, undefined);
  const { buildScene } = await loadEvaluator(directory);
  const saved = buildScene({ ...spec, impact_poses: impacts });
  assert.ok(Math.abs(carAt(saved, frames)[14] - 6) < .01, 'the car reaches the redirected destination');
});

test('a car that keeps rolling after the impact stays on the floor for a long take', async t => {
  const directory = await directoryFor(t);
  const spec = { ...fixture(), animation: { frames: 1440, fps: 24 },
    pose_events: { obstaculo: [{ at: 4, location: [0, .55, 0], rotation_z: 0 }] },
    objects: [
      { id: 'obstaculo', kind: 'cone', location: [0, 4, 0] },
      { id: 'carro', kind: 'car', location: [-8, 0, 0], keyframes: [{ frame: 96, location: [24, 0, 0], rotation_z: 0 }] },
    ] };
  const { impacts } = await simulate(directory, 'long', spec);
  const heights = impacts.vehicle_tracks.carro.poses.map(pose => pose[1]);
  assert.ok(Math.min(...heights) > -.05, 'the car fell through the world: ' + Math.min(...heights));
});

test('a light traffic cone rolls with the impact without stopping the car like a wheel chock', async t => {
  const directory = await directoryFor(t);
  const spec = { ...fixture(), animation: { frames: 144, fps: 24 },
    objects: [
      { id: 'obstaculo', kind: 'cone', location: [0, 4, 0], scale: [1, 1, .65] },
      { id: 'carro', kind: 'car', variant: 'taxi', location: [-8, 0, 0] },
    ],
    ground_paths: { carro: { keyframes: [{ frame: 1, position: [-8, 0] }, { frame: 144, position: [8, 0] }] } },
    pose_events: { obstaculo: [{ at: 24, location: [0, 0, 0], rotation_z: 0 }] },
  };
  const { impacts } = await simulate(directory, 'light-cone', spec);
  const car = impacts.vehicle_tracks.carro;
  const cone = impacts.tracks.obstaculo[0];
  assert.ok(cone.impact_at >= car.at);
  assert.ok(cone.poses.at(-1)[0] > .5, 'the cone must visibly react');
  const samples = car.poses.slice(0, 3 * car.hz + 1);
  assert.equal(samples.length, 3 * car.hz + 1);
  assert.ok(samples.at(-1)[0] - samples[0][0] > 5, 'a light cone should not stop the car');
  assert.ok(samples.every(pose => Math.abs(pose[1]) < .06), 'the car should stay supported by the ground');
});

function lateralTravel(poses) {
  let travel = 0;
  for (let i = 1; i < poses.length; i++) {
    const [x, , z, qx, qy, qz, qw] = poses[i - 1];
    const [nextX, , nextZ] = poses[i];
    const forwardX = 1 - 2 * (qy * qy + qz * qz);
    const forwardZ = 2 * (qx * qz - qy * qw);
    travel += Math.abs((nextZ - z) * forwardX - (nextX - x) * forwardZ) / Math.hypot(forwardX, forwardZ);
  }
  return travel;
}

test('tyre grip limits sideslip while the wheels touch the ground', async t => {
  const directory = await directoryFor(t);
  const spec = fixture();
  spec.objects[1] = { id: 'carro', kind: 'car', variant: 'taxi', location: [-8, 0, 0] };
  spec.ground_paths = { carro: { keyframes: [{ frame: 1, position: [-8, 0] }, { frame: 144, position: [51.58, 0] }] } };
  spec.pose_events.obstaculo = [{ at: 4, location: [0, 1, 0], rotation_z: 0 }];
  const { impacts } = await simulate(directory, 'grounded-grip', spec);
  const { poses, hz } = impacts.vehicle_tracks.carro;
  const initial = Math.round(.4 * hz);
  const end = 3 * hz + 1;
  assert.ok(poses.length >= end, 'capture three seconds after contact');
  assert.ok(lateralTravel(poses.slice(0, initial + 1)) > .1, 'the impact still creates a visible sideways motion');
  assert.ok(lateralTravel(poses.slice(initial, end)) < .1,
    'once the collision subsides, the wheels should keep the car from continuing sideways');
});

test('tyre grip does not damp the sideways impulse while a car is airborne', async t => {
  const directory = await directoryFor(t);
  const spec = fixture();
  spec.objects[1] = { id: 'carro', kind: 'car', variant: 'taxi', location: [-8, 0, 1] };
  spec.ground_paths = { carro: { keyframes: [{ frame: 1, position: [-8, 0] }, { frame: 144, position: [8, 0] }] } };
  spec.pose_events.obstaculo = [{ at: 24, location: [0, .5, 0], rotation_z: 0 }];
  const { impacts } = await simulate(directory, 'airborne-grip', spec);
  const { poses, hz } = impacts.vehicle_tracks.carro;
  const airborne = poses.slice(0, Math.round(.3 * hz) + 1);
  assert.ok(airborne.every(pose => pose[1] > .6), 'the car is still above the floor');
  assert.ok(lateralTravel(airborne) > .06, 'no tyre grip is available to cancel the in-air drift');
});

function centerOfBlue(rgba, width, height) {
  let sumX = 0, sumY = 0, count = 0;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const pixel = (row * width + column) * 4;
      const red = rgba[pixel], green = rgba[pixel + 1], blue = rgba[pixel + 2];
      if (blue > 80 && blue > 1.2 * green && green > 1.15 * red) {
        sumX += column;
        sumY += row;
        count++;
      }
    }
  }
  assert.ok(count > 20, 'the blue car should be visible in the offline viewer');
  return [sumX / count, sumY / count];
}

test('the offline export viewer renders the physical car trajectory from rehearsal', async t => {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath, headless: true,
        args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
      break;
    } catch { /* use another installed Chromium */ }
  }
  if (!browser) return t.skip('Chromium indisponível');
  t.after(() => browser.close());

  const directory = await directoryFor(t);
  const spec = fixture();
  const { scene, impacts } = await simulate(directory, 'offline', spec);
  const poses = join(directory, 'impact-poses.json');
  await writeFile(poses, JSON.stringify(impacts));
  await exec(process.execPath, [join(root, 'scripts/build-preview.mjs'), '--spec', scene, '--out', directory, '--impacts', poses]);
  assert.ok(impacts.vehicle_tracks?.carro);

  const page = await browser.newPage({ offline: true, viewport: { width: spec.width, height: spec.height } });
  await page.goto(pathToFileURL(join(directory, 'scene.html')).href + '#capture');
  await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
  assert.equal(await page.evaluate(() => window.lowPolyError), undefined);

  const { buildScene } = await loadEvaluator(directory);
  const rehearsal = buildScene(spec);
  rehearsal.setImpactDraft(impacts);
  const original = buildScene(spec);
  const projection = (view, frame) => {
    carAt(view, frame);
    view.camera.updateMatrixWorld(true);
    const car = view.scene.getObjectByName('carro');
    const point = car.position.clone().set(0, .8, 0).applyMatrix4(car.matrixWorld).project(view.camera);
    return [(point.x + 1) * spec.width / 2, (1 - point.y) * spec.height / 2];
  };
  const separation = (first, second) => Math.hypot(first[0] - second[0], first[1] - second[1]);
  for (const frame of [30, 120]) {
    const pixels = await page.evaluate(frame => {
      window.lowPolyDrawFrame(frame);
      const source = document.querySelector('#viewport');
      const copy = document.createElement('canvas');
      copy.width = source.width;
      copy.height = source.height;
      const ctx = copy.getContext('2d');
      ctx.drawImage(source, 0, 0);
      return Array.from(ctx.getImageData(0, 0, copy.width, copy.height).data);
    }, frame);
    const center = centerOfBlue(pixels, spec.width, spec.height);
    const expected = projection(rehearsal, frame);
    assert.ok(separation(center, expected) < 12, JSON.stringify({ frame, center, expected }));
    if (frame === 120) assert.ok(separation(center, projection(original, frame)) > 20,
      'the offline viewer must render the car that reacted to the impact');
  }
});
