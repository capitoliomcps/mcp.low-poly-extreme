// EXT-020-10. Compare actual take revisions when supplied by the integration run.
// The standalone regression uses the checked-in acting and camera contracts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { engine } from '../scripts/node-scene.mjs';

const directory = process.env.PLATFORM_REPLAY;
const json = path => JSON.parse(readFileSync(path));
const fixture = name => json(new URL('fixtures/' + name + '.json', import.meta.url));
const digest = data => createHash('sha256').update(data).digest('hex');

function source(variant) {
  if (!directory) return { ...fixture('platform-' + variant), ...fixture('platform-cameras') };
  const file = name => join(directory, variant, name);
  const scene = json(file('scene.json'));
  const manifest = json(file('take-manifest.json'));
  assert.equal(manifest.viewer_sha256, digest(readFileSync(file('scene.html'))));
  assert.deepEqual(json(file('take-receipt.json')).manifest, manifest);
  assert.deepEqual(manifest.coverage, scene.direction.coverage);
  if (variant === 'no') {
    const previous = json(join(directory, 'yes', 'take-manifest.json'));
    assert.equal(manifest.parent_revision, previous.revision);
    assert.equal(manifest.scene_id, previous.scene_id);
    assert.equal(manifest.operations[0].type, 'replace_performance');
  }
  return scene;
}

function bones(view, actor) {
  const matrices = {};
  view.getSceneObject(actor).traverse(node => {
    if (node.isBone) matrices[node.name] = node.matrixWorld.toArray();
  });
  assert.equal(Object.keys(matrices).length, 65);
  return matrices;
}

test('one call, identical partner and route across the answer and its incoming blend', async () => {
  const runtime = await engine();
  const scenes = ['yes', 'no'].map(source);
  const views = [];
  for (const scene of scenes) {
    await runtime.preloadRiders(scene);
    views.push(runtime.buildScene(scene));
  }
  assert.deepEqual(scenes[0].objects, scenes[1].objects);
  assert.deepEqual(scenes[0].direction.bindings, scenes[1].direction.bindings);
  assert.deepEqual(scenes[0].cameras, scenes[1].cameras);
  const changes = [], calls = [], samples = [];
  for (let q = 1; q <= 240; q++) {
    const [yes, no] = views.map(view => {
      view.draw(q);
      view.scene.updateMatrixWorld(true);
      const state = view.getDirectedState('viajante');
      return { partner: bones(view, 'parceiro'), traveler: bones(view, 'viajante'),
        call: view.getDirectedState('parceiro'), route: state.pose, feet: state.transition };
    });
    assert.deepEqual(yes.partner, no.partner);
    assert.deepEqual(yes.call, no.call);
    assert.deepEqual(yes.route, no.route);
    assert.deepEqual(yes.feet, no.feet);
    if (yes.call.performance.clip === 'ual2/Idle_Rail_Call') {
      assert.equal(yes.call.performance.seconds, (q - 37) / 24);
      calls.push(q);
    }
    const [partner, a, b] = [yes.partner, yes.traveler, no.traveler].map(m => digest(JSON.stringify(m)));
    if (a !== b) changes.push(q);
    samples.push({ q, partner, yes: a, no: b, call: yes.call.performance, x: yes.route.location[0] });
  }
  assert.deepEqual(calls, Array.from({ length: 60 }, (_, i) => 37 + i));
  assert.ok(changes.every(q => q >= 83 && q <= 144));
  assert.ok(changes.includes(105) && changes.includes(119));
  assert.ok(samples.slice(72, 169).every(s => Math.abs(s.x + .8) < 1e-12));
  assert.ok(samples[169].x > -.8);
  if (directory) writeFileSync(join(directory, 'matrices.json'), JSON.stringify({ calls, changes, samples }));
});

test('same response by cut, then different acting under identical duet coverage', () => {
  const shots = fixture('platform-edits');
  const camera = name => Array.from({ length: 240 }, (_, i) => {
    const [shot, ...extra] = shots[name].filter(s => s.first <= i + 1 && s.last >= i + 1);
    assert.equal(extra.length, 0);
    return shot.camera_id;
  });
  const first = camera('Gesto-yes'), delayed = camera('Atraso-yes');
  assert.deepEqual(first.flatMap((v, i) => v === delayed[i] ? [] : [i + 1]),
    Array.from({ length: 24 }, (_, i) => i + 73));
  assert.deepEqual(camera('Dupla-yes'), camera('Dupla-no'));
  for (const [start, end, lens] of [[73, 84, 50], [85, 144, 85]]) {
    const shot = shots['Gesto-no'].find(s => s.first === start && s.last === end);
    assert.equal(source('no').cameras.find(c => c.id === shot.camera_id).lens, lens);
  }
});
