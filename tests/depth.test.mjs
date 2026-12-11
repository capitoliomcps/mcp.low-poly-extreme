import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { depthSettings } from '../web/depth.js';
import { encodeDepthPNG } from '../scripts/render-depth.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)), run = promisify(execFile);
let folder, browser, harness;
before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'low-poly-depth-test-'));
  const bundle = await build({ stdin: { resolveDir: root, contents: "import * as THREE from 'three'; import {createDepthPass,createClayPreview} from './web/depth.js'; import {createScene} from './web/scene.js'; import {preloadRiders} from './web/rider.js'; window.engine={THREE,createDepthPass,createClayPreview,createScene,preloadRiders};" }, bundle: true, write: false, loader: { '.glb': 'binary' }, logLevel: 'silent', format: 'iife' });
  harness = join(folder, 'harness.html'); await writeFile(harness, `<canvas></canvas><script>${bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`);
  const options = { headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] };
  for (const candidate of [process.env.LOW_POLY_CHROMIUM_PATH, 'playwright', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean)) {
    if (candidate !== 'playwright') try { await access(candidate); } catch { continue; }
    try { browser = await chromium.launch({ ...options, ...(candidate === 'playwright' ? {} : { executablePath: candidate }) }); break; } catch { /* next browser */ }
  }
  if (!browser) throw new Error('Chromium necessário para testar o mapa de profundidade real.');
});
after(async () => { await browser?.close(); if (folder) await rm(folder, { recursive: true, force: true }); });
async function page() { const page = await browser.newPage(); await page.goto(pathToFileURL(harness).href); return page; }

test('depth settings require a fixed finite metric interval and explicit glass policy', () => {
  assert.deepEqual(depthSettings(), { near: .06, far: 210, invert: false, glass: 'surface' });
  for (const patch of [{ near: NaN }, { far: Infinity }, { near: 0 }, { far: 211 }, { near: 5, far: 5 }, { invert: 'false' }, { glass: 'blue' }]) assert.throws(() => depthSettings(patch));
  assert.deepEqual(depthSettings({ far: 10 }, { near: 1, far: 20, invert: true, glass: 'ignore' }), { near: 1, far: 10, invert: true, glass: 'ignore' });
});

test('16-bit grayscale PNG preserves low bytes and row order, without gamma or RGB conversion', () => {
  const png = encodeDepthPNG(3, 2, [0, 1, 256, 12345, 65534, 65535]);
  assert.equal(png[24], 16); assert.equal(png[25], 0);
  let offset = 8; const types = [], compressed = [];
  while (offset < png.length) { const length = png.readUInt32BE(offset), type = png.toString('ascii', offset + 4, offset + 8); types.push(type); if (type === 'IDAT') compressed.push(png.subarray(offset + 8, offset + 8 + length)); offset += length + 12; }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);
  assert.deepEqual([...inflateSync(Buffer.concat(compressed))], [0,0,0,0,1,1,0,0,48,57,255,254,255,255]);
  assert.throws(() => encodeDepthPNG(2, 2, [0])); assert.throws(() => encodeDepthPNG(1, 1, [65536]));
});

test('real depth is linear view Z with occlusion, 16-bit precision, glass semantics and complete state restoration', async () => {
  const tab = await page();
  try {
    const result = await tab.evaluate(() => {
      const { THREE, createDepthPass } = window.engine;
      const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas') }); renderer.setSize(64, 32); renderer.toneMapping = THREE.ACESFilmicToneMapping;
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(60, 2, .06, 210);
      const back = new THREE.Mesh(new THREE.PlaneGeometry(100, 100), new THREE.MeshStandardMaterial({ color: 'red' })); back.position.z = -10; scene.add(back);
      const glass = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshStandardMaterial({ color: 'black' })); glass.position.z = -4; glass.userData.depthRole = 'glass'; scene.add(glass);
      scene.background = new THREE.Color('cyan'); scene.fog = new THREE.Fog('red', 0, 2); const light = new THREE.PointLight('green', 50); scene.add(light);
      const saved = { colorSpace: renderer.outputColorSpace, tone: renderer.toneMapping, background: scene.background, fog: scene.fog, material: glass.material };
      const pass = createDepthPass(renderer, scene, camera, 64, 32, { near: .06, far: 20 });
      const first = pass.readDepth16(), index = 16 * 64 + 32;
      glass.material.color.set('white'); glass.material.emissive.set('red'); glass.material.emissiveIntensity = 99; light.intensity = 0; renderer.toneMappingExposure = 100;
      const changed = pass.readDepth16();
      pass.setSettings({ glass: 'ignore' }); const ignored = pass.readDepth16();
      pass.setSettings({ glass: 'surface', invert: true }); const inverse = pass.readDepth16();
      const restored = renderer.outputColorSpace === saved.colorSpace && renderer.toneMapping === saved.tone && scene.background === saved.background && scene.fog === saved.fog && glass.material === saved.material && glass.visible && renderer.getRenderTarget() === null;
      pass.dispose(); renderer.dispose();
      return { first: first.values[index], far: first.values[16 * 64 + 4], offAxis: first.values[10 * 64 + 31], stable: JSON.stringify(first.values) === JSON.stringify(changed.values), ignored: ignored.values[index], inverse: inverse.values[index], restored, meta: { ...first, values: undefined } };
    });
    const encoded = distance => Math.round((1 - (distance - .06) / (20 - .06)) * 65535);
    assert.ok(Math.abs(result.first - encoded(4)) <= 1, JSON.stringify(result));
    assert.ok(Math.abs(result.far - encoded(10)) <= 1); assert.equal(result.offAxis, result.first);
    assert.equal(result.stable, true); assert.equal(result.ignored, result.far); assert.equal(result.first + result.inverse, 65535); assert.equal(result.restored, true);
    assert.ok(result.first % 257 !== 0, 'GPU output is not an expanded 8-bit sample'); assert.equal(result.meta.encoding, 'linear-view-z-uint16');
  } finally { await tab.close(); }
});

