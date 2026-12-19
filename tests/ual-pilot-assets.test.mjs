import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, cp, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { engine } from '../scripts/node-scene.mjs';
import { mannequinAssets } from '../web/actor-mode.js';
import { pilotHashes } from '../web/ual-pilot.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const asset = name => join(root, 'web/assets', name);
const manifest = JSON.parse(await readFile(asset('ual-pilot.json')));
const bytes = await readFile(asset(manifest.file));
const hash = data => createHash('sha256').update(data).digest('hex');
const legacy = JSON.parse(await readFile(join(root, 'examples/manequim-pro.json')));
const models = ['universal_pro', 'universal_female'];
// Source sample numbers, independent of the future performance clock.
// Head sweep, right wrist apex, low pelvis, left wrist apex.
const accents = { Idle_No_Loop: 25, Idle_Rail_Call: 40, Idle_Rail_Loop: 38, Yes: 13 };
const pairs = models.flatMap(model => Object.entries(accents).map(([name, tick]) =>
  ({ model, id: 'ual2/' + name, times: [0, tick / 30, 2.5, 11 / 24, 13 / 30, 47 / 24] })));
const selection = {
  ...legacy, objects: models.map(id => ({ id, kind: 'actor', actor: { model: id } })),
  direction: { version: 'direction/1', performances: pairs.map(({ model, id }) => ({ actor: model, clip: id })) },
};
const evidence = process.env.UAL_PILOT_EVIDENCE;
async function record(name, data) {
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, name + '.json'), JSON.stringify(data) + '\n');
  }
}

// Same reader in Node and Chromium. The sampler, clip resolver, provider and
// loader are always the production functions. No time, retargeting or GLB mocks.
function collect(config, api = globalThis.resources) {
  return config.map(({ id, model, times }) => {
    const sample = api.createDirectedSampler(id, model);
    const clip = api.resolveDirectedClip(id, model);
    const poses = times.map(seconds => {
      const actor = sample(seconds);
      const matrices = {}, local = {}, anchors = {};
      actor.traverse(b => {
        if (!b.isBone) return;
        matrices[b.name] = b.matrixWorld.toArray();
        local[b.name] = [...b.position.toArray(), ...b.quaternion.toArray(), ...b.scale.toArray()];
        if (/^(Head|pelvis|root|lowerarm_|hand_|thumb_|index_|foot_|ball_)/.test(b.name)) {
          anchors[b.name] = b.matrixWorld.elements.slice(12, 15);
        }
      });
      return { seconds, scale: actor.scale.toArray(), matrices, local, anchors };
    });
    return { id, model, name: clip.name, duration: clip.duration, poses };
  });
}

test('qualified IDs never widen actor.motion or bypass UAL restrictions, even after a preload', async () => {
  const api = await engine();
  await api.preloadRiders(legacy);
  assert.equal(mannequinAssets(legacy).pilot, undefined);
  assert.throws(() => api.resolveDirectedClip('ual2/Yes'), /ual2\/Yes/);
  await api.preloadRiders(selection);
  for (const id of ['Yes', 'ual1/Yes', 'ual2/Idle_Loop', 'ual2/A_TPose', 'ual2/Zombie_Idle_Loop',
    'ual1/Crawl_Fwd_Loop', 'ual1/Walk_Formal_Loop', 'ual1/Spell_Double_Shoot_Loop', 'ual1/Crouch_Bwd_R_Loop',
    'ual2/Yes:rm:' + manifest.source_sha256, 'ual2/Yes:in_place:' + '0'.repeat(64)]) {
    assert.throws(() => api.resolveDirectedClip(id), error => error.message.includes(id));
  }
  assert.equal(api.resolveDirectedClip('ual1/Idle_Loop', 'male').name, 'Idle_Loop');
  for (const { id, model } of pairs) {
    const alias = model === models[0] ? 'male' : 'female';
    assert.equal(api.resolveDirectedClip(id, model), api.resolveDirectedClip(id + ':in_place:' + manifest.source_sha256, alias));
    for (const motion of [id, id.slice(5)]) {
      assert.throws(() => api.buildScene({ ...legacy, objects: [{ id: 'a', kind: 'actor', actor: { motion, model } }] }),
        /Unknown universal animation/);
    }
  }
  assert.throws(() => api.buildScene(selection), /direction\/1/);
});

