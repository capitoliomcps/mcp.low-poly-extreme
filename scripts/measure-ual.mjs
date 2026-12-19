// Offline reference only. Run from the project root with an empty --out directory.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { captureBodyState } from '../web/body-state.js';
import { walkingPhase } from '../web/walking.js';
import { engine } from './node-scene.mjs';

const run = promisify(execFile);
const sha = data => createHash('sha256').update(data).digest('hex');
const read = async file => JSON.parse(await readFile(file));
const save = (file, value) => writeFile(file, JSON.stringify(value) + '\n', { flag: 'wx' });
const now = () => performance.now();
function instants({animation:{fps, frames}}) {
  const a = 3 * fps + 1, b = 5 * fps + 1;
  return {
    neighbors: [a-1, a, a+1, a+2, b-2, b-1, b, b+1],
    edges: [[a,a+1], [b-1,b], [a+.00999,a+.01001], [b-.01001,b-.00999]],
    screenshots: [a,a+1,b-1,b],
    seeks: [b, a, frames, a+2, b-2, 1, b-1, a+1, b+1, a-1],
  };
}
const models = { universal_female: 'universal-mannequin-female.glb', universal_pro: 'universal-mannequin.glb' };
const ffmpeg = process.env.LOW_POLY_FFMPEG || 'ffmpeg';
const ffprobe = process.env.LOW_POLY_FFPROBE || 'ffprobe';

export function variants(base) {
  return Object.keys(models).flatMap(model => ['atriz', 'ator'].map(id => {
    const scene = structuredClone(base);
    scene.objects[0].id = id;
    scene.objects[0].actor.model = model;
    return scene;
  }));
}

function median(values) {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
}

function stats(values) {
  return { median: median(values), p95: [...values].sort((a, b) => a - b)[Math.ceil(.95 * values.length) - 1] };
}

function round(x) {
  assert.ok(Number.isFinite(x));
  return Math.round(x * 1e6) / 1e6 || 0;
}

function meshesOf(actor) {
  const meshes = [];
  actor.traverse(node => { if (node.isSkinnedMesh) meshes.push(node); });
  assert.equal(meshes.length, 2);
  return meshes;
}

function bonePositions(mesh) {
  const bones = mesh.skeleton.bones;
  assert.equal(bones.length, 65);
  return Object.fromEntries(bones.map(b => [b.name, b.matrixWorld.elements.slice(12, 15).map(round)]));
}

// Use the dominant skin influence, including the joint primitive. Never match
// different vertices by nearest position across two poses.
function footVertices(meshes) {
  const points = [];
  for (const [part, mesh] of meshes.entries()) {
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    for (let index = 0; index < position.count; index++) {
      let best = 0;
      for (let slot = 1; slot < 4; slot++) {
        if (skinWeight.getComponent(index, slot) > skinWeight.getComponent(index, best)) best = slot;
      }
      const bone = mesh.skeleton.bones[skinIndex.getComponent(index, best)].name;
      if (/^(foot|ball)_[lr]$/.test(bone)) points.push({ part, index, bone });
    }
  }
  return points;
}

const nearFloor = y => Math.abs(y) <= .003;

export function selectFoot(points, side, before, after) {
  const indices = points.flatMap(({ bone }, i) =>
    bone === 'foot_' + side || bone === 'ball_' + side ? [i] : []);
  const common = indices.filter(i => nearFloor(before[i]) && nearFloor(after[i]));
  return { indices, common };
}

// Observe the arguments at the receiver, without changing the pose evaluator.
export function traceWalk(view, id, frames) {
  const data = view.getSceneObject(id).children.find(child => child.userData.updateWalk).userData;
  const original = data.updateWalk;
  const calls = [];
  let q;
  data.updateWalk = function (...args) {
    calls.push({ q, args });
    return original.apply(this, args);
  };
  try {
    for (q of frames) view.draw(q);
    assert.ok(calls.length, 'No updateWalk call for ' + id);
    return calls;
  } finally {
    data.updateWalk = original;
  }
}

