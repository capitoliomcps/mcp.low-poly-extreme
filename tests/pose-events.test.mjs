import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);
const coneOnRoad = { at: 9, location: [0, 0, 0], rotation_z: 30 };
const coneOffRoad = { at: 16, location: [0, 3, 0], rotation_z: 75 };

function fixture(events = []) {
  return {
    name: 'cone-savepoint', preset: 'studio', width: 320, height: 180, lighting: 'overcast',
    animation: { frames: 24, fps: 24 },
    palette: { terrain: '#707070', foliage: '#707070', accent: '#707070' },
    camera: { location: [0, -13, 13], target: [0, 0, 0], lens: 38 },
    objects: [
      { id: 'cone', kind: 'cone', color: '#ff6700', location: [0, -3, 0], scale: [1.35, 1.35, 1.35] },
      { id: 'carro', kind: 'car', color: '#1879b1', location: [-11, 0, 0],
        keyframes: [{ frame: 24, location: [11, 0, 0], rotation_z: 0 }] },
    ],
    ...(events.length ? { pose_events: { cone: events } } : {}),
  };
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'low-poly-pose-events-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function loadEngine(t) {
  const file = join(await temporaryDirectory(t), 'engine.mjs');
  await build({
    stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: root },
    bundle: true, outfile: file, format: 'esm', platform: 'node', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  return import(pathToFileURL(file).href);
}

function sceneState(view, frame) {
  view.draw(frame);
  view.scene.updateMatrixWorld(true);
  return {
    cone: view.scene.getObjectByName('cone').matrixWorld.toArray(),
    car: view.scene.getObjectByName('carro').matrixWorld.toArray(),
    camera: view.camera.position.toArray(),
  };
}

test('two cone edits persist until superseded and produce the same preview and saved state', async t => {
  const { buildScene } = await loadEngine(t);
  const original = buildScene(fixture());
  const first = buildScene(fixture([coneOnRoad]));
  const saved = buildScene(fixture([coneOnRoad, coneOffRoad]));
  const draft = buildScene(fixture([coneOnRoad]));
  const { at: frame, location, rotation_z } = coneOffRoad;
  assert.equal(draft.setPoseDraft('cone', { frame, location, rotation_z }), true);
  for (const frame of [24, 8.999999, 9, 19, 15.999999, 16, 1, 15]) {
    const state = sceneState(saved, frame);
    const parent = sceneState(original, frame);
    assert.deepEqual(sceneState(draft, frame), state, 'preview must match the saved scene, even when seeking back');
    assert.deepEqual(state.car, parent.car);
    assert.deepEqual(state.camera, parent.camera);
    if (frame < coneOnRoad.at) assert.deepEqual(state, parent);
    else if (frame < coneOffRoad.at) assert.deepEqual(state, sceneState(first, frame));
    const expected = frame < 9 ? { location: [0, -3, 0], rotation_z: 0 } : frame < 16 ? coneOnRoad : coneOffRoad;
    assert.deepEqual(saved.getPosePosition('cone', frame), { location: expected.location, rotation_z: expected.rotation_z });
    const node = saved.scene.getObjectByName('cone');
    assert.ok(node.position.distanceTo(new node.position.constructor(0, 0, -expected.location[1])) < 1e-10);
    assert.ok(Math.abs(node.rotation.y - expected.rotation_z * Math.PI / 180) < 1e-10);
  }
  assert.equal(draft.setPoseDraft('cone', null), true);
  assert.deepEqual(sceneState(draft, 24), sceneState(first, 24));
});

test('an edit during a 0× hold affects the frozen source instant without leaking to the preceding frame', async t => {
  const { buildScene } = await loadEngine(t);
  const spec = fixture([coneOnRoad]);
  spec.animation.speed_windows = [{ start: 8 / 24, end: 15 / 24, rate: 0 }];
  const published = buildScene(spec);
  const clean = buildScene({ ...spec, pose_events: {} });
  assert.equal(clean.setPoseDraft('cone', { frame: 12, location: coneOnRoad.location, rotation_z: coneOnRoad.rotation_z }), true);
  for (const frame of [16, 8.999999, 13.5, 9, 24, 12]) {
    assert.deepEqual(sceneState(clean, frame), sceneState(published, frame));
    assert.equal(published.getPosePosition('cone', frame).location[1], frame < 9 ? -3 : 0);
  }
});

async function saveSpec(directory, name, spec) {
  const file = join(directory, name + '.json');
  await writeFile(file, JSON.stringify(spec));
  return file;
}

test('contact audit recomputes when the cone enters and leaves the path', async t => {
  const directory = await temporaryDirectory(t);
  const specs = await Promise.all([
    saveSpec(directory, 'before', fixture()),
    saveSpec(directory, 'edited', fixture([coneOnRoad, coneOffRoad])),
    saveSpec(directory, 'still-car', {
      ...fixture([coneOnRoad, coneOffRoad]),
      objects: [fixture().objects[0], { ...fixture().objects[1], location: [0, 0, 0], keyframes: [] }],
    }),
  ]);
  const reports = await Promise.all(specs.map(file =>
    exec(process.execPath, [join(root, 'scripts/check-contacts.mjs'), '--spec', file]).then(({ stdout }) => JSON.parse(stdout))));
  assert.deepEqual(reports[0].contacts, []);
  for (const report of reports.slice(1)) {
    assert.equal(report.contacts.length, 1);
    const [{ a, b, start_frame: start, end_frame: end }] = report.contacts;
    assert.deepEqual(new Set([a, b]), new Set(['cone', 'carro']));
    assert.ok(start >= coneOnRoad.at && end < coneOffRoad.at);
    assert.ok(start <= 12 && end >= 12, 'the cone intersects the car at the authored crossing');
  }
});

function orangeCenter(rgb, width, height) {
  let sumX = 0, sumY = 0, count = 0;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const pixel = (row * width + column) * 3;
      const red = rgb[pixel], green = rgb[pixel + 1], blue = rgb[pixel + 2];
      if (red > 90 && red > 1.35 * green && green > 1.15 * blue) {
        sumX += column;
        sumY += row;
        count++;
      }
    }
  }
  assert.ok(count > 12, 'an orange cone must be visible in the decoded MP4 frame');
  return [sumX / count, sumY / count];
}

