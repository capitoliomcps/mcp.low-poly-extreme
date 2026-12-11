import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';
import { simulateDrop } from '../scripts/simulate-drop.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

async function loadEngine(t) {
  const bundle = await build({
    stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js';",
      resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' },
  });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-stress-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const module = join(folder, 'engine.mjs');
  await writeFile(module, bundle.outputFiles[0].text);
  return import(pathToFileURL(module).href);
}

async function loadSpec(example) {
  const spec = JSON.parse(await readFile(new URL('../examples/' + example + '.json', import.meta.url), 'utf8'));
  spec.physics_poses = await simulateDrop(spec);
  return spec;
}

// Every named node's world matrix, at full float precision: the strictest pose fingerprint.
function snapshot(view) {
  view.scene.updateMatrixWorld(true);
  const parts = [];
  view.scene.traverse((node) => {
    if (node.name) parts.push(node.name, ...node.matrixWorld.elements.map((value) => value.toPrecision(17)));
  });
  return parts.join('|');
}

function assertAllFinite(view, label) {
  view.scene.updateMatrixWorld(true);
  view.scene.traverse((node) => {
    for (const value of node.matrixWorld.elements) assert.ok(Number.isFinite(value), label + ': matriz finita');
  });
}

function assertSeekConsistency(t, buildScene, spec, label) {
  const frames = spec.animation.frames;
  const sequential = buildScene(spec);
  const forward = new Map();
  for (let frame = 1; frame <= frames; frame++) {
    sequential.draw(frame);
    forward.set(frame, snapshot(sequential));
  }
  const reverse = buildScene(spec);
  for (let frame = frames; frame >= 1; frame--) {
    reverse.draw(frame);
    assert.equal(snapshot(reverse), forward.get(frame), label + ': seek reverso bit a bit no quadro ' + frame);
  }
  const shuffled = buildScene(spec);
  let state = 7;
  const random = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 4294967296;
  for (let index = 0; index < frames * 2; index++) {
    const frame = 1 + Math.floor(random() * frames);
    shuffled.draw(frame);
    assert.equal(snapshot(shuffled), forward.get(frame), label + ': seek fora de ordem no quadro ' + frame);
    const fraction = 1 + random() * (frames - 1);
    shuffled.draw(fraction);
    const first = snapshot(shuffled);
    shuffled.draw(frames);
    shuffled.draw(fraction);
    assert.equal(snapshot(shuffled), first, label + ': seek fracionário repetível em ' + fraction.toFixed(4));
  }
}

test('queda e transporte: seek reverso, fora de ordem e fracionário são bit a bit iguais', async t => {
  const { buildScene, preloadRiders } = await loadEngine(t);
  for (const example of ['extreme-queda', 'extreme-transporte']) {
    const spec = await loadSpec(example);
    await preloadRiders(spec);
    assertSeekConsistency(t, buildScene, spec, example);
  }
});

test('janelas de velocidade extremas (congelar, 4x, fps 60) mantêm determinismo e pose congelada', async t => {
  const { buildScene, preloadRiders } = await loadEngine(t);
  const base = await loadSpec('extreme-transporte');
  await preloadRiders(base);
  const duration = (base.animation.frames - 1) / base.animation.fps;
  const variants = {
    'congela a soltura': [{ start: 3.0, end: 3.6, rate: 0 }],
    'congela o take inteiro': [{ start: 0, end: duration, rate: 0 }],
    'acelera 4x': [{ start: 1.0, end: 2.0, rate: 4 }],
    'congela e acelera': [{ start: 0.5, end: 1.0, rate: 0 }, { start: 2.0, end: 3.0, rate: 4 }],
  };
  for (const [label, speed_windows] of Object.entries(variants)) {
    const spec = { ...base, animation: { ...base.animation, speed_windows } };
    assertSeekConsistency(t, buildScene, spec, label);
    assertAllFinite(buildScene(spec), label);
  }
  const frozen = buildScene({ ...base, animation: { ...base.animation, speed_windows: [{ start: 3.0, end: 3.6, rate: 0 }] } });
  frozen.draw(74);
  const still = snapshot(frozen);
  for (const frame of [78, 82, 86]) {
    frozen.draw(frame);
    assert.equal(snapshot(frozen), still, 'quadros dentro da janela congelada dividem a mesma pose');
  }
  const fps60 = { ...base, animation: { frames: 330, fps: 60 } };
  assertSeekConsistency(t, buildScene, fps60, 'fps 60');
  const at24 = buildScene(base);
  const at60 = buildScene(fps60);
  // O mesmo instante-fonte (fim do take de 24 fps) nos dois fps: a pose é função do tempo-fonte, não do fps.
  at24.draw(base.animation.frames);
  at60.draw(1 + ((base.animation.frames - 1) / base.animation.fps) * fps60.animation.fps);
  assert.deepEqual(at60.getDropObject().position.toArray(), at24.getDropObject().position.toArray(),
    'a pose no mesmo instante-fonte não depende do fps de exibição');
});