test('posed geometry, articulated parts, instancing and original rider skinning remain depth-visible across random scrubs', async () => {
  const tab = await page();
  try {
    const result = await tab.evaluate(async () => {
      const { THREE, createScene, preloadRiders } = window.engine;
      const box = { vertices: [[0,0,0],[1,0,0],[0,.1,0],[1,.1,0],[0,0,2],[1,0,2],[0,.1,2],[1,.1,2]], faces: [[0,1,5,4],[0,2,3,1],[4,5,7,6],[2,6,7,3],[0,4,6,2],[1,3,7,5]] };
      const spec = { width: 96, height: 64, preset: 'studio', animation: { frames: 13, fps: 12 }, depth: { near: .06, far: 25 }, camera: { location: [4,-9,3], target: [0,0,1], lens: 28 },
        objects: [{ id: 'door', kind: 'mesh', parts: [box], articulations: [{ id: 'leaf', parts: [0], pivot: [0,0,0], axis: [0,0,1] }] }, { id: 'bike', kind: 'motorcycle', location: [-2,0,0], rider: { model: 'female' } }],
        choreography: { plan: {}, tracks: [{ target: 'joint:door:leaf', keys: [{ frame: 1, angle: 0 }, { frame: 13, angle: 90 }] }, { target: 'rider:bike', keys: [{ frame: 1, crouch: 0 }, { frame: 13, crouch: 1 }] }] } };
      await preloadRiders(spec);
      const before = JSON.stringify(spec), view = createScene(document.querySelector('canvas'), spec);
      const instanced = new THREE.InstancedMesh(new THREE.BoxGeometry(.5,.5,.5), new THREE.MeshStandardMaterial({ color: 'blue' }), 2);
      instanced.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-1,1,2)); instanced.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1,1,2)); view.scene.add(instanced);
      const bones = []; view.scene.traverse(node => { if (node.isSkinnedMesh) bones.push(node); });
      const first = view.readDepth16(1).values, last = view.readDepth16(13).values;
      view.setViewMode('clay'); const clay = view.readDepth16(13).values; view.setViewMode('depth'); const depth = view.readDepth16(1).values;
      view.readDepth16(7); const repeat = view.readDepth16(13).values;
      const settings = view.getDepthSettings(); view.setViewMode('color'); const original = before === JSON.stringify(spec);
      const output = { changed: JSON.stringify(first) !== JSON.stringify(last), claySame: JSON.stringify(clay) === JSON.stringify(last), repeat: JSON.stringify(repeat) === JSON.stringify(last), depthSame: JSON.stringify(depth) === JSON.stringify(first), original, settings, skinned: bones.length, mode: view.getViewMode(), distinct: new Set(last).size };
      view.dispose(); return output;
    });
    assert.equal(result.changed, true); assert.equal(result.claySame, true); assert.equal(result.repeat, true); assert.equal(result.depthSame, true); assert.equal(result.original, true); assert.ok(result.skinned > 0); assert.ok(result.distinct > 50); assert.equal(result.mode, 'color'); assert.equal(result.settings.far, 25);
  } finally { await tab.close(); }
});

