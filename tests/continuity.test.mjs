import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { engine } from '../scripts/node-scene.mjs';
import { capture } from '../scripts/capture-continuity.mjs';
const runtime = await engine();
const spec = {
  name:'sample',preset:'studio', animation:{fps:24,frames:300,
    speed_windows:[{start:0,end:1,rate:.5},{start:1,end:2,rate:0}],
    editorial_reverse:{start_frame:5,end_frame:21}},
  camera:{location:[3,-4,3],target:[1,0,0],lens:32,keyframes:[{frame:60,location:[1,-4,4],target:[2,0,0],lens:48}]},
  objects:[{id:'block',kind:'cube',location:[0,0,0],rotation_z:5,
    keyframes:[{frame:60,location:[10,3,1],rotation_z:130,pitch:30,roll:-10}]}]
};
function compare(a,b,fa,fb,ids) {
  a.draw(fa); b.draw(fb);
  for (const id of [...ids,null]) {
    const x=id?a.getSceneObject(id):a.camera, y=id?b.getSceneObject(id):b.camera;
    assert.ok(x.position.distanceTo(y.position)<1e-7, id+' position '+fa);
    assert.ok(1-Math.abs(x.quaternion.dot(y.quaternion))<1e-8, id+' rotation '+fa);
  }
  assert.ok(Math.abs(a.camera.getFocalLength()-b.camera.getFocalLength())<1e-6);
}
test('motion preserves the mounted frame sequence, freeze and camera',async()=>{
  const before=structuredClone(spec);
  const {scene,summary}=await capture(spec,6,'video','motion',runtime);
  assert.equal(summary.scene_frame,20);
  assert.equal(summary.truncated,true);
  assert.ok(summary.initial_velocity_m_s.block[0]<0);
  const a=runtime.buildScene(spec), b=runtime.buildScene(scene);
  for(let i=0;i<240;i++) compare(a,b,i<16?20-i:6+i,i+1,['block']);
  assert.deepEqual(spec,before);
});
test('pose stays fixed and scene order bypasses montage',async()=>{
  const {scene}=await capture(spec,6,'scene','pose',runtime);
  compare(runtime.buildScene(spec),runtime.buildScene(scene),6,300,['block']);
  await assert.rejects(capture(spec,300,'scene','motion',runtime),/último/);
  await assert.rejects(capture({...spec,choreography:{actors:['a','b']}},1,'scene','pose',runtime),/Duplicar/);
});
test('saved impacts survive the cut without a second simulation',async()=>{
  const file=new URL('../examples/fio-de-ariadne.json',import.meta.url);
  const src=JSON.parse(await readFile(file));
  src.impact_poses=JSON.parse(execFileSync(process.execPath,['scripts/simulate-impacts.mjs',fileURLToPath(file)]));
  assert.ok(src.impact_poses.vehicle_tracks.azul);
  const {scene}=await capture(src,30,'video','motion',runtime);
  assert.equal(scene.vehicle_impact_response,false);
  const a=runtime.buildScene(src), b=runtime.buildScene(scene);
  for(let i=0;i<68;i++) compare(a,b,30+i,1+i,['azul','coral']);
});
test('a compressed pair of hands holds the peak, releases and can be captured again',async()=>{
  const src=JSON.parse(await readFile(new URL('../examples/contato-palmas.json',import.meta.url)));
  const pose=(await capture(src,49,'video','pose',runtime)).scene;
  const motion=(await capture(src,49,'video','motion',runtime)).scene;
  const nested=(await capture(motion,9,'video','pose',runtime)).scene;
  const a=runtime.buildScene(src), b=runtime.buildScene(pose), c=runtime.buildScene(motion);
  a.draw(49); b.draw(100);
  assert.equal(a.getSoftContactState().compression,.25);
  assert.deepEqual(b.getSoftContactState(),a.getSoftContactState());
  for(let i=0;i<65;i++) {
    a.draw(49+i); c.draw(1+i);
    assert.deepEqual(c.getSoftContactState(),a.getSoftContactState());
  }
  a.draw(57);
  assert.deepEqual(runtime.buildScene(nested).getSoftContactState(),a.getSoftContactState());
});
test('walk and run keep the skeletal phase, including a cut mid-stride',async()=>{
  const src=structuredClone(spec);
  src.objects=['male','female'].map((model,i)=>({id:model,kind:'actor',actor:{model,gait:i?'walk':'run'},
    location:[0,i,0],keyframes:[{frame:100,location:[10,i,0]}]}));
  const a=runtime.buildScene((await capture(src,6,'video','motion',runtime)).scene);
  const b=runtime.buildScene(src);
  const bones=view=>{
    const result=[];
    view.scene.updateMatrixWorld(true);
    view.scene.traverse(node=>{if(node.isBone) result.push(...node.matrixWorld.elements)});
    assert.ok(result.length>1000);
    return result;
  };
  for(const i of [0,4,10,25,75]) {
    a.draw(i+1); b.draw(i<16?20-i:6+i);
    const expected=bones(b);
    assert.ok(bones(a).every((x,j)=>Math.abs(x-expected[j])<1e-7));
  }
});