test('65 native transforms, both arm bases, fingers and gesture sides match the source subset', async () => {
  assert.equal(hash(bytes), manifest.sha256);
  assert.deepEqual(pilotHashes, { pilot: manifest.sha256, ...manifest.model_sha256 });
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  assert.deepEqual(gltf.animations.map(c => c.name), Object.keys(accents));
  gltf.scene.rotation.y = Math.PI / 2;
  const api = await engine();
  await api.preloadRiders(selection);
  const position = o => o.getWorldPosition(new THREE.Vector3());
  const world = o => o.getWorldQuaternion(new THREE.Quaternion()).normalize();
  const femaleBytes = await readFile(asset('universal-mannequin-female.glb'));
  const bind = (await new GLTFLoader().parseAsync(femaleBytes.buffer.slice(femaleBytes.byteOffset,
    femaleBytes.byteOffset + femaleBytes.byteLength), '')).scene;
  bind.rotation.y = Math.PI / 2;
  const basis = new Map();
  bind.traverse(b => {
    if (b.isBone) basis.set(b.name, world(gltf.scene.getObjectByName(b.name)).invert().multiply(world(b)));
  });
  const mixer = new THREE.AnimationMixer(gltf.scene);
  for (const clip of gltf.animations) {
    assert.equal(clip.tracks.length, 195);
    assert.ok(clip.tracks.every(t => t.times.length === 76 && t.times.every((v, i) => Math.abs(v - i/30) < 1e-6)));
    const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1).play();
    action.clampWhenFinished = true;
    const sample = models.map(model => api.createDirectedSampler('ual2/' + clip.name, model));
    for (let i = 0; i <= 75; i++) {
      mixer.setTime(i / 30);
      gltf.scene.updateMatrixWorld(true);
      const [pro, female] = sample.map(fn => fn(i / 30));
      const count = new Set();
      pro.traverse(b => {
        if (!b.isBone) return;
        count.add(b.name);
        const src = gltf.scene.getObjectByName(b.name), dst = female.getObjectByName(b.name);
        assert.ok(b.matrixWorld.elements.every((x, j) => Math.abs(x - src.matrixWorld.elements[j]) < 1e-6), clip.name + b.name);
        // The moved frame relative to each bind pose should coincide. The
        // clavicles in particular do not have the same absolute orientation.
        assert.ok(world(src).multiply(basis.get(b.name)).angleTo(world(dst)) < 1e-4, clip.name + ' orientation ' + b.name);
        const rest = /^(upperarm|lowerarm|hand|clavicle)_/.test(b.name);
        const offset = rest ? bind.getObjectByName(b.name).position : src.position;
        assert.ok(offset.distanceTo(dst.position) < 1e-6, clip.name + ' translation ' + b.name);
      });
      assert.equal(count.size, 65);
      for (const actor of [pro, female]) {
        const at = name => position(actor.getObjectByName(name));
        for (const side of ['l', 'r']) {
          const length = at('upperarm_' + side).distanceTo(at('lowerarm_' + side));
          assert.ok(Math.abs(length - (actor === pro ? .27444 : .22141)) < 1e-5);
        }
        if (i === accents[clip.name]) {
          const diff = at('hand_l').y - at('hand_r').y;
          if (clip.name === 'Yes') assert.ok(diff > .45);
          if (clip.name === 'Idle_Rail_Call') assert.ok(diff < -.25);
        }
      }
    }
    action.stop();
  }
});

