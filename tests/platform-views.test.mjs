import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { engine } from '../scripts/node-scene.mjs';

const runtime = await engine();
const fixture = name => JSON.parse(readFileSync(new URL('fixtures/platform-' + name + '.json', import.meta.url)));
const scene = name => ({ ...fixture(name), ...fixture('cameras') });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const lights = ['platform_dusk_v1', 'platform_diffuse_v1', 'platform_night_v1'];
function save(name, rows) {
  if (process.env.VIEW_METRICS) writeFileSync(join(process.env.VIEW_METRICS, name + '.json'), JSON.stringify(rows));
}
async function build(spec) {
  await runtime.preloadRiders(spec);
  return runtime.buildScene(spec);
}
function pose(view) {
  view.scene.updateMatrixWorld(true);
  const matrices = ['viajante','parceiro'].map(id => {
    const bones = {};
    view.getSceneObject(id).traverse(n => { if (n.isBone) bones[n.name] = n.matrixWorld.toArray(); });
    assert.equal(Object.keys(bones).length, 65);
    return hash(bones);
  });
  const props = view.scene.children.filter(n => n.name && !['viajante','parceiro'].includes(n.name));
  assert.ok(props.some(p => p.name === 'grade'));
  return { matrices, props: hash(props.map(p => [p.name, p.matrixWorld.elements, p.visible])) };
}
function lightState(view) {
  view.scene.updateMatrixWorld(true);
  const sources = view.scene.children.filter(n => n.isLight);
  const key = sources.find(n => n.castShadow);
  key.shadow.updateMatrices(key);
  const direction = key.target.position.clone().sub(key.position).normalize();
  const tip = new runtime.THREE.Vector3(1.05, .997, -.86);
  const floor = tip.addScaledVector(direction, -tip.y / direction.y);
  return {
    sources: sources.map(n => [n.position.toArray(), n.target?.position.toArray(), n.color.getHex(),
      n.groundColor?.getHex(), n.intensity, n.distance]),
    shadow: key.shadow.matrix.toArray(), floor: [floor.x,-floor.z,floor.y],
    uv: floor.applyMatrix4(key.shadow.matrix).toArray(), exposure: view.getExposure(),
  };
}
const near = (x,y) => assert.ok(Math.abs(x-y) < 1e-9, x + ' vs ' + y);
function same(a,b) { a.forEach((x,i) => near(x,b[i])); }
function read(view,q,id) {
  const options = view.draw(q,'camera:' + id);
  return { ...view.getCameraPose(), ...options };
}
for (const variant of ['yes','no']) {
  test(variant + ' • five named cameras AB/BA, two optical variants, one world per sample', async () => {
    const spec = scene(variant), before = hash(spec);
    const [view, control] = await Promise.all([build(spec),build(fixture(variant))]);
    const keys = spec.cameras.map(c => c.id);
    assert.deepEqual(keys.slice(0,5).map(id => read(view,1,id).lens),[46,40,58,50,85]);
    const rows = [];
    for (let q=1; q<=240; q++) {
      control.draw(q);
      const expected = pose(control);
      const shots = {};
      for (const id of [...keys,...keys.toReversed()]) {
        const shot = read(view,q,id);
        assert.deepEqual(pose(view),expected);
        if (shots[id]) assert.deepEqual(shot,shots[id]);
        shots[id] = shot;
      }
      const counts = view.getEvaluationCounts();
      assert.deepEqual(counts,{world:q, actors:2*q, cameras:6+14*q});
      const { geral, recusa, avanco, zoom } = shots;
      const u = Math.max(0,Math.min(1,(q-169)/67));
      const x = -.7 + 1.65*(3*u**2-2*u**3);
      same(geral.location,[x,-8.6,1.42]);
      same(geral.target,[x,0,1.1]);
      near(geral.lens,46);
      const t = Math.max(0,Math.min(1,(q-85)/20));
      const r = 1.19-.19*(10*t**3-15*t**4+6*t**5);
      same(recusa.location,[2.64,-1.77,1.59]);
      same(avanco.location,recusa.target.map((p,i)=>p+(recusa.location[i]-p)*r));
      same(zoom.location,[3.2632,-2.0303,1.6147]);
      same(avanco.target,recusa.target);
      same(zoom.target,recusa.target);
      near(avanco.lens,85);
      near(zoom.lens,85*1.19/r);
      near(avanco.focus/avanco.lens,zoom.focus/zoom.lens);
      rows.push({ q,...expected,counts,shots });
    }
    save(variant,rows);
    for (const q of [105,69,119,95,96,236,169,168,95]) {
      for (const id of keys.toReversed()) {
        assert.deepEqual(read(view,q,id),rows[q-1].shots[id]);
        assert.deepEqual(pose(view).matrices,rows[q-1].matrices);
      }
    }
    assert.equal(hash(spec),before);
  });
}

