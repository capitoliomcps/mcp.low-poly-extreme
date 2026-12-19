import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engine } from '../scripts/node-scene.mjs';
import { cases, checkMotion, compareCosts, comparePose, inspect, resume } from '../scripts/prove-ual-stop.mjs';

const base = JSON.parse(await readFile(new URL('fixtures/ual-stop-24.json',import.meta.url)));
const original = structuredClone(base), rows = cases(base);

test('proof A preserves the reference, marks, IDs and the symmetric half-frame choice', () => {
  assert.deepEqual(base,original);
  assert.equal(new Set(rows.map(r => r.name)).size,20);
  for (const fps of [16,24,25,60]) for (const curve of ['linear','smooth']) {
    const set = rows.filter(r => r.fps === fps && r.curve === curve);
    assert.equal(set.length,fps === 24 ? 4 : 2);
    assert.equal(new Set(set.map(r => r.scene.objects[0].actor.model)).size,2);
    assert.equal(new Set(set.map(r => r.scene.objects[0].id)).size,2);
    for (const {scene} of set) {
      const [actor] = scene.objects, keys = actor.keyframes;
      assert.equal(actor.id,scene.direction.performances[0].actor);
      assert.equal(scene.animation.frames,8*fps);
      assert.equal(actor.interpolation,curve);
      assert.deepEqual(keys.filter(k => k.location[0] === 0).map(k => k.frame),[1+3*fps,1+5*fps]);
      assert.equal(keys.at(-1).frame,8*fps);
      assert.ok(Math.abs(keys.at(-1).location[0]-1.3*(3-1/fps)) < 1e-12);
      if (curve === 'smooth') {
        assert.deepEqual(keys.filter(k => Math.abs(k.location[0]) === .36).map(k => k.frame),
          fps === 25 ? [63,139] : [1+2.5*fps,1+5.5*fps]);
      } else if (fps === 24) assert.deepEqual(keys,base.objects[0].keyframes);
    }
  }
  const variant = cases(base);
  variant[0].scene.objects[0].keyframes[0].location[0] = 8;
  assert.deepEqual(base,original);
  assert.equal(variant[1].scene.objects[0].keyframes[1].location[0],0);
});

test('paired metrics take UI costs from control and compare unrounded medians', () => {
  function record(x) {
    const times = {median:1,p95:x};
    return {withoutRss:{open_ms:2,seek_ms:times,frame_ms:times},
      costs:{build_ms:1,open_ms:99,frame_ms:{p95:99},export_ms:2,export_p95_ms:3,peak_rss_KiB:4,
        html_bytes:1,mp4_bytes:2,evidence_bytes_before_logs:3}};
  }
  const pair = [record(10),record(14)];
  const ref = Object.fromEntries(Object.keys(compareCosts(pair)).map(key =>
    [key,{median:10,alertAbove:12,spreadPct:0}]));
  const result = compareCosts(pair,ref);
  assert.equal(result.open.median,2);
  assert.equal(result.frameP95.median,12);
  assert.equal(result.frameP95.alert,false);
  assert.equal(compareCosts([record(10),record(14.0001)],ref).seekP95.alert,true);
  assert.throws(() => compareCosts([record(2)],ref));
});

test('a moved joint or a shifted beat invalidates camera parity', () => {
  const a = {bones:{foot_l:Array(16).fill(0)},feet:[],phase:0,beat:1,weight:1,seconds:1};
  const b = structuredClone(a);
  b.bones.foot_l[0] = .001;
  assert.throws(() => comparePose(a,b),/matrix/);
  assert.throws(() => comparePose(a,{...a,beat:1.1}),/beat/);
});

const runtime = await engine();
for (const {name,scene,fps} of rows) {
  test(name+' • boundaries, skin, pause, camera, seek, two motion cuts',async t => {
    const data = await inspect(runtime,scene);
    checkMotion(data.summary,fps);
    const dir = await mkdtemp(join(tmpdir(),'proof-a-'));
    try {
      const results = await resume(runtime,scene,data.poses,dir);
      assert.equal(results.length,2);
      for (const result of results) {
        assert.equal(result.error,undefined);
        assert.equal(result.compared,Math.min(240,8*fps-result.cut+1));
      }
      t.diagnostic(JSON.stringify({max:data.summary.max,cuts:results}));
    } finally { await rm(dir,{recursive:true}); }
  });
}
