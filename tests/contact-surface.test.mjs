import {captureBodyState} from "../web/body-state.js";
import {captureSegments} from "../web/body-segments.js";
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Vector3} from 'three';
import {engine} from '../scripts/node-scene.mjs';
import {contactSurface} from '../web/contact-surface.js';
import {pairSupport,supportPoint} from '../web/pair-support.js';

const spec=JSON.parse(readFileSync(new URL('../examples/apoio-multiplo.json',import.meta.url)));
const ids=spec.body_interaction.actors;
delete spec.body_interaction;
const runtime=await engine();
await runtime.preloadRiders(spec);

for (const id of ids) test('combined contact surface, seams, release and floor on '+id,()=>{
  const view=runtime.buildScene(spec, new Set(ids));
  const actors=ids.map(actor=>view.getSceneObject(actor));
  view.draw(1);
  pairSupport(actors,supportPoint(ids.map(key=>spec.objects.find(o=>o.id===key))),'brace')();
  const body=view.getSceneObject(id);
  let mesh;
  body.traverse(o=>{if(o.isSkinnedMesh && o.material.name==='M_Main') mesh=o;});
  const surface=contactSurface(body,id);
  const {position,normal,skinIndex}=mesh.geometry.attributes;
  const world=i=>mesh.getVertexPosition(i,new Vector3()).applyMatrix4(mesh.matrixWorld);
  const points=Array.from({length:position.count},(_,i)=>world(i));
  const bind=position.array.slice(),normals=normal.array.slice();
  const patches=Object.entries({hand_l:'palmL',hand_r:'palmR',lowerarm_r:'forearmR',
      upperarm_l:'shoulderL',foot_l:'footL'}).map(([bone,region],i)=>{
    const v=points.findIndex((_,j)=>mesh.skeleton.bones[skinIndex.getX(j)].name===bone);
    assert.ok(v>=0,bone);
    return {id:'c'+i,v,a:id+'/'+region,
      b:'other/thorax',point:points[v].toArray(),depth_m:[.003,0],normal:[1,0,0]};
  });
  surface.solve(patches);
  for(const {v,a} of patches) assert.ok(Math.abs(world(v).x-points[v].x+.003)<1e-6,a);
  const pos=position.array.slice(), n=normal.array.slice();
  assert.notDeepEqual(n,normals);
  surface.solve([...patches].reverse());
  assert.deepEqual(position.array,pos);
  assert.deepEqual(normal.array,n);
  const seams=new Map();
  points.forEach((p,i)=>{
    const key=skinIndex.getX(i)+'/'+bind.slice(i*3,i*3+3).join();
    const delta=world(i).sub(p);
    if(seams.has(key)) assert.ok(delta.distanceTo(seams.get(key))<1e-7);
    seams.set(key,delta);
  });
  surface.solve([...patches,{...patches[0],id:'extra'}]);
  const v=patches[0].v;
  assert.ok(Math.abs(world(v).x-points[v].x+.004)<1e-6);
  surface.reset();
  assert.deepEqual(position.array,bind);
  assert.deepEqual(normal.array,normals);
  body.position.y-=Math.min(...points.map(p=>p.y))+.002;
  body.updateMatrixWorld(true);
  const floor=surface.solve(patches);
  assert.ok(floor.compression>.0019 && floor.penetration<1e-6);
  assert.ok(Math.min(...points.map((_,i)=>world(i).y))>-1e-6);
  assert.ok(Math.abs(world(v).x-points[v].x+.003)<1e-6);
});

test('bilateral support returns the same bones, normals and vertices at each frame',()=>{
  const scene=structuredClone(spec);
  const reference=runtime.buildScene(scene, new Set(ids));
  const objects=ids.map(id=>reference.getSceneObject(id));
  const support=pairSupport(objects,supportPoint(ids.map(key=>scene.objects.find(o=>o.id===key))),'brace');
  reference.draw(1);
  support();
  const poses=objects.map(obj=>captureSegments(obj).segments.flatMap(s=>[...s.position,...s.quaternion]));
  const samples=Array.from({length:181},(_,i)=>({phases:['support','support'],force_n:i?5:0,
    contacts:i>0 && i<80?[{id:'r',a:ids[0]+'/palmR',b:ids[1]+'/palmL',normal:[1,0,0],
       point:[0,1.32,.18],depth_m:[.003,.003],state:'stick',force_n:5}]:[]}));
  scene.body_interaction={actors:ids,at:1,multicontact:{gesture:'brace'},track:{samples,
    point:[0,0,1.32],tracks:Object.fromEntries(ids.map((id,i)=>[id,{frames:samples.map(()=>poses[i])}]))}};
  const viewer=runtime.buildScene(scene);
  const snapshot=f=>{
    viewer.draw(f);
    return ids.map(id=>{
      const obj=viewer.getSceneObject(id);
      let mesh;
      obj.traverse(n=>{if(n.isSkinnedMesh && n.material.name==='M_Main') mesh=n;});
      const {position,normal}=mesh.geometry.attributes;
      return {rig:captureBodyState(obj),positions:position.array.slice(),normals:normal.array.slice()};
    });
  };
  const rest=snapshot(1), start=snapshot(17), loaded=snapshot(22);
  assert.notDeepEqual(loaded[0].positions,rest[0].positions);
  assert.deepEqual(snapshot(65),start);
  assert.deepEqual(snapshot(22),loaded);
  assert.deepEqual(snapshot(1),rest);
});
