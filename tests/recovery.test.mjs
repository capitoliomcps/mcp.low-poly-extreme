import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {engine} from '../scripts/node-scene.mjs';
import {capture} from '../scripts/capture-continuity.mjs';
import {captureBodyState} from '../web/body-state.js';

const source = JSON.parse(await readFile(new URL('../examples/apoio-articulado.json',import.meta.url)));
const runtime = await engine();
await runtime.preloadRiders(source);
const {THREE} = runtime;
const ids = source.soft_contact.actors;

test('recovery leaves one planted foot and restores both rigs after moving backwards',()=>{
  const view = runtime.buildScene(source);
  const feet = () => ids.map(id=>['foot_l','foot_r'].map(n=>{
    const bone = view.getSceneObject(id).getObjectByName(n);
    return bone.getWorldPosition(new THREE.Vector3());
  }));
  const pose = f=>{view.draw(f);return view.getSoftContactState();};
  const direct = pose(73);
  assert.equal(direct.response.step.phase,'back');
  pose(1);
  const rest = feet();
  for (let i=0;i<=192;i++) {
    const state=pose(65+i/8);
    feet().forEach(([l,r],actor)=>{
      assert.ok(l.distanceTo(rest[actor][0])<1e-6);
      const offset = r.clone().sub(rest[actor][1]);
      assert.ok(offset.y>=-1e-6 && offset.y<=.035001);
      assert.ok(Math.abs(offset.z)<1e-6);
      assert.ok(Math.abs(offset.x-(actor?1:-1)*(state.response.step?.back??0))<1e-6);
      assert.ok(Math.abs(offset.y-(state.response.step?.lift??0))<1e-6);
    });
  }
  assert.deepEqual(pose(73),direct);
  assert.equal(pose(77).response.step.phase,'brace');
  assert.equal(pose(84).response.step.phase,'return');
  assert.equal(pose(89).response.step,undefined);
});

test('weak or unreachable pressure cannot trigger a step, even on direct seek',()=>{
  for(const key of ['compression','point']){
    const s=structuredClone(source);
    s.soft_contact[key]=key==='point'?[0,0,2]:.05;
    const view=runtime.buildScene(s);
    view.draw(77);
    assert.equal(view.getSoftContactState().response.step,undefined);
  }
});

for(const mode of ['pose','motion']) test('mid-step '+mode+' cut preserves the 65 bones and foot targets',async()=>{
  const {scene}=await capture(source,73,'video',mode,runtime);
  const a=runtime.buildScene(source), b=runtime.buildScene(scene);
  for(const offset of [0,2,6,10,16,28]){
    a.draw(73+(mode==='pose'?0:offset));b.draw(1+offset);
    assert.deepEqual(a.getSoftContactState().response.step,b.getSoftContactState().response.step);
    for(const id of ids){
      const bones=v=>captureBodyState(v.getSceneObject(id)).bones.flat();
      const x=bones(a), y=bones(b);
      assert.ok(x.every((n,i)=>Math.abs(n-y[i])<1e-6));
    }
  }
});