test('GPU depth samples transformed instanced, morphed and bone-skinned vertices rather than bind geometry', async () => {
  const tab = await page();
  try {
    const result = await tab.evaluate(() => {
      const { THREE, createDepthPass } = window.engine;
      const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas') }); renderer.setSize(32,32);
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(60, 1, .06, 210), material = new THREE.MeshStandardMaterial();
      const pass = createDepthPass(renderer, scene, camera, 32,32, { near: .06, far: 20 });
      const center = () => pass.readDepth16().values[16 * 32 + 16];
      const instance = new THREE.InstancedMesh(new THREE.PlaneGeometry(2,2), material, 1);
      instance.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0,0,-6)); scene.add(instance); const instanced = center(); scene.remove(instance);
      const geometry = new THREE.PlaneGeometry(2,2), target = geometry.attributes.position.clone();
      for (let i=0;i<target.count;i++) target.setZ(i,2);
      geometry.morphAttributes.position = [target];
      const morph = new THREE.Mesh(geometry,material); morph.position.z=-8; morph.morphTargetInfluences[0]=1; scene.add(morph); const morphed=center(); scene.remove(morph);
      const skinGeometry = new THREE.PlaneGeometry(2,2), count = skinGeometry.attributes.position.count;
      skinGeometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count*4),4));
      const weights = new Float32Array(count*4); for(let i=0;i<count;i++) weights[i*4]=1;
      skinGeometry.setAttribute('skinWeight',new THREE.Float32BufferAttribute(weights,4));
      const bone=new THREE.Bone(), skin=new THREE.SkinnedMesh(skinGeometry,material); skin.add(bone); skin.position.z=-8;
      scene.add(skin); scene.updateMatrixWorld(true); skin.bind(new THREE.Skeleton([bone])); bone.position.z=2;
      const skinned=center(); bone.position.z=1; const moved=center();
      pass.dispose(); renderer.dispose(); return {instanced,morphed,skinned,moved};
    });
    const expected = distance => Math.round((1-(distance-.06)/19.94)*65535);
    for(const key of ['instanced','morphed','skinned']) assert.ok(Math.abs(result[key]-expected(6))<=1, key+': '+JSON.stringify(result));
    assert.ok(Math.abs(result.moved-expected(7))<=1, JSON.stringify(result));
  } finally {await tab.close();}
});

test('depth exporter keeps PNG precision, explicit preview formats, chosen frame and full timeline', async () => {
  const specFile = join(folder, 'scene.json'), out = join(folder, 'export');
  await writeFile(specFile, JSON.stringify({ name: 'Depth test', width: 64, height: 32, preset: 'studio', depth: { near: .06, far: 30, invert: true }, animation: { frames: 2, fps: 12 }, objects: [{ id: 'cube', kind: 'cube' }] }));
  await run(process.execPath, ['scripts/build-preview.mjs', '--spec', specFile, '--out', out], { cwd: root });
  await run(process.execPath, ['scripts/render-depth.mjs', '--input', join(out,'scene.html'), '--out', out, '--frame', '2', '--far', '25', '--no-invert'], { cwd: root });
  let metadata = JSON.parse(await readFile(join(out, 'depth.json'))); assert.equal(metadata.frame, 2); assert.equal(metadata.far, 25); assert.equal(metadata.video, null); assert.equal(metadata.invert, false, 'explicit false overrides saved scene inversion');
  const png = await readFile(join(out, 'depth-16.png')); assert.equal(png[24], 16); assert.equal(png[25], 0);
  await assert.rejects(run(process.execPath, ['scripts/render-depth.mjs', '--input', join(out,'scene.html'), '--out', out, '--frame', '2', '--video'], { cwd: root }));
  assert.equal(JSON.parse(await readFile(join(out,'depth.json'))).frame, 2, 'failed export preserves previous artifacts');
  await run(process.execPath, ['scripts/render-depth.mjs', '--input', join(out,'scene.html'), '--out', out, '--video'], { cwd: root });
  metadata = JSON.parse(await readFile(join(out, 'depth.json'))); assert.equal(metadata.frame, 1); assert.equal(metadata.far, 30); assert.equal(metadata.video.bit_depth, 8); assert.equal(metadata.invert, true, 'absence of override preserves saved scene inversion');
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,nb_frames', '-of', 'json', join(out,'depth.mp4')]);
  assert.deepEqual(JSON.parse(stdout).streams.map(({ codec_name, pix_fmt, nb_frames }) => ({ codec_name, pix_fmt, nb_frames })), [{ codec_name: 'h264', pix_fmt: 'yuv420p', nb_frames: '2' }]);
});