export async function sample(runtime, spec, trace = []) {
  const { id, actor: { model } } = spec.objects[0];
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec);
  const actor = view.getSceneObject(id);
  const { neighbors, edges } = instants(spec);
  const calls = traceWalk(view, id, [1, ...neighbors, spec.animation.frames]);
  trace.push(...calls);
  const phase = calls[0].args[1];
  assert.ok(calls.every(call => call.args[1] === phase));
  const meshes = meshesOf(actor);
  const { rig } = captureBodyState(actor);
  const points = footVertices(meshes);
  const v = new runtime.THREE.Vector3();
  const draw = q => { view.draw(q); actor.updateMatrixWorld(true); };
  function vertex({ part, index }) {
    const mesh = meshes[part];
    return mesh.getVertexPosition(index, v).applyMatrix4(mesh.matrixWorld);
  }

  // Choose on unrounded Y. Save the union so the exact same indices can be
  // followed even on frames where the foot has left the floor.
  const heights = new Map();
  for (const q of edges.flat()) {
    draw(q);
    heights.set(q, points.map(point => vertex(point).y));
  }
  const selected = points.filter((_, i) => [...heights.values()].some(h => nearFloor(h[i])));
  const samples = {};
  const frames = [...Array(spec.animation.frames)].map((_, i) => i + 1);
  for (const q of [...new Set([...frames, ...edges.flat()])].sort((a, b) => a - b)) {
    draw(q);
    const [travelled, moving] = view.getWalkState(id);
    samples[q] = {
      origin: actor.matrixWorld.elements.slice(12, 15).map(round),
      travelled: round(travelled), moving, bones: bonePositions(meshes[0]),
      vertices: selected.map(point => vertex(point).toArray().map(round)),
    };
  }
  const jumps = edges.map(([from, to]) => {
    const a = samples[from], b = samples[to];
    const distance = (p, r) => round(1000 * Math.hypot(...p.map((x, i) => x - r[i])));
    const bones_mm = Object.fromEntries(rig.names.map(name => [name, distance(a.bones[name], b.bones[name])]));
    const feet = {};
    for (const side of ['l', 'r']) {
      const { indices, common } = selectFoot(points, side, heights.get(from), heights.get(to));
      const minY = q => round(1000 * Math.min(...indices.map(i => heights.get(q)[i])));
      const offsets = common.map(i => selected.indexOf(points[i]));
      const xz_mm = offsets.map(i => {
        const [x, , z] = a.vertices[i], [u, , w] = b.vertices[i];
        return round(1000 * Math.hypot(x - u, z - w));
      });
      feet[side] = { minY_mm: [minY(from), minY(to)], offsets, xz_mm, median_mm: median(xz_mm) };
    }
    return { from, to, origin_mm: distance(a.origin, b.origin), bones_mm, feet };
  });
  return { model, id, phase, rig,
    parts: meshes.map(m => ({ name: m.name, material: m.material.name, count: m.geometry.attributes.position.count })),
    selected, samples, jumps };
}

export function historicalComparison(result) {
  const { bones_mm, feet } = result.jumps[0];
  const observed = [bones_mm.pelvis, feet.l.median_mm, feet.l.offsets.length];
  const expected = [51, 146, 17];
  return { fields: ['pelvis_mm', 'median_left_xz_mm', 'count'], expected, observed,
    agreesAtMillimetre: observed.every((x, i) => x !== null && Math.round(x) === expected[i]) };
}

