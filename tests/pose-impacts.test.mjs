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
const turn = { at: 24, location: [0, 0, 0], rotation_z: 0 };
const clear = { at: 42, location: [0, 3.5, 0], rotation_z: 0 };

function fixture(events = []) {
  return {
    name: 'cone-com-impacto', preset: 'studio', width: 480, height: 270, lighting: 'overcast',
    palette: { terrain: '#707070', foliage: '#707070', accent: '#707070' },
    animation: { frames: 144, fps: 24 },
    camera: { location: [0, -16, 18], target: [1, 0, 0], lens: 35 },
    objects: [
      { id: 'cone', kind: 'cone', color: '#ff6700', location: [0, -3.5, 0] },
      { id: 'carro', kind: 'car', color: '#1879b1', location: [-8, 0, 0],
        keyframes: [{ frame: 144, location: [8, 0, 0], rotation_z: 0 }] },
    ],
    ...(events.length ? { pose_events: { cone: events } } : {}),
  };
}

async function directoryFor(t) {
  const directory = await mkdtemp(join(tmpdir(), 'low-poly-pose-impacts-'));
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

async function loadEngine(directory) {
  const file = join(directory, 'runtime.mjs');
  await build({
    stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: root },
    bundle: true, outfile: file, format: 'esm', platform: 'node', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  return import(pathToFileURL(file).href);
}

function state(view, frame, id = 'cone') {
  view.draw(frame);
  view.scene.updateMatrixWorld(true);
  return view.scene.getObjectByName(id).matrixWorld.toArray();
}

function positionDelta(a, b) {
  return Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]);
}

test('the edited cone reacts only when it remains in the route and the solver is repeatable', async t => {
  const directory = await directoryFor(t);
  const { impacts: first } = await simulate(directory, 'road', fixture([turn]));
  const { impacts: repeat } = await simulate(directory, 'repeat', fixture([turn]));
  const { impacts: removed } = await simulate(directory, 'off-road-before-impact', fixture([turn, clear]));
  assert.equal(first.hz, 240);
  assert.deepEqual(first, repeat);
  const [hit] = first.tracks.cone;
  assert.equal(hit.at, turn.at);
  assert.ok(hit.impact_at > clear.at && hit.impact_at < 90, JSON.stringify(hit.impact_at));
  const displacements = hit.poses.map(pose => Math.hypot(pose[0] - hit.poses[0][0], pose[2] - hit.poses[0][2]));
  assert.ok(Math.max(...displacements) > 0.3, 'the car must push the cone, instead of only reporting overlap');

  const { buildScene } = await loadEngine(directory);
  assert.ok(!removed.tracks.cone?.some(track => track.impact_at !== undefined));
  const noImpact = buildScene({ ...fixture([turn, clear]), impact_poses: removed });
  assert.ok(positionDelta(state(noImpact, 42), state(noImpact, 120)) < 0.05,
    'the cone moved out of the route stays put instead of replaying the cancelled impact');
  assert.ok(Math.abs(state(noImpact, 120)[14] + 3.5) < 0.05);
});

test('boxes, spheres and cylinders receive an impulse from the same directed car', async t => {
  const directory = await directoryFor(t);
  for (const kind of ['cube', 'sphere', 'cylinder']) {
    const spec = fixture([turn]);
    spec.objects.find(object => object.id === 'cone').kind = kind;
    const { impacts } = await simulate(directory, kind, spec);
    const [track] = impacts.tracks.cone;
    assert.equal(track.car_id, 'carro', kind);
    assert.ok(Math.abs(track.poses.at(-1)[0] - track.poses[0][0]) > 0.3, kind);
  }
});

test('a fast directed car does not cross a narrow cone without an impact', async t => {
  const directory = await directoryFor(t);
  const spec = fixture([{ ...turn, at: 2 }]);
  spec.animation.frames = 72;
  spec.objects[0].scale = [.25, .25, .6];
  spec.objects[1].keyframes[0] = { frame: 19, location: [9, 0, 0], rotation_z: 0 };
  const { impacts } = await simulate(directory, 'fast', spec);
  const [track] = impacts.tracks.cone;
  // 17 m in 0.75 s, roughly 82 km/h and 0.94 m per rendered frame.
  assert.ok(track.impact_at > 2 && track.impact_at < 11, JSON.stringify(track.impact_at));
  assert.ok(track.poses.some(([x]) => x > 0.3));
});

test('rehearsal and saved physics share the same prefix, results and seek behavior', async t => {
  const directory = await directoryFor(t);
  const { impacts } = await simulate(directory, 'pose', fixture([turn]));
  const { buildScene } = await loadEngine(directory);
  const original = buildScene(fixture());
  const rehearsal = buildScene(fixture());
  const saved = buildScene({ ...fixture([turn]), impact_poses: impacts });
  rehearsal.setPoseDraft('cone', { frame: turn.at, location: turn.location, rotation_z: turn.rotation_z });
  rehearsal.setImpactDraft(impacts);
  const hit = impacts.tracks.cone[0].impact_at;

  for (const frame of [120, 1, turn.at - 0.0001, turn.at, hit - .25, hit + 2.5, 144, 24.5, 20, hit + 9]) {
    assert.deepEqual(state(rehearsal, frame), state(saved, frame), 'frame ' + frame);
    assert.deepEqual(state(saved, frame, 'carro'), state(original, frame, 'carro'));
    if (frame < turn.at) assert.deepEqual(state(saved, frame), state(original, frame));
  }
  assert.ok(positionDelta(state(saved, turn.at), state(saved, 120)) > 0.3);
  rehearsal.setPoseDraft('cone', null);
  rehearsal.setImpactDraft(null);
  assert.deepEqual(state(rehearsal, 120), state(original, 120));
});