test('the offline MP4 shows the cone at both saved poses through the last frame', async t => {
  const ffmpeg = process.env.LOW_POLY_FFMPEG || 'ffmpeg';
  try {
    await exec(ffmpeg, ['-version']);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg indisponível');
    throw error;
  }
  const directory = await temporaryDirectory(t);
  const spec = fixture([coneOnRoad, coneOffRoad]);
  const input = await saveSpec(directory, 'scene', spec);
  const viewer = join(directory, 'scene.html');
  await exec(process.execPath, [join(root, 'scripts/build-preview.mjs'), '--spec', input, '--out', directory, '--no-impacts']);
  try {
    await exec(process.execPath, [join(root, 'scripts/render.mjs'), '--input', viewer, '--out', directory, '--video']);
  } catch (error) {
    if (/Chromium indisponível|Executable doesn't exist/.test(error.stderr)) return t.skip('Chromium indisponível');
    throw error;
  }

  const { buildScene } = await loadEngine(t);
  const monitor = buildScene(spec);
  const samples = [1, 8, 9, 15, 16, 24];
  const { stdout: pixels } = await exec(ffmpeg, [
    '-nostdin', '-v', 'error', '-i', join(directory, 'scene.mp4'),
    '-vf', 'select=' + samples.map(frame => 'eq(n\\,' + (frame - 1) + ')').join('+'),
    '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer', maxBuffer: 2_000_000 });
  const frameBytes = spec.width * spec.height * 3;
  assert.equal(pixels.length, samples.length * frameBytes);
  const centers = samples.map((frame, index) => {
    const center = orangeCenter(pixels.subarray(index * frameBytes, (index + 1) * frameBytes), spec.width, spec.height);
    monitor.draw(frame);
    monitor.camera.updateMatrixWorld(true);
    const point = monitor.scene.getObjectByName('cone').position.clone();
    point.y += .30;
    point.project(monitor.camera);
    const expected = [(point.x + 1) * spec.width / 2, (1 - point.y) * spec.height / 2];
    assert.ok(Math.hypot(center[0] - expected[0], center[1] - expected[1]) < 6,
      'cone follows the monitor projection at frame ' + frame);
    return center;
  });
  const separation = (a, b) => Math.hypot(centers[a][0] - centers[b][0], centers[a][1] - centers[b][1]);
  assert.ok(separation(0, 1) < 3 && separation(2, 3) < 3 && separation(4, 5) < 3, 'all three poses stay in place');
  assert.ok(separation(1, 2) > 15 && separation(3, 4) > 15, 'both edits move the cone in the video');
});