export async function inventory(fixture) {
  const files = [fixture, 'package.json', 'package-lock.json', 'scripts/measure-ual.mjs',
    'scripts/node-scene.mjs', 'scripts/render.mjs', 'scripts/build-preview.mjs',
    'web/assets/universal-motions.json', ...Object.values(models).map(name => 'web/assets/' + name),
    'web/assets/universal-animation-1.glb', ...(await readdir('web')).filter(n => n.endsWith('.js')).map(n => 'web/' + n)];
  const hashes = {};
  for (const file of files) hashes[file] = sha(await readFile(file));
  const data = await readFile('web/assets/universal-animation-1.glb');
  const { animations } = await new GLTFLoader().parseAsync(data.buffer.slice(data.byteOffset, data.byteOffset + data.length), '');
  assert.equal(animations.length, 24);
  assert.deepEqual(animations.map(c => c.name), await read('web/assets/universal-motions.json'));
  const clips = animations.map(c => {
    // AnimationClip.toJSON includes random UUIDs. Hash deterministic track data only.
    const tracks = c.tracks.map(t => [t.name, t.ValueTypeName, t.getInterpolation(), [...t.times], [...t.values]]);
    return { name: c.name, duration: c.duration, sha256: sha(JSON.stringify([c.name, c.duration, tracks])) };
  });
  const version = async tool => (await run(tool, ['-version'])).stdout.split('\n')[0];
  return { hashes, clips, head: (await run('git', ['rev-parse', 'HEAD'])).stdout.trim(),
    package: await read('package.json'), node: process.version, platform: [os.platform(), os.release(), os.arch()],
    cpu: os.cpus()[0].model, cores: os.cpus().length, memory: os.totalmem(),
    ffmpeg: await version(ffmpeg), ffprobe: await version(ffprobe) };
}

async function monitor(dir, scene, html) {
  const folder = join(dir, 'monitor');
  await mkdir(folder);
  const start = now();
  const browser = await chromium.launch({
    executablePath: process.env.LOW_POLY_CHROMIUM_PATH,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1040, height: 760 } });
    await page.goto(pathToFileURL(html).href);
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    const open_ms = now() - start;
    const renderer = await page.evaluate(() => {
      if (window.lowPolyError) throw Error(window.lowPolyError);
      const gl = document.querySelector('#viewport').getContext('webgl2');
      return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
    });
    assert.match(renderer, /swiftshader/i);
    const points = instants(scene);
    const seeks = [], frames = [], hashes = {};
    async function grab(q, seek) {
      const begin = now();
      const data = await page.evaluate(({ q, seek }) => {
        const slider = document.querySelector('#seek');
        if (seek) {
          slider.valueAsNumber = q;
          slider.dispatchEvent(new Event('input'));
        } else window.lowPolyDrawFrame(q);
        const canvas = document.querySelector('#viewport');
        const { width, height, frames } = window.lowPolyMetadata;
        if (canvas.width !== width || canvas.height !== height || slider.valueAsNumber !== q ||
          document.querySelector('#counter').textContent !== q + ' / ' + frames ||
          canvas.getContext('webgl2').isContextLost()) throw Error('Invalid monitor at ' + q);
        return canvas.toDataURL('image/png').split(',')[1];
      }, { q, seek });
      const ms = now() - begin;
      const png = Buffer.from(data, 'base64');
      const hash = sha(png);
      if (seek) {
        seeks.push({ q, ms, hash });
        if (points.screenshots.includes(q)) await page.screenshot({ path: join(dir, 'ui-' + q + '.png') });
      } else {
        frames.push(ms);
        hashes[q] = hash;
        await writeFile(join(folder, q + '.png'), png);
      }
    }
    for (const q of points.seeks) await grab(q, true);
    for (let q = 1; q <= scene.animation.frames; q++) await grab(q, false);
    const report = { renderer, browser: browser.version(), open_ms, seeks, frames, hashes,
      seek_ms: stats(seeks.map(s => s.ms)), frame_ms: stats(frames) };
    await save(join(dir, 'monitor.json'), report);
    for (const { q, hash } of seeks) assert.equal(hash, hashes[q], 'Random seek Q' + q);
    return report;
  } finally { await browser.close(); }
}

