import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { historicalComparison, sample, selectFoot, startRss, traceWalk, variants } from '../scripts/measure-ual.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const bytes = await readFile(new URL('./fixtures/ual-stop-24.json', import.meta.url));
const scene = JSON.parse(bytes);
const phases = { atriz:0.19415521924383938, ator:0.07208826881833375 };

test('the planning reference is an eight-second lateral take with an unchanged floor and lens', () => {
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    'ea032326724d21ca9eda81c10dc74b3929b30fb384a2b93b4d8eb58de7b179fd');
  assert.deepEqual(scene.animation, { fps: 24, frames: 192 });
  assert.deepEqual([scene.width, scene.height], [960, 540]);
  assert.deepEqual(scene.camera, { location:[0,-9,.95], target:[0,0,.95], lens:32, roll:0 });
  const [actor] = scene.objects;
  assert.equal(actor.interpolation, 'linear');
  assert.deepEqual(actor.location, [-3.9,0,0]);
  assert.deepEqual(actor.keyframes.map(k => [k.frame,...k.location]),
    [[73,0,0,0],[121,0,0,0],[192,3.845833333333333,0,0]]);
});

test('crossed IDs and UAL bodies repeat world samples and report both jumps without locking in the defect', async t => {
  const cases = variants(scene);
  assert.deepEqual(cases.map(s => [s.objects[0].actor.model,s.objects[0].id]), [
    ['universal_female','atriz'], ['universal_female','ator'], ['universal_pro','atriz'], ['universal_pro','ator'],
  ]);
  const runtimes = [await engine(),await engine()];
  const rigs = new Map();
  for (const spec of cases) {
    const restored = structuredClone(spec);
    restored.objects[0].id = 'atriz';
    restored.objects[0].actor.model = 'universal_female';
    assert.deepEqual(restored,scene);
    const a = await sample(runtimes[0],structuredClone(spec));
    const b = await sample(runtimes[1],structuredClone(spec));
    assert.deepEqual(a,b);
    assert.equal(a.phase,phases[a.id]);
    assert.equal(a.rig.names.length,65);
    if (rigs.has(a.model)) assert.equal(a.rig.bind,rigs.get(a.model));
    rigs.set(a.model,a.rig.bind);
    for (const [q,x] of [[1,-3.9],[73,0],[121,0],[192,3.845833]]) {
      assert.deepEqual(a.samples[q].origin,[x,0,0]);
    }
    for (const frame of Object.values(a.samples)) {
      assert.equal(Object.keys(frame.bones).length,65);
      assert.equal(frame.bones.root.length,3);
      assert.equal(frame.bones.pelvis.length,3);
      assert.equal(frame.vertices.length,a.selected.length);
    }
    assert.deepEqual(a.jumps.slice(0,2).map(j => [j.from,j.to]),[[73,74],[120,121]]);
    for (const jump of a.jumps) {
      assert.equal(jump.origin_mm,0);
      const { offsets,xz_mm,median_mm } = jump.feet.l;
      assert.equal(offsets.length,xz_mm.length);
      offsets.forEach((index,i) => {
        const point = a.selected[index];
        assert.match(point.bone,/^(foot|ball)_l$/);
        assert.ok(point.index >= 0 && point.index < a.parts[point.part].count);
        const [x,y,z] = a.samples[jump.from].vertices[index];
        const [u,v,w] = a.samples[jump.to].vertices[index];
        assert.ok(Math.max(Math.abs(y),Math.abs(v)) <= .003);
        assert.ok(Math.abs(xz_mm[i] - 1000 * Math.hypot(x-u,z-w)) < 1e-6);
      });
      t.diagnostic(JSON.stringify({ model:a.model, id:a.id, from:jump.from, to:jump.to,
        pelvis_mm:jump.bones_mm.pelvis, leftXZ_mm:median_mm, count:offsets.length }));
    }
    if (a.model === 'universal_female' && a.id === 'atriz') t.diagnostic(JSON.stringify(historicalComparison(a)));
  }
  assert.equal(new Set(rigs.values()).size,2);
});

test('foot selection uses an inclusive 3 mm band in metres at BOTH instants and the same side', () => {
  const points = ['foot_l','ball_l','foot_r','ball_r','foot_l','foot_r','ball_l','ball_r','hand_l']
    .map((bone,index) => ({ bone, index }));
  const before = [.003, -.003, .001, -.002, .003001, .001, 0, -.003001, 0];
  const after = [-.003, .003, -.003, .003, 0, -.003001, .003001, 0, 0];
  assert.deepEqual(selectFoot(points,'l',before,after), { indices:[0,1,4,6], common:[0,1] });
  assert.deepEqual(selectFoot(points,'r',before,after), { indices:[2,3,5,7], common:[2,3] });
  for (const side of ['l','r']) {
    const a = [0,.004,0,.004,.004,.004,.004,.004,0];
    const b = [.004,0,.004,0,.004,.004,.004,.004,0];
    assert.deepEqual(selectFoot(points,side,a,b).common,[]);
  }
});

test('updateWalk receives the recorded phase and scene clock for each body and ID', async () => {
  const runtime = await engine();
  for (const spec of variants(scene)) {
    const { id } = spec.objects[0];
    await runtime.preloadRiders(spec);
    const view = runtime.buildScene(spec);
    const data = view.getSceneObject(id).children.find(child => child.userData.updateWalk).userData;
    const original = data.updateWalk;
    for (const frame of [1,37,73,74,120,121,122,192,72]) {
      const calls = traceWalk(view,id,[frame]);
      assert.equal(data.updateWalk,original);
      assert.equal(calls.length,1);
      const [{ q, args }] = calls;
      assert.equal(q,frame);
      const distance = 1.3 * (Math.min(q-1,72) + Math.max(q-121,0)) / 24;
      assert.ok(Math.abs(args[0] - distance) < 1e-8);
      const [,moving] = view.getWalkState(id);
      assert.equal(typeof moving,'boolean');
      assert.deepEqual(args.slice(1),[phases[id],moving,'walk',(q-1)/24]);
    }
    const failed = { getSceneObject:() => view.getSceneObject(id), draw:() => { throw Error('interrupted'); } };
    assert.throws(() => traceWalk(failed,id,[1]),/interrupted/);
    assert.equal(data.updateWalk,original);
  }
});

test('RSS reads never overlap, stop drains a pending read and records failures', async () => {
  const samples = [], errors = [];
  let calls = 0, release, started;
  const first = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const stop = startRss('monitor',samples,errors,async () => {
    calls++;
    if (calls === 1) throw Error('ps unavailable');
    started();
    await blocked;
    return 1234;
  },2);
  try {
    await first;
    await delay(12);
    assert.equal(calls,2);
    let drained = false;
    const done = stop().then(() => { drained = true; });
    await delay(5);
    assert.equal(drained,false);
    release();
    await done;
    assert.equal(samples.length,1);
    assert.equal(samples[0][2],1234);
    assert.equal(errors.length,1);
    assert.equal(errors[0].message,'ps unavailable');
    await delay(6);
    assert.equal(calls,2);
  } finally { release(); await stop(); }
});
