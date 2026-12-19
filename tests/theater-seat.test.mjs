import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capture } from '../scripts/capture-continuity.mjs';
import { engine } from '../scripts/node-scene.mjs';
import { mannequinAssets } from '../web/actor-mode.js';
import fixture from './fixtures/theater-seat.json' with { type: 'json' };

const object = (scene, id) => scene.objects.find(o => o.id === id);
const spec = 'tests/fixtures/theater-seat.json';
const evidence = process.env.UAL_SEAT_EVIDENCE;
const binding = scene => object(scene, 'ele').actor.seat_exit;

test('only the pinned local Pro variant, a free male and five fixed, distinct surfaces', () => {
  assert.equal(mannequinAssets(fixture).seatExit, true);
  for (const change of [
    s => { binding(s).clip = 'ual1/Sitting_Exit'; },
    s => { binding(s).clip = binding(s).clip.replace('in_place', 'rm'); },
    s => { binding(s).last = 129; },
    s => { binding(s).seat = 'encosto'; },
    s => { binding(s).floor = 'unknown'; },
    s => { object(s,'ele').actor.model = 'universal_female'; },
    s => { object(s,'ele').actor.motion = 'Idle_Loop'; },
    s => { object(s,'encosto').keyframes = [{ frame: 12 }]; },
  ]) {
    const scene = structuredClone(fixture);
    change(scene);
    assert.throws(() => mannequinAssets(scene), /Sitting_Exit/);
  }
});

test('a linked actor or surface cannot fly or be continued without its performance', async () => {
  const fly = object_id => ({ ...fixture, flight: { object_id, velocity:[1,0,0] } });
  for (const id of ['ele','assento','encosto','braco-esq','braco-dir','piso']) {
    assert.throws(() => mannequinAssets(fly(id)), /Sitting_Exit/);
  }
  assert.equal(mannequinAssets(fly('faixa')).seatExit,true);
  const solo = { ...fixture, objects:fixture.objects.filter(o => o.id !== 'ela') };
  await assert.rejects(capture(solo,159,'scene','pose'), /Duplicar/);
});

test('missing dependency fails both scene providers and leaves the 24 untouched', async t => {
  const tmp = await mkdtemp(join(tmpdir(),'seat-missing-'));
  t.after(() => rm(tmp,{recursive:true,force:true}));
  const api = await engine(), before = process.env.LOW_POLY_LIBRARY_DIR;
  try {
    process.env.LOW_POLY_LIBRARY_DIR = tmp;
    await assert.rejects(api.preloadRiders(fixture), /Sitting_Exit.*ausente/);
    assert.throws(() => execFileSync(process.execPath,['scripts/build-preview.mjs','--spec',spec,'--out',tmp],
      {stdio:'pipe'}), /Sitting_Exit.*ausente/);
    assert.equal(existsSync(join(tmp,'scene.html')),false);
    const legacy = structuredClone(fixture);
    delete object(legacy,'ele').actor.seat_exit;
    await api.preloadRiders(legacy);
    api.buildScene(legacy).draw(10);
    assert.throws(() => api.resolveDirectedClip(binding(fixture).clip), /indisponível/);
    assert.throws(() => api.buildScene(fixture), /Sitting_Exit/);
  } finally {
    if (before === undefined) delete process.env.LOW_POLY_LIBRARY_DIR;
    else process.env.LOW_POLY_LIBRARY_DIR = before;
  }
});

// Independent triangle/box SAT check: a thin edge may cross between skin
// vertices. The fixture's boxes are axis-aligned, including the rear plinth.
function triangles(view, T) {
  const boxes = ['assento','encosto','braco-esq','braco-dir','base'].map(id => {
    assert.equal(view.getSceneObject(id).rotation.y, 0);
    return { id, box: new T.Box3().setFromObject(view.getSceneObject(id)) };
  });
  const meshes = [];
  view.getSceneObject('ele').traverse(m => {
    if (!m.isSkinnedMesh) return;
    const verts = Array.from({length:m.geometry.attributes.position.count}, () => new T.Vector3());
    const index = m.geometry.index?.array ?? verts.map((_,i) => i);
    meshes.push({m, verts, index});
  });
  assert.equal(meshes.length, 2);
  const tri = new T.Triangle(), bounds = new T.Box3();
  return () => {
    for (const {m, verts, index} of meshes) {
      verts.forEach((p,i) => m.getVertexPosition(i,p).applyMatrix4(m.matrixWorld));
      for (let i=0; i<index.length; i+=3) {
        tri.a = verts[index[i]];
        tri.b = verts[index[i+1]];
        tri.c = verts[index[i+2]];
        bounds.makeEmpty().expandByPoint(tri.a).expandByPoint(tri.b).expandByPoint(tri.c);
        for (const {id,box} of boxes) {
          if (box.intersectsBox(bounds) && box.intersectsTriangle(tri)) return id;
        }
      }
    }
  };
}