test('a paused redirect keeps the incoming pose and speed and recomputes the cone encounter', async t => {
  const directory = await directoryFor(t);
  const original = fixture([turn]);
  const at = 27.5;
  const redirected = { ...original, route_redirects: {
    carro: [{ at, end: 144, points: [[-4, 4.5], [8, 4.5]] }],
  } };
  const { impacts: oldImpacts } = await simulate(directory, 'old-route', original);
  const { impacts } = await simulate(directory, 'new-route', redirected);
  assert.ok(oldImpacts.tracks.cone[0].impact_at);
  assert.equal(impacts.tracks.cone[0].impact_at, undefined);
  const { buildScene } = await loadEngine(directory);
  const old = buildScene({ ...original, impact_poses: oldImpacts });
  const next = buildScene({ ...redirected, impact_poses: impacts });
  for (const frame of [at, 1, 24, at - 1e-4, 14]) {
    assert.deepEqual(state(next, frame, 'carro'), state(old, frame, 'carro'));
    assert.deepEqual(state(next, frame), state(old, frame));
  }
  const entry = state(next, at, 'carro');
  const before = state(next, at - 1e-4, 'carro');
  const after = state(next, at + 1e-4, 'carro');
  assert.ok(Math.abs(positionDelta(entry, before) - positionDelta(after, entry)) < 1e-8);
  assert.ok(positionDelta(state(next, 144), state(next, 25)) < .005, 'the avoided cone stays where it was placed');
  const finish = state(next, 144, 'carro');
  assert.ok(Math.abs(finish[12] - 8) < 1e-7 && Math.abs(finish[14] + 4.5) < 1e-7);

  const late = { ...original, route_redirects: {
    carro: [{ at: 65, end: 144, points: [[4, -4], [10, -4]] }],
  } };
  const { impacts: lateImpacts } = await simulate(directory, 'after-impact', late);
  const initialTrack = oldImpacts.tracks.cone[0];
  const recalculated = lateImpacts.tracks.cone[0];
  assert.equal(recalculated.impact_at, initialTrack.impact_at, 'an impact before the edit remains in the take');
  const editSample = (65 - initialTrack.at) * 240 / original.animation.fps;
  assert.deepEqual(recalculated.poses.slice(0, editSample + 1), initialTrack.poses.slice(0, editSample + 1));
});

function centerOfOrange(rgba, width, height) {
  let x = 0, y = 0, count = 0;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const pixel = (row * width + column) * 4;
      const red = rgba[pixel], green = rgba[pixel + 1], blue = rgba[pixel + 2];
      if (red > 95 && red > 1.35 * green && green > 1.15 * blue) {
        x += column;
        y += row;
        count++;
      }
    }
  }
  assert.ok(count > 10, 'the orange cone must be visible in the offline export view');
  return [x / count, y / count];
}

test('the offline export viewer uses the impact poses from rehearsal', async t => {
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
  const spec = fixture([turn]);
  const { scene, impacts } = await simulate(directory, 'offline', spec);
  const poses = join(directory, 'impact-poses.json');
  await writeFile(poses, JSON.stringify(impacts));
  await exec(process.execPath, [join(root, 'scripts/build-preview.mjs'), '--spec', scene, '--out', directory, '--impacts', poses]);

  const page = await browser.newPage({ offline: true, viewport: { width: spec.width, height: spec.height } });
  await page.goto(pathToFileURL(join(directory, 'scene.html')).href + '#capture');
  await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
  assert.equal(await page.evaluate(() => window.lowPolyError), undefined);

  const { buildScene } = await loadEngine(directory);
  const rehearsal = buildScene(fixture());
  rehearsal.setPoseDraft('cone', { at: turn.at, location: turn.location, rotation_z: turn.rotation_z });
  rehearsal.setImpactDraft(impacts);
  const centers = [];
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
    const center = centerOfOrange(pixels, spec.width, spec.height);
    centers.push(center);
    state(rehearsal, frame);
    rehearsal.camera.updateMatrixWorld(true);
    const cone = rehearsal.scene.getObjectByName('cone');
    const projected = cone.position.clone().set(0, 0.30, 0).applyMatrix4(cone.matrixWorld).project(rehearsal.camera);
    const expected = [(projected.x + 1) * spec.width / 2, (1 - projected.y) * spec.height / 2];
    assert.ok(Math.hypot(center[0] - expected[0], center[1] - expected[1]) < 9, JSON.stringify({ frame, center, expected }));
  }
  assert.ok(Math.hypot(centers[1][0] - centers[0][0], centers[1][1] - centers[0][1]) > 6);
});