test('world lights • stable directions, shadow projection and material identities', async () => {
  const spec = scene('no'), view = await build(spec);
  read(view,105,'recusa');
  const before = pose(view), clips = ['viajante','parceiro'].map(id => view.getDirectedState(id));
  const materials = new Map();
  view.scene.traverse(node => { if (node.material) materials.set(node,[node.material,hash(node.material)]); });
  const rigs = {};
  for (const light of [...lights,lights[0]]) {
    view.setWorldLighting(light);
    const state = lightState(view);
    for (const id of spec.cameras.map(c => c.id)) {
      read(view,105,id);
      assert.deepEqual(lightState(view),state);
      assert.deepEqual(pose(view),before);
      assert.deepEqual(['viajante','parceiro'].map(id => view.getDirectedState(id)),clips);
      for (const [node,[material,digest]] of materials) {
        assert.equal(node.material,material);
        assert.equal(hash(node.material),digest);
      }
    }
    if (rigs[light]) assert.deepEqual(rigs[light],state);
    rigs[light]=state;
    assert.ok(state.uv.every(n => n>0 && n<1));
    near(state.floor[2],0);
  }
  assert.deepEqual(Object.values(rigs).map(r=>r.exposure),[1.14,1.03,.97]);
  assert.deepEqual(Object.values(rigs).map(r=>r.sources[0][0]),[[-5,6,-5],[7,20,11],[-5,4,-6]]);
  assert.equal(new Set(Object.values(rigs).map(r=>hash(r.shadow))).size,3);
  assert.equal(view.getEvaluationCounts().world,2);
  assert.throws(()=>view.setWorldLighting('platform_night_v2'),/indisponível/);
  assert.deepEqual(lightState(view),rigs[lights[0]]);
  save('lights',rigs);
});

test('independent focus, blur, event clock and fractional travel', async () => {
  const spec=scene('yes');
  const camera=spec.cameras.find(c=>c.id==='recusa');
  spec.cameras.push({...camera,id:'focus',focus_distance:5,depth_of_field:.7});
  const view=await build(spec);
  const {focus,blur,...fixed}=read(view,95,'recusa');
  assert.equal(blur,0);
  assert.notEqual(focus,5);
  assert.deepEqual(read(view,95,'focus'),{...fixed,focus:5,blur:.7});
  assert.equal(view.getEvaluationCounts().world,2);
  assert.equal(view.setGroundPath('camera:geral',{}),false);
  near(read(view,202.5,'geral').location[0],.125);
  near(read(view,90.5,'zoom').lens,85*1.19/(1.19-.19*(10*.275**3-15*.275**4+6*.275**5)));
  spec.cameras.find(c=>c.id==='zoom').event_move={kind:'zoom',event:'saida',duration_s:20/24,ratio:1.19};
  const shifted=await build(spec);
  near(read(shifted,169,'zoom').lens,85);
  near(read(shifted,189,'zoom').lens,101.15);
  for (const patch of [{event:'absent'},{duration_s:5},{ratio:4},{kind:'unknown'}]) {
    const invalid=structuredClone(spec);
    Object.assign(invalid.cameras.find(c=>c.id==='zoom').event_move,patch);
    assert.throws(()=>runtime.buildScene(invalid),/câmera/);
  }
});

test('old presets still follow legacy targets, and authored sources stay fixed', () => {
  for (const lighting of ['clay','golden_hour','overcast','cinematic',...lights]) {
    const view=runtime.buildScene({preset:'studio',lighting,objects:[],animation:{frames:2,fps:24},
      camera:{location:[0,-6,2],target:[0,0,1],lens:40,keyframes:[{frame:2,location:[1,-6,2],target:[1,0,1]}]}});
    const key=view.scene.children.find(n=>n.isLight && n.castShadow);
    const start=key.position.clone();
    view.draw(2);
    if (lights.includes(lighting)) assert.deepEqual(key.position,start);
    else {
      near(key.position.x,start.x+1);
      assert.throws(()=>view.setWorldLighting(lights[0]),/legado/);
    }
  }
});

test('raw event zoom uses the schema default even in studio, preserving legacy defaults', async () => {
  const spec=scene('yes');
  const zoom=spec.cameras.find(c=>c.id==='zoom');
  delete zoom.lens;
  zoom.event_move.ratio=7;
  delete spec.cameras.find(c=>c.id==='dupla').lens;
  const view=await build(spec);
  assert.equal(read(view,85,'zoom').lens,32);
  assert.equal(read(view,105,'zoom').lens,224);
  assert.equal(read(view,85,'dupla').lens,36);
  for (const move of [null,{...zoom.event_move,ratio:1.19}]) {
    spec.camera.event_move=move;
    assert.throws(()=>runtime.buildScene(spec),/nomeada/);
  }
});