test('local seating rehearsal • whole mesh at 24 Hz plus quarter frames and every source key', async t => {
  const api = await engine();
  const local = process.env.LOW_POLY_LIBRARY_DIR ?? 'LOW_POLY_LIBRARIES';
  if (!evidence && !existsSync(join(local,'Universal Animation Library[Pro]','Unreal-Godot','UAL1.glb'))) {
    await assert.rejects(api.preloadRiders(fixture), /Sitting_Exit/);
    return t.skip('Local source absent. Refusal only, no contact evidence.');
  }
  await api.preloadRiders(fixture);
  const view = api.buildScene(fixture), check = triangles(view,api.THREE);
  const times = new Set(Array.from({length:180},(_,i) => i+1));
  for (let q=124; q<=164; q+=.25) times.add(q);
  for (let i=0; i<32; i++) times.add(129+30*i/31);
  const samples = [], worst = {}, snapshot = new Map();
  const pos = name => view.getSceneObject('ele').getObjectByName(name).getWorldPosition(new api.THREE.Vector3()).toArray();
  for (const q of [...times].sort((a,b) => a-b)) {
    view.draw(q);
    const state = view.getSeatState();
    assert.equal(state.loadVerified,false);
    assert.deepEqual(state.issues,[], 'Q'+q);
    assert.equal(check(), undefined, 'triangle intersects chair Q'+q);
    assert.equal(state.feet[0].state,'plant');
    for (const f of state.feet) {
      assert.ok(f.clearance >= -.003);
      if (f.state === 'plant') assert.ok(f.drift <= .01 && Math.abs(f.gap) <= .003);
    }
    for (const [region,parts] of Object.entries(state.distances)) {
      for (const [id,near] of Object.entries(parts)) {
        const key = region+'/'+id;
        if (!worst[key] || near.gap < worst[key].gap) worst[key] = { q, ...near };
      }
    }
    const row = {...state, head:pos('Head'), pelvis:pos('pelvis')};
    snapshot.set(q,row);
    samples.push(row);
  }
  assert.ok(snapshot.get(129).seatGap <= .003 && snapshot.get(159).seatGap > .03);
  assert.ok(snapshot.get(138).head[0] - snapshot.get(129).head[0] > .3);
  assert.ok(snapshot.get(159).pelvis[1] - snapshot.get(129).pelvis[1] > .3);
  for (const q of [159,1,141.5,138,129,180,132]) {
    view.draw(q);
    assert.deepEqual({...view.getSeatState(), head:pos('Head'), pelvis:pos('pelvis')}, snapshot.get(q));
  }
  const moved = structuredClone(fixture);
  for (const id of ['assento','encosto','braco-esq','braco-dir','base']) object(moved,id).location[0] += .17;
  const bad = api.buildScene(moved);
  bad.draw(159);
  const failure = bad.getSeatState();
  assert.ok(failure.issues.some(i => i.region === 'legs' && i.surface === 'assento' && i.gap < -.005));
  const retimed = structuredClone(fixture);
  Object.assign(binding(retimed),{ first:30,last:60 });
  const other = api.buildScene(retimed);
  other.draw(39);
  assert.deepEqual(other.getSeatState().distances,snapshot.get(138).distances);
  for (const [player, start] of [[view,129],[other,30]]) {
    const edge = start + 30*20/31;
    for (const [q, state] of [[edge-.000001,'plant'],[edge,'plant'],[edge+.000001,'swing'],[start+30,'plant']]) {
      player.draw(q);
      assert.equal(player.getSeatState().feet[1].state,state,'Q'+q);
    }
  }
  const reports = [];
  for (const degrees of [0,37]) for (const shift of [0,.008,.17]) {
    const scene = structuredClone(fixture), angle = degrees*Math.PI/180;
    const c = Math.cos(angle), s = Math.sin(angle);
    for (const id of ['ele','assento','encosto','braco-esq','braco-dir','base']) {
      const o = object(scene,id);
      const [x,y,z] = o.location, dx = id === 'ele' ? x : x+shift;
      o.location = [c*dx-s*y,s*dx+c*y,z];
      o.rotation_z = degrees;
    }
    const player = api.buildScene(scene);
    for (let q=131.5; q<=133.5; q+=1/16) {
      player.draw(q);
      const {issues,feet} = player.getSeatState();
      const hits = issues.filter(i => i.triangles);
      reports.push({degrees,shift,q,hits});
      if (!shift) assert.deepEqual(issues,[]);
      else assert.ok(hits.length,JSON.stringify({degrees,shift,q}));
      if (shift === .008 && [131.5,132,133,133.5].includes(q)) {
        assert.equal(hits[0].surface,'assento');
        assert.equal(hits[0].triangles,Number.isInteger(q) ? 4 : 2);
      }
      assert.ok(feet.every(f => f.drift <= .01 && Math.abs(f.clearance) <= .003));
    }
  }
  if (evidence) await writeFile(join(evidence,'orientation.json'),JSON.stringify(reports));
  // A cached successful load must not rescue a failed re-open.
  api.setUniversalAssetProvider(async () => new Uint8Array([1, 2, 3]));
  await assert.rejects(api.preloadRiders(fixture), /Sitting_Exit.*SHA-256/);
  assert.throws(() => api.buildScene(fixture), /Sitting_Exit/);
  if (evidence) await writeFile(join(evidence,'contacts.json'), JSON.stringify({
    units:'m', triangleIntersections:0, worst, samples, shiftedByX:.17, failure
  })+'\n');
});
