import R from '@dimforge/rapier3d-compat';
import {readFile} from 'node:fs/promises';
import {engine} from './node-scene.mjs';
import {inspectWalk} from './check-balance.mjs';
import {captureSegments,segmentTransition} from '../web/body-segments.js';
import {Quaternion,Vector3} from 'three';

const spec=JSON.parse(await readFile(process.argv[2],'utf8'));
const {actor,at,activation,friction,foot,drive,allow_step}=spec.fall;
delete spec.fall;
spec.animation.speed_windows=[];
delete spec.animation.editorial_reverse;
const runtime=await engine();
await runtime.preloadRiders(spec);
const view=runtime.buildScene(spec, new Set([actor]));
const root=view.getSceneObject(actor);
const state=segmentTransition(root,t=>view.draw(1+t*view.fps),at);
const walk=view.getWalkState(actor) ?? [0,false];
// Sample the UAL limbs eight times between baked frames to resolve the
// fast forearm and head contacts without changing the 60 Hz track format.
const hz = 480, substeps = hz / 60;
const ticks=Math.ceil(((view.frames-1)/view.fps-at)*60)*substeps;
if(allow_step && walk[1] && ticks>=.6*hz){
  const read=await inspectWalk(spec,actor,new Set([actor]));
  const estimate=read(1+at*view.fps,{delay:.24-.12*(drive?.legs??activation)});
  if(estimate.phase==='step'){
    // Preserve the authored free step, easing the route clock to a stop.
    const frames=[];
    const duration=.6;
    const walker=root.children.find(c=>c.userData.updateWalk);
    const bones=[];
    root.traverse(b=>{if(b.isBone)bones.push(b)});
    walker.userData.updateWalk(0,0,false);
    const rest=bones.map(b=>[b.position.clone(),b.quaternion.clone()]);
    for(let i=0;i<=ticks;i+=substeps){
      const t=Math.min(i/hz,duration);
      view.draw(1+(at+t-t*t/(2*duration))*view.fps);
      const u=t/duration, weight=u*u*(3-2*u);
      bones.forEach((b,k)=>{
        b.position.lerp(rest[k][0],weight);
        b.quaternion.slerp(rest[k][1],weight);
      });
      const {segments}=captureSegments(root);
      frames.push(segments.flatMap(s=>[...s.position,...s.quaternion]));
    }
    process.stdout.write(JSON.stringify({walk,frames,outcome:'step'}));

  } else await fall();
} else await fall();

async function fall(){
await R.init();
const world=new R.World({x:0,y:-9.81,z:0});
world.timestep=1/hz;
world.numSolverIterations=24;
world.createCollider(R.ColliderDesc.cuboid(500,.1,500).setTranslation(0,-.1,0).setFriction(friction).setCollisionGroups(0x00010002));
const parts=new Map(), itemDrive=new Map();
const vec=a=>new Vector3(...a);
const rot=b=>new Quaternion().copy(b.rotation());
const xyz=v=>[v.x,v.y,v.z];
for(const s of state.segments){
 const b=world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(...s.position)
  .setRotation(new Quaternion(...s.quaternion)).setAngularDamping(1.4).setCcdEnabled(true));
 world.createCollider(R.ColliderDesc.cuboid(...s.box.half_extents).setTranslation(...s.box.center)
  .setMass(s.mass_kg).setCollisionGroups(0x00020001).setFriction(friction),b);
 b.setLinvel(vec(s.linear_velocity),true);
 b.setAngvel(vec(s.angular_velocity),true);
 const parent=parts.get(s.parent)?.b;
 const item={b,parent};
 if(parent){
   const anchor=vec(s.position).sub(parent.translation()).applyQuaternion(rot(parent).invert());
   world.createImpulseJoint(R.JointData.spherical(anchor,new Vector3()),parent,b,true);
   item.rest=rot(parent).invert().multiply(rot(b));
   item.mass=Math.min(parent.mass(),b.mass());
 }
 const region=/arm|hand/.test(s.name)?'arms':/thigh|shin|foot/.test(s.name)?'legs':'trunk';
 itemDrive.set(b,drive?.[region]??activation);
 parts.set(s.name,item);
}
const blocked=parts.get('foot'+foot).b;
const anchor=blocked.translation();
const frames=[];
for(let i=0;i<=ticks;i++){
 if(i%substeps===0)frames.push([...parts.values()].flatMap(({b})=>{
   const q=b.rotation();
   return [...xyz(b.translation()),q.x,q.y,q.z,q.w].map(x=>+x.toFixed(7));
 }));
 if(i===ticks)break;
 // Temporary obstruction at the selected ankle. Release after 180 ms.
 if(i<.18*hz){
   const force=new Vector3().subVectors(anchor,blocked.translation()).multiplyScalar(8500)
      .addScaledVector(blocked.linvel(),-135);
   force.y=0;
   blocked.applyImpulse(force.clampLength(0,650).multiplyScalar(1/hz),true);
 }
 for(const {b,parent,rest,mass} of parts.values()){
   if(!parent)continue;
   const error=rot(parent).multiply(rest).multiply(rot(b).invert());
   const angle=2*Math.acos(Math.min(1,Math.abs(error.w)));
   const axis=new Vector3(error.x,error.y,error.z).normalize().multiplyScalar(error.w<0?-1:1);
   const rate=new Vector3().subVectors(parent.angvel(),b.angvel());
   const muscle=itemDrive.get(b);
   const impulse=axis.multiplyScalar(angle*(2+muscle*7)+Math.max(0,angle-.85)*40)
     .addScaledVector(rate,.14+.18*muscle).clampLength(0,14).multiplyScalar(mass/hz);
   b.applyTorqueImpulse(impulse,true);
   parent.applyTorqueImpulse(impulse.negate(),true);
 }
 world.step();
}
world.free();
console.log(JSON.stringify({walk,frames,outcome:"fall"}));
}
