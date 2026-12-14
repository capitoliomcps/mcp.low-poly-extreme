import {engine} from './node-scene.mjs';
import {segments} from '../web/stance.js';
import {predictBalance} from '../web/dynamic-balance.js';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

export async function inspectWalk(spec,id) {
  const actor=spec.objects.find(o=>o.id===id);
  if(spec.preset!=='studio'||!['male','female'].includes(actor?.actor?.model)||actor.actor.motion ||
      spec.soft_contact?.actors.includes(id)) throw Error('Selecione um manequim original em marcha no Estúdio.');
  const r=await engine();
  const input=structuredClone(spec);
  input.animation.speed_windows=[];
  delete input.animation.editorial_reverse;
  await r.preloadRiders(input);
  const view=r.buildScene(input), root=view.getSceneObject(id);
  let mesh;
  root.traverse(o=>{if(o.isSkinnedMesh)mesh=o});
  const bones=mesh.skeleton.bones;
  const vec=()=>new r.THREE.Vector3();
  const soles=['L','R'].map(side=>{
    const indices=[];
    const {skinIndex,skinWeight}=mesh.geometry.attributes;
    for(let i=0;i<skinIndex.count;i++)for(let j=0;j<4;j++){
      if(skinWeight.getComponent(i,j)>.5 && bones[skinIndex.getComponent(i,j)].name==='foot'+side) indices.push(i);
    }
    if(!indices.length) throw Error('Sola ausente.');
    return {side,indices};
  });
  function sample(frame){
    view.draw(frame);
    root.updateMatrixWorld(true);
    const center=vec();
    for(const [a,b,w] of segments) for(const name of [a,b])
      center.addScaledVector(root.getObjectByName(name).getWorldPosition(vec()),w/2);
    const feet=measureFeet();
    const low=Math.min(...feet.map(f=>f.min_z));
    // Virtual grounding for the gait predictor only. Keep the measured gap
    // for diagnostics and never ground an airborne run or a raised actor.
    const lift=actor.actor.gait!=='run' && Math.abs(root.position.y)<1e-6 ? -low : 0;
    return {center:[center.x,-center.z,center.y+lift],feet,lift};
  }
  function measureFeet(){
    return soles.map(({side,indices})=>{
      const box=new r.THREE.Box3();
      for(const i of indices)box.expandByPoint(mesh.localToWorld(mesh.getVertexPosition(i,vec())));
      const p=box.getCenter(vec());
      return {side,xy:[p.x,-p.z],min_z:box.min.y};
    });
  }
  return (frame,options)=>{
    if(!Number.isFinite(frame)||frame<1||frame>view.frames) throw Error('Quadro-fonte inválido.');
    const h=view.fps/240, from=Math.max(1,frame-h),to=Math.min(view.frames,frame+h);
    const prev=sample(from).center,next=sample(to).center,{center,feet,lift}=sample(frame);
    const velocity=next.map((x,i)=>(x-prev[i])*view.fps/(to-from));
    const state={center,velocity,feet,scale:root.getWorldScale(vec()).x};
    const grounded=feet.map(f=>({...f,min_z:f.min_z+lift}));
    return {frame,...state,virtual_lift_m:lift,...predictBalance({...state,feet:grounded},options)};
  };
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [path,id,frame,flag]=process.argv.slice(2);
  const read=await inspectWalk(JSON.parse(await readFile(path,'utf8')),id);
  console.log(JSON.stringify(read(Number(frame),{blocked:flag==='--blocked'})));
}