async function stage(t) {
  const dir = await mkdtemp(join(tmpdir(), 'extreme-pilot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['web', 'scripts', 'package.json']) await cp(join(root, file), join(dir, file), { recursive: true });
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  await writeFile(join(dir, 'selection.json'), JSON.stringify(selection));
  await writeFile(join(dir, 'legacy.json'), JSON.stringify(legacy));
  return dir;
}

function preview(dir, name) {
  execFileSync(process.execPath, ['scripts/build-preview.mjs', '--spec', name + '.json', '--out', name], {
    cwd: dir, stdio: 'pipe', env: { ...process.env, LOW_POLY_LIBRARY_DIR: join(dir, 'absent') },
  });
  return join(dir, name, 'scene.html');
}

test('missing package, damaged bytes or unconfirmed distribution block only pilot use', async t => {
  const dir = await stage(t);
  const file = join(dir, 'web/assets', manifest.file);
  const { engine: staged } = await import(pathToFileURL(join(dir, 'scripts/node-scene.mjs')));
  const api = await staged();
  const failures = [];
  for (const reason of ['missing', 'hash', 'permission']) {
    if (reason === 'missing') await rm(file);
    if (reason === 'hash') await writeFile(file, bytes.subarray(0, -1));
    if (reason === 'permission') {
      await writeFile(file, bytes);
      await writeFile(join(dir, 'web/assets/ual-pilot.json'), '{}');
    }
    const diagnostic = error => {
      const message = error.stderr?.toString() || error.message;
      failures.push({ reason, message: message.replaceAll(dir, '<stage>') });
      return message.includes('ual2/Yes') && /ENOENT|SHA-256|autorização/.test(message);
    };
    await assert.rejects(api.preloadRiders(selection), diagnostic);
    assert.throws(() => preview(dir, 'selection'), diagnostic);
    assert.throws(() => api.resolveDirectedClip('ual2/Yes'), /ual2\/Yes/);
    await api.preloadRiders(legacy);
    api.buildScene(legacy).draw(1);
    assert.ok(!(await readFile(preview(dir, 'legacy'), 'utf8')).includes(bytes.toString('base64')));
  }
  await record('failures', failures);
});

async function panel(t, browser, dir) {
  // Run the actual MCP server in the temporary copy and bridge postMessage to
  // stdio. Only the host is a test harness. The app still fetches its own GLBs.
  for (const name of await readdir(root)) {
    if (name.endsWith('.py') || name === 'camera_library.json') await cp(join(root, name), join(dir, name));
  }
  const client = new Client({ name: 'ual-pilot-test', version: '1' });
  await mkdir(join(dir, 'output'));
  await client.connect(new StdioClientTransport({
    command: process.env.LOW_POLY_PYTHON || 'python3', args: ['server.py'], cwd: dir,
    env: { PATH: process.env.PATH, LOW_POLY_WORKSPACE_DIR: join(dir, 'output'), LOW_POLY_PROJECT_ROOTS: '[]',
      LOW_POLY_UPDATE_CHECK: '0', LOW_POLY_LIBRARY_DIR: join(dir, 'absent') },
  }));
  t.after(() => client.close());
  const { contents } = await client.readResource({ uri: 'ui://low-poly-director/director.html' });
  const html = contents[0].text;
  assert.ok(!html.includes(bytes.toString('base64')));
  const page = await browser.newPage();
  const calls = [];
  await page.exposeFunction('invoke', req => {
    if (req.name === 'get_low_poly_universal_asset') calls.push(req.arguments.name);
    return client.callTool(req);
  });
  await writeFile(join(dir, 'host.html'), '<iframe></iframe>');
  await page.goto(pathToFileURL(join(dir, 'host.html')).href);
  await page.evaluate(html => {
    const frame = document.querySelector('iframe');
    window.onmessage = async ({ data, source }) => {
      if (source !== frame.contentWindow || data.id == null) return;
      let result = {};
      if (data.method === 'ui/initialize') result = { protocolVersion: data.params.protocolVersion,
        hostInfo: { name: 'test', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: {} };
      if (data.method === 'tools/call') result = await window.invoke(data.params);
      source.postMessage({ jsonrpc: '2.0', id: data.id, result }, '*');
    };
    frame.srcdoc = html;
  }, html);
  const frame = page.frames()[1];
  await frame.waitForFunction(() => globalThis.resources && document.querySelector('#connection')?.textContent === 'Ao vivo');
  await frame.evaluate(spec => resources.preloadRiders(spec), legacy);
  assert.deepEqual([...calls].sort(), ['mannequin', 'motions']);
  const file = join(dir, 'web/assets', manifest.file);
  await rename(file, file + '.absent');
  const onlyYes = { ...selection, direction: { ...selection.direction, performances: selection.direction.performances.slice(-1) } };
  await assert.rejects(frame.evaluate(spec => resources.preloadRiders(spec), onlyYes), /ual2\/Yes/);
  await assert.rejects(frame.evaluate(() => resources.resolveDirectedClip('ual2/Yes', 'female')), /ual2\/Yes/);
  await frame.evaluate(spec => resources.preloadRiders(spec), legacy);
  await rename(file + '.absent', file);
  await frame.evaluate(spec => resources.preloadRiders(spec), selection);
  assert.deepEqual([...calls].sort(), ['female', 'mannequin', 'motions', 'pilot', 'pilot']);
  return { data: await frame.evaluate(collect, pairs), calls, panelHash: hash(html) };
}

function compare(reference, observed) {
  assert.equal(observed.length, 8);
  return reference.map(({ id, model, name, duration, poses }, index) => {
    const actual = observed[index];
    assert.deepEqual([actual.id, actual.model, actual.name, actual.duration], [id, model, name, duration]);
    const maxima = {};
    for (const [i, pose] of poses.entries()) {
      const other = actual.poses[i];
      assert.equal(other.seconds, pose.seconds);
      assert.deepEqual(other.scale, [1, 1, 1]);
      assert.equal(Object.keys(pose.matrices).length, 65);
      for (const field of ['matrices', 'local', 'anchors']) {
        for (const [bone, values] of Object.entries(pose[field])) {
          for (const [j, expected] of values.entries()) {
            const value = other[field][bone][j];
            assert.ok(Number.isFinite(value));
            maxima[field] = Math.max(maxima[field] ?? 0, Math.abs(value - expected));
            assert.ok(+value.toFixed(6) === +expected.toFixed(6), [id, model, pose.seconds, field, bone, j].join(' '));
          }
        }
      }
    }
    return { id, model, samples: poses.length, maxima };
  });
}

test('Node, MCP panel and isolated scene.html agree at six decimal places for all eight pairs', async t => {
  const dir = await stage(t);
  const plain = preview(dir, 'legacy');
  // Only expose the same production functions for inspection in the two test
  // copies. The SceneSpec and JS validators intentionally still reject clip.
  for (const entry of ['entry.js', 'director-app.js']) {
    await appendFile(join(dir, 'web', entry), `
      import { resolveDirectedClip, createDirectedSampler } from './universal-characters.js';
      globalThis.resources = { preloadRiders, resolveDirectedClip, createDirectedSampler };
    `);
  }
  const file = preview(dir, 'selection');
  const html = await readFile(file, 'utf8'), old = await readFile(plain, 'utf8');
  assert.ok(html.includes(bytes.toString('base64')));
  assert.ok(!old.includes(bytes.toString('base64')));
  assert.deepEqual(await readdir(join(dir, 'selection')), ['scene.html']);
  const api = await engine();
  await api.preloadRiders(selection);
  const node = collect(pairs, api);
  await record('node', node);
  const executablePath = [process.env.LOW_POLY_CHROMIUM_PATH, chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
  const browser = await chromium.launch({ executablePath, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  t.after(() => browser.close());
  const { data: monitor, calls, panelHash } = await panel(t, browser, dir);
  await record('panel', monitor);
  const context = await browser.newContext({ offline: true });
  const page = await context.newPage();
  const requests = [];
  page.on('request', req => requests.push(req.url()));
  await page.goto(pathToFileURL(plain).href);
  await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
  assert.equal(await page.evaluate(() => window.lowPolyReady), true);
  await page.goto(pathToFileURL(file).href);
  await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
  assert.match(await page.evaluate(() => window.lowPolyError), /direction\/1/);
  const offline = await page.evaluate(collect, pairs);
  assert.deepEqual(requests, [plain, file].map(p => pathToFileURL(p).href));
  await record('offline', offline);
  await record('comparison', {
    chrome: browser.version(), calls, panelHash, html: hash(html), bytes: Buffer.byteLength(html), legacy: hash(old),
    selection, pairs, requests: requests.length, network: 0, tolerance: 1e-6,
    panel: compare(node, monitor), offline: compare(node, offline),
  });
});
