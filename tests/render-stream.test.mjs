import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const renderScript = join(root, 'scripts/render.mjs');
const buildScript = join(root, 'scripts/build-preview.mjs');

const spec = {
  preset: 'urban_street',
  lighting: 'golden_hour',
  width: 320,
  height: 180,
  animation: { frames: 12, fps: 24 },
  camera: { location: [0, -7.5, 2.6], target: [0, 0, 0.8], lens: 35 },
  objects: [
    {
      id: 'carro',
      kind: 'car',
      color: '#e63946',
      location: [-3, 0, 0],
      keyframes: [{ frame: 12, location: [3, 0, 0], rotation_z: 15 }],
    },
    { id: 'cone', kind: 'cone', color: '#ff7b00', location: [1.5, -1.2, 0] },
  ],
};

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function decodeVideo(ffmpeg, mp4Path) {
  const { stdout } = await exec(
    ffmpeg,
    ['-nostdin', '-v', 'error', '-i', mp4Path, '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { encoding: 'buffer', maxBuffer: 16_000_000 },
  );
  return stdout;
}

async function decodeImage(ffmpeg, pngPath) {
  const { stdout } = await exec(
    ffmpeg,
    ['-nostdin', '-v', 'error', '-i', pngPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { encoding: 'buffer', maxBuffer: 4_000_000 },
  );
  return stdout;
}

async function setupViewer(t) {
  const ffmpeg = process.env.LOW_POLY_FFMPEG || 'ffmpeg';
  try {
    await exec(ffmpeg, ['-version']);
  } catch (error) {
    if (error.code === 'ENOENT') {
      t.skip('FFmpeg indisponível');
      return null;
    }
    throw error;
  }
  const base = await mkdtemp(join(tmpdir(), 'low-poly-render-stream-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const specPath = join(base, 'scene.json');
  const buildDir = join(base, 'build');
  await writeFile(specPath, JSON.stringify(spec));
  await exec(process.execPath, [buildScript, '--spec', specPath, '--out', buildDir, '--no-impacts']);
  return { ffmpeg, base, viewer: join(buildDir, 'scene.html') };
}

async function runRender(t, args, env = process.env) {
  try {
    return await exec(process.execPath, [renderScript, ...args], { env });
  } catch (error) {
    if (/Chromium indisponível|Executable doesn't exist/.test(error.stderr || '')) {
      t.skip('Chromium indisponível');
      return null;
    }
    throw error;
  }
}

test('stream and disk transports match decoded FFmpeg hashes, preview and inspection in color and clay', async (t) => {
  const env = await setupViewer(t);
  if (!env) return;
  const { ffmpeg, base, viewer } = env;
  const expectedBytes = spec.animation.frames * spec.width * spec.height * 3;
  const modeHashes = {};

  for (const mode of ['color', 'clay']) {
    const outStream = join(base, `out-${mode}-stream`);
    const outDisk = join(base, `out-${mode}-disk`);

    const streamRun = await runRender(t, ['--input', viewer, '--out', outStream, '--video', '--mode', mode, '--transport', 'stream']);
    if (!streamRun) return;
    const diskRun = await runRender(t, ['--input', viewer, '--out', outDisk, '--video', '--mode', mode, '--transport', 'disk']);
    if (!diskRun) return;

    const [streamFiles, diskFiles] = await Promise.all([readdir(outStream), readdir(outDisk)]);
    assert.deepEqual(streamFiles.sort(), ['inspection.json', 'preview.png', 'scene.mp4']);
    assert.deepEqual(diskFiles.sort(), ['inspection.json', 'preview.png', 'scene.mp4']);

    const [streamRaw, diskRaw] = await Promise.all([
      decodeVideo(ffmpeg, join(outStream, 'scene.mp4')),
      decodeVideo(ffmpeg, join(outDisk, 'scene.mp4')),
    ]);
    assert.equal(streamRaw.length, expectedBytes, `${mode} stream decoded frame byte count`);
    assert.equal(diskRaw.length, expectedBytes, `${mode} disk decoded frame byte count`);

    const streamHash = sha256(streamRaw);
    const diskHash = sha256(diskRaw);
    assert.equal(streamHash, diskHash, `${mode} decoded FFmpeg hash must match between stream and disk`);
    modeHashes[mode] = streamHash;

    const [streamPreview, diskPreview] = await Promise.all([
      decodeImage(ffmpeg, join(outStream, 'preview.png')),
      decodeImage(ffmpeg, join(outDisk, 'preview.png')),
    ]);
    assert.equal(streamPreview.length, spec.width * spec.height * 3);
    assert.equal(sha256(streamPreview), sha256(diskPreview), `${mode} preview.png must match`);

    const [streamInspection, diskInspection] = await Promise.all([
      readFile(join(outStream, 'inspection.json'), 'utf8'),
      readFile(join(outDisk, 'inspection.json'), 'utf8'),
    ]);
    assert.deepEqual(JSON.parse(streamInspection), JSON.parse(diskInspection), `${mode} inspection.json must match`);
    assert.ok(JSON.parse(streamInspection) !== null, `${mode} inspection.json must be populated`);
  }

  assert.notEqual(modeHashes.color, modeHashes.clay, 'color and clay exports must differ');
});

test('FFmpeg failure with stream transport publishes no output files or leftover staging', async (t) => {
  const env = await setupViewer(t);
  if (!env) return;
  const { base, viewer } = env;

  const failingFfmpeg = join(base, 'fail-ffmpeg.sh');
  await writeFile(failingFfmpeg, '#!/bin/sh\necho "simulated ffmpeg failure" >&2\nexit 1\n');
  await chmod(failingFfmpeg, 0o755);

  const outFail = join(base, 'out-fail');
  let caught;
  try {
    await exec(
      process.execPath,
      [renderScript, '--input', viewer, '--out', outFail, '--video', '--transport', 'stream'],
      { env: { ...process.env, LOW_POLY_FFMPEG: failingFfmpeg } },
    );
  } catch (error) {
    if (/Chromium indisponível|Executable doesn't exist/.test(error.stderr || '')) return t.skip('Chromium indisponível');
    caught = error;
  }

  assert.ok(caught, 'render.mjs must fail when FFmpeg exits non-zero');
  assert.notEqual(caught.code, 0);
  const files = await readdir(outFail).catch(() => []);
  assert.deepEqual(files, [], 'no scene.mp4, preview.png, inspection.json, or staging dir should remain');
});

test('interval uses screen frames, shares no stale cache and recovers damaged entries', async t => {
  const setup = await setupViewer(t);
  if (!setup) return;
  const {base,viewer,ffmpeg} = setup;
  const cache = join(base,'cache'), out = join(base,'out'), report = join(base,'run.json');
  async function render(start,transport='stream') {
    const result = await runRender(t,['--input',viewer,'--out',out,'--video','--start',String(start),
      '--frames','3','--cache',cache,'--report',report,'--transport',transport]);
    if (!result) return;
    assert.equal(JSON.parse(await readFile(join(out,'inspection.json'))).frame,start);
    const raw = await decodeVideo(ffmpeg,join(out,'scene.mp4'));
    assert.equal(raw.length,3*320*180*3);
    return {...JSON.parse(await readFile(report)),hash:sha256(raw)};
  }
  const a = await render(4);
  if (!a) return;
  assert.ok(!a.cached && a.pipe_bytes > 0);
  assert.equal(a.verification.decoded_frames,3);
  assert.equal(a.verification.first_frame,4);
  assert.equal(a.verification.last_frame,6);
  const hit = await render(4);
  assert.equal(hit.cached,true);
  assert.deepEqual(hit.verification,a.verification);
  const [key] = await readdir(cache);
  const manifest = join(cache,key,'manifest.json');
  const saved = JSON.parse(await readFile(manifest));
  delete saved.profile.verification;
  await writeFile(manifest,JSON.stringify(saved));
  assert.ok(!(await render(4)).cached);
  await writeFile(join(cache,key,'scene.mp4'),'broken');
  assert.ok(!(await render(4)).cached);
  assert.notEqual((await render(5)).hash,a.hash);
  assert.equal((await render(4,'disk')).hash,a.hash);
  await assert.rejects(render(11),/Intervalo fora/);
});

test('failed hardware encode retries the entire range once with software', async t => {
  const setup = await setupViewer(t);
  if (!setup) return;
  const {base,viewer,ffmpeg} = setup;
  const stub = join(base,'encoder'), out = join(base,'retry'), report = join(base,'run.json');
  await writeFile(stub,'#!/bin/sh\ncase "$*" in *videotoolbox*) echo failed >&2; exit 1;; esac\nexec "$REAL_FFMPEG" "$@"\n');
  await chmod(stub,0o755);
  if (!await runRender(t,['--input',viewer,'--out',out,'--report',report,'--video',
      '--encoder','videotoolbox','--start','5','--frames','4'],
      {...process.env,LOW_POLY_FFMPEG:stub,REAL_FFMPEG:ffmpeg})) return;
  const run = JSON.parse(await readFile(report));
  assert.equal(run.failures.length,1);
  assert.equal(run.backend,'swiftshader');
  assert.equal(run.encoder,'libx264');
  assert.equal((await decodeVideo(ffmpeg,join(out,'scene.mp4'))).length,4*320*180*3);
  assert.equal(JSON.parse(await readFile(join(out,'inspection.json'))).frame,5);
});

test('contact masks contain only labelled colors and distinguish both rigs', async t => {
  const base = await mkdtemp(join(tmpdir(),'extreme-masks-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const ffmpeg = process.env.LOW_POLY_FFMPEG || 'ffmpeg';
  await exec(process.execPath,[buildScript,'--spec',join(root,'examples/apoio-multiplo.json'),'--out',base]);
  for (const mode of ['regions','ids']) {
    const out=join(base,mode);
    if (!await runRender(t,['--input',join(base,'scene.html'),'--out',out,'--frame','21','--mode',mode])) return;
    const {legend} = JSON.parse(await readFile(join(out,'inspection.json')));
    const pixels = await decodeImage(ffmpeg,join(out,'preview.png'));
    const colors = new Set();
    for (let i=0;i<pixels.length;i+=3) colors.add(pixels.readUIntBE(i,3));
    colors.delete(0);
    const visible = [...colors].map(rgb=>legend['#'+rgb.toString(16).padStart(6,'0')]);
    assert.ok(visible.every(Boolean));
    assert.equal(new Set(visible.map(item=>item.object)).size,2);
    if (mode==='regions') assert.ok(visible.filter(item=>item.segment).length>15);
    else assert.equal(colors.size,2);
  }
});