// Compare decoded RGB to an independent full-length encode of the monitor.
// Using the whole sequence preserves inter-frame prediction and GOP context.
async function compareVideo(dir, scene, command) {
  const { frames, fps } = scene.animation;
  const reference = join(dir, 'monitor.mp4'), video = join(dir, 'scene.mp4');
  await command(ffmpeg, ['-v','error','-nostdin','-framerate',String(fps),'-start_number','1',
    '-i',join(dir,'monitor','%d.png'),'-c:v','libx264','-preset','fast','-crf','16',
    '-pix_fmt','yuv420p','-movflags','+faststart',reference]);
  const probe = JSON.parse(await command(ffprobe, ['-v','error','-select_streams','v:0','-show_entries',
    'stream=width,height,duration,avg_frame_rate,codec_name,pix_fmt:frame=best_effort_timestamp_time','-of','json',video]));
  await save(join(dir, 'probe.json'), probe);
  const [stream] = probe.streams;
  assert.equal(stream.width, scene.width);
  assert.equal(stream.height, scene.height);
  assert.equal(stream.avg_frame_rate, fps + '/1');
  assert.equal(stream.codec_name, 'h264');
  assert.equal(stream.pix_fmt, 'yuv420p');
  assert.ok(Math.abs(Number(stream.duration) - frames / fps) < 1e-6);
  assert.equal(probe.frames.length, frames);
  probe.frames.forEach((f, i) => assert.ok(Math.abs(Number(f.best_effort_timestamp_time) - i / fps) < 1e-6));
  const decoded = join(dir, 'decoded');
  await mkdir(decoded);
  await command(ffmpeg, ['-v','error','-i',video,'-fps_mode','passthrough','-pix_fmt','rgb24',join(decoded,'%d.png')]);
  const hashes = async path => (await command(ffmpeg, ['-v','error','-i',path,'-fps_mode','passthrough',
    '-pix_fmt','rgb24','-f','framehash','-hash','sha256','-'])).split('\n')
    .filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1).trim());
  const expected = await hashes(reference), actual = await hashes(video);
  const mismatches = actual.flatMap((hash,i) => hash === expected[i] ? [] : [i+1]);
  await save(join(dir,'rgb.json'), { expected, actual, mismatches, neighbors: instants(scene).neighbors });
  assert.equal(expected.length, frames);
  assert.equal(actual.length, frames);
  assert.deepEqual(mismatches, [], 'Decoded RGB differs from matched monitor encode');
  return { frames, mismatches, videoSha256: sha(await readFile(video)), rgbSha256: sha(JSON.stringify(actual)) };
}