test('vizinhança subquadro da soltura e do impacto: contínua, finita e sem penetração persistente', async t => {
  const { buildScene, preloadRiders } = await loadEngine(t);
  const spec = await loadSpec('extreme-transporte');
  await preloadRiders(spec);
  const view = buildScene(spec);
  const release = spec.physics_carry.release_at;
  const impact = release + spec.physics_poses.impact_tick / spec.physics_poses.hz;
  const at = (seconds) => 1 + seconds * spec.animation.fps;
  const box = () => view.getDropObject().position.toArray();
  const step = (center, k) => {
    let largest = 0;
    let previous = null;
    for (let index = k[0]; index <= k[1]; index++) {
      view.draw(at(center + index / 960));
      const position = box();
      assert.ok(position.every(Number.isFinite), 'pose finita em ' + (center + index / 960).toFixed(5) + ' s');
      if (previous) {
        largest = Math.max(largest, Math.hypot(...position.map((value, axis) => value - previous[axis])));
      }
      previous = position;
    }
    return largest;
  };
  // A travessia carry→física não teleporta: passo por subquadro de 1/960 s limitado pela velocidade de caminhada.
  assert.ok(step(release, [-8, 8]) < 0.001, 'fronteira da soltura contínua (< 1 mm por 1/960 s)');
  // O impacto é o trecho mais rápido do take: queda livre de ~4,8 m/s não vira descontinuidade.
  assert.ok(step(impact, [-16, 32]) < 0.008, 'vizinhança do impacto contínua (< 8 mm por 1/960 s)');
  let lowest = Infinity;
  for (let index = -16; index <= 64; index++) {
    view.draw(at(impact + index / 960));
    lowest = Math.min(lowest, box()[1]);
  }
  assert.ok(lowest > -0.012, 'penetração transitória do impacto abaixo de 12 mm');
  view.draw(at(impact + 1));
  const rest = box()[1];
  assert.ok(rest > -0.002, 'repouso sem penetração visível (< 2 mm)');
  // Além do fim da trilha gravada, o clamp segura a pose final do corpo.
  view.draw(10_000);
  const clamped = box();
  view.draw(20_000);
  assert.deepEqual(box(), clamped, 'além do fim da trilha o clamp segura a pose final');
  const last = spec.physics_poses.poses.at(-1);
  assert.ok(Math.abs(clamped[1] - (last[1] - spec.objects[2].scale[2] / 2)) < 0.002,
    'a pose travada é o repouso gravado');
});

test('a exportação consome as poses congeladas da revisão, nunca re-simula', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-frozen-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const spec = await loadSpec('extreme-transporte');
  const specFile = join(folder, 'scene.json');
  await writeFile(specFile, JSON.stringify(spec));
  const readEmbedded = async (out) => {
    const html = await readFile(join(out, 'scene.html'), 'utf8');
    const match = html.match(/<script id="scene-spec" type="application\/json">(.*?)<\/script>/s);
    return JSON.parse(match[1].replaceAll('\\u003c', '<')).physics_poses;
  };
  const fresh = join(folder, 'fresh');
  await run(process.execPath, [join(root, 'scripts/build-preview.mjs'), '--spec', specFile, '--out', fresh]);
  assert.deepEqual(await readEmbedded(fresh), spec.physics_poses,
    'sem --physics, o build simula e embute as mesmas poses');
  const frozenFile = join(folder, 'physics-poses.json');
  const frozen = { ...spec.physics_poses, poses: spec.physics_poses.poses.map((pose, index) => index === 0 ? [999, ...pose.slice(1)] : pose) };
  await writeFile(frozenFile, JSON.stringify(frozen));
  const reused = join(folder, 'reused');
  await run(process.execPath, [join(root, 'scripts/build-preview.mjs'), '--spec', specFile, '--out', reused,
    '--physics', frozenFile]);
  assert.deepEqual(await readEmbedded(reused), frozen, 'com --physics, o build embute o arquivo congelado sem re-simular');
  const written = JSON.parse(await readFile(join(reused, 'physics-poses.json'), 'utf8'));
  assert.deepEqual(written, frozen, 'o physics-poses.json publicado é o congelado');
});
