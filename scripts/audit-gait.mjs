import { footSide, owner, skins } from '../web/ual-rig.js';
// Independent check of the planted reference on the original meshes. Use --strict in CI.
import {readFileSync} from 'node:fs';
import {Vector3} from 'three';
import {engine} from './node-scene.mjs';
import {createGaitReference} from '../web/gait-reference.js';
import {applySegmentPoses,captureSegments} from '../web/body-segments.js';

// A grid aligned with the pose table can hide acceleration spikes between nodes.
const N=Number(process.argv.find(arg=>arg.startsWith('--samples='))?.slice(10) ?? 240);
if (!Number.isSafeInteger(N) || N<8) throw Error('Use --samples=240 or --samples=960');
const r=await engine();
for (const model of ['universal_pro']) for(const gait of ['walk','run']){
  const scene=JSON.parse(readFileSync(new URL('../examples/marcha-dinamica.json',import.meta.url)));
  delete scene.body_interaction;
  Object.assign(scene.objects[0].actor,{model,gait});
  await r.preloadRiders(scene);
  const view=r.buildScene(scene, new Set(['ator']));
  view.draw(1);
  const group=view.getSceneObject('ator');
  const speed=gait==='run'?3.5:1.3;
  const ref=createGaitReference(group,{gait,speed});
  const soles={L:[],R:[]};
  for(const mesh of skins(group)) for(let i=0;i<mesh.geometry.attributes.position.count;i++){
    const side = footSide(owner(mesh,i));
    if(side) soles[side].push([mesh,i]);
  }
  if(!soles.L.length || !soles.R.length)throw Error('Missing soles');
  const dt=ref.cycle/N;
  let maxSlip=0, maxHeight=0, flight=0, minForce=Infinity, maxFlightError=0;
  const pivot={}, com=[], aerial=[];
  for(let i=-1;i<=N;i++){
    const distance=speed*dt*i;
    const {feet,segments}=ref.frames({position:[distance,0,0],quaternion:[0,0,0,1],distance});
    applySegmentPoses(group,segments);
    const {segments:actual,mass_kg}=captureSegments(group);
    com.push(actual.reduce((v,s)=>v+s.mass_kg*s.center_of_mass[1],0)/mass_kg);
    aerial.push(!feet.L.stance&&!feet.R.stance);
    if(i<0 || i===N)continue;
    if(aerial.at(-1))flight++;
    for(const side of ['L','R']){
      if(!feet[side].stance){delete pivot[side];continue;}
      const pts=soles[side].map(([mesh,k])=>mesh.getVertexPosition(k,new Vector3()).applyMatrix4(mesh.matrixWorld));
      const height=Math.min(...pts.map(v=>v.y));
      maxHeight=Math.max(maxHeight,Math.abs(height));
      // Follow a fixed material point until the heel/toe leaves the floor.
      const old=pivot[side];
      if(old && pts[old.k].y<height+.0001)maxSlip=Math.max(maxSlip,old.p.distanceTo(pts[old.k]));
      else {const k=pts.findIndex(v=>v.y===height);pivot[side]={k,p:pts[k]};}
    }
  }
  let maxForce=-Infinity, peakPhase=null, aboveThree=0, nonPositive=0;
  for(let i=1;i<=N;i++){
    const acc=(com[i-1]+com[i+1]-2*com[i])/dt**2;
    const load=1+acc/9.81; // vertical ground reaction in multiples of body weight
    minForce=Math.min(minForce,load);
    if(load>maxForce){maxForce=load;peakPhase=(i-1)/N;}
    if(load>3)aboveThree++;
    if(load<=0)nonPositive++;
    if(aerial[i-1]&&aerial[i]&&aerial[i+1]) maxFlightError=Math.max(maxFlightError,Math.abs(acc+9.81));
  }
  const ok=maxSlip<=.005 && maxHeight<=.002 && minForce>=-.05 && maxFlightError<=.05 && (gait==='walk'?flight===0 && !aboveThree && !nonPositive:flight/N>=.2);
  console.log(JSON.stringify({model,gait,samples:N,maxForce,peakPhase,aboveThree,nonPositive,maxSlip,maxHeight,flight:flight/N,minForce,maxFlightError,ok}));
  if(!ok && process.argv.includes('--strict'))process.exitCode=1;
  view.dispose?.();
}