async function diskBytes(dir) {
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    bytes += entry.isDirectory() ? await diskBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

async function processTreeKiB() {
  const { stdout } = await run('ps',['-axo','pid=,ppid=,rss='],{ timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
  const rows = stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  if (!rows.some(([pid]) => pid === process.pid) ||
      rows.some(row => row.length !== 3 || !row.every(Number.isFinite))) throw Error('Invalid ps output');
  const tree = new Set([process.pid]);
  let previous;
  do {
    previous = tree.size;
    for (const [pid,parent] of rows) if (tree.has(parent)) tree.add(pid);
  } while (tree.size > previous);
  return rows.reduce((sum,[pid,,kb]) => sum + (tree.has(pid) ? kb : 0),0);
}

// One outstanding read at most. Stop also drains a pending read before a
// no-probe control, a stage change or a report can start.
export function startRss(stage, samples, errors, readKiB = processTreeKiB, interval = 100) {
  let pending;
  async function tick() {
    const start = Date.now();
    try {
      const kb = await readKiB();
      samples.push([stage,start,kb,Date.now()]);
    } catch (error) {
      errors.push({ stage,start,end:Date.now(),message:String(error.message),code:error.code });
    }
  }
  const timer = setInterval(() => {
    if (!pending) pending = tick().finally(() => { pending = undefined; });
  },interval);
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

export async function measure(dir, scene, runtime, controlDir, controlFirst) {
  await mkdir(dir);
  const input = join(dir,'spec.json'), html = join(dir,'scene.html'), profile = join(dir,'profile.json');
  await save(input,scene);
  const commands = [], rss = [], errors = [];
  async function command(tool,args) {
    commands.push([tool,...args]);
    const { stdout } = await run(tool,args,{ maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  }
  async function measured(stage, work) {
    const stop = startRss(stage,rss,errors);
    const start = now();
    try {
      const value = await work();
      return { value, ms:now()-start };
    } finally { await stop(); }
  }
  try {
    const calls = [];
    const { value:result, ms:sample_ms } = await measured('sample',() => sample(runtime,scene,calls));
    const expectedPhase = walkingPhase(result.id);
    await save(join(dir,'walk.json'),{ expectedPhase, receivedPhase:result.phase, calls });
    assert.equal(result.phase, expectedPhase);
    const file = join(dir,'samples.json');
    await save(file,result);
    const samplesSha256 = sha(await readFile(file));
    const { ms:build_ms } = await measured('build',() =>
      command(process.execPath,['scripts/build-preview.mjs','--spec',input,'--out',dir]));
    await mkdir(controlDir);
    let control;
    if (controlFirst) control = await monitor(controlDir,scene,html);
    const { value:observed } = await measured('monitor',() => monitor(dir,scene,html));
    if (!controlFirst) control = await monitor(controlDir,scene,html);
    assert.deepEqual(control.hashes,observed.hashes);
    assert.equal(control.renderer,observed.renderer);
    const { open_ms, seek_ms, frame_ms, hashes } = observed;
    const { ms:export_ms } = await measured('export',() =>
      command(process.execPath,['scripts/render.mjs','--input',html,'--out',dir,'--video','--mode','color',
        '--transport','stream','--backend','swiftshader','--encoder','libx264','--report',profile]));
    assert.deepEqual(errors, [], 'RSS measurement failed, see rss-errors.json');
    for (const stage of ['monitor','export']) assert.ok(rss.some(row => row[0] === stage), 'No RSS for ' + stage);
    const render = await read(profile);
    assert.match(render.renderer,/swiftshader/i);
    assert.deepEqual(render.failures,[]);
    const comparison = await compareVideo(dir,scene,command);
    const costs = { sample_ms, build_ms, open_ms, seek_ms, frame_ms, export_ms, export_p95_ms: render.p95_ms,
      peak_rss_KiB: Math.max(...rss.map(row => row[2])), html_bytes: (await stat(html)).size,
      mp4_bytes: (await stat(join(dir,'scene.mp4'))).size, evidence_bytes_before_logs: await diskBytes(dir) };
    const { model,id,phase,jumps } = result;
    const historical = !scene.direction && model === 'universal_female' && id === 'atriz' ? historicalComparison(result) : undefined;
    const withoutRss = { controlFirst, open_ms:control.open_ms, seek_ms:control.seek_ms, frame_ms:control.frame_ms };
    return { model,id,phase,expectedPhase,withoutRss,samplesSha256,monitorSha256: sha(JSON.stringify(hashes)),historical,jumps,costs,comparison };
  } finally {
    await save(join(dir,'rss-errors.json'),errors);
    await save(join(dir,'commands.json'),commands);
    await save(join(dir,'rss.json'),rss);
  }
}

async function main() {
  const { values: { fixture,out } } = parseArgs({ options: { fixture:{type:'string'}, out:{type:'string'} } });
  if (!fixture || !out) throw Error('Use --fixture tests/fixtures/ual-stop-24.json --out EMPTY_DIR');
  await mkdir(out,{recursive:true});
  assert.deepEqual(await readdir(out), [], 'Refusing to overwrite evidence');
  const base = await read(fixture);
  await save(join(out,'environment.json'),await inventory(fixture));
  await mkdir(join(out,'without-rss'));
  const rows = [];
  for (const pass of [1,2]) {
    const runtime = await engine();
    const cases = variants(base);
    for (const scene of pass === 1 ? cases : cases.reverse()) {
      const { id,actor:{ model } } = scene.objects[0];
      const name = model + '-' + id + '-' + pass;
      console.log('Starting',name);
      const dir = join(out,name);
      const controlFirst = rows.length % 2 === 0;
      const row = await measure(dir,scene,runtime,join(out,'without-rss',name),controlFirst);
      await save(join(dir,'result.json'),row);
      const first = rows.find(r => r.model === model && r.id === id);
      if (first) {
        for (const field of ['samplesSha256','monitorSha256']) assert.equal(row[field],first[field],name + ' ' + field);
        assert.equal(row.comparison.rgbSha256, first.comparison.rgbSha256, name + ' decoded');
      }
      rows.push({ name,...row });
      console.log(name,row.samplesSha256,row.costs);
    }
  }
  await save(join(out,'summary.json'),rows);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
