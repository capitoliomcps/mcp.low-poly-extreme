import * as THREE from 'three';
import {SEGMENTS} from './body-segments.js';

const regions = new Map(SEGMENTS.flatMap(({name,bones}) =>
  bones.map(bone=>[bone,name.replace(/^hand/,'palm').replace(/^upper_arm/,'shoulder')])));
const travel = {palm:.004,forearm:.006,shoulder:.008,foot:.005};

// Original rigs have one rigid skin weight per vertex. Weld displacement only,
// never normals or vertices on different bones, even when two joints coincide.
export function contactSurface(root, actor) {
  let mesh;
  root.traverse(node=>{if(node.isSkinnedMesh) mesh=node;});
  const base=mesh.geometry;
  const geometry=mesh.geometry=base.clone();
  const {position,normal,skinIndex,skinWeight}=geometry.attributes;
  const skeleton=mesh.skeleton;
  const groups=new Map(), byRegion=new Map(), matrices=new Map();
  for(let i=0;i<position.count;i++){
    const j=skinIndex.getX(i);
    const region=regions.get(skeleton.bones[j].name);
    if(!region || skinWeight.getX(i)!==1) throw Error('Mapa de pele incompatível com o manequim.');
    const bind=new THREE.Vector3().fromBufferAttribute(position,i);
    const key=j+':'+bind.toArray().map(n=>Math.round(n*1e6)).join(',');
    if(!groups.has(key)){
      const group={j,bind,indices:[],world:new THREE.Vector3(),delta:new THREE.Vector3(),
        limit:travel[region.slice(0,-1)] ?? 0};
      groups.set(key,group);
      if(!byRegion.has(region)) byRegion.set(region,[]);
      byRegion.get(region).push(group);
      if(!matrices.has(j)) matrices.set(j,{world:new THREE.Matrix4(), inverse:new THREE.Matrix3()});
    }
    groups.get(key).indices.push(i);
  }
  const affected=new Uint8Array(position.count);
  const indices=geometry.index?.array;
  const adjacent=Array.from({length:position.count},()=>[]);
  if(indices) for(let i=0;i<indices.length;i+=3){
    const face=[indices[i],indices[i+1],indices[i+2]];
    for(const v of face) adjacent[v].push(...face);
  }
  let dirty=false;
  function reset(){
    if(!dirty) return;
    position.array.set(base.attributes.position.array);
    normal.array.set(base.attributes.normal.array);
    position.needsUpdate=normal.needsUpdate=true;
    dirty=false;
  }
  function solve(contacts){
    reset();
    affected.fill(0);
    for(const [j,m] of matrices){
      m.world.multiplyMatrices(skeleton.bones[j].matrixWorld,skeleton.boneInverses[j]).multiply(mesh.bindMatrix);
      m.inverse.setFromMatrix4(m.world).invert();
    }
    for(const g of groups.values()){
      g.world.copy(g.bind).applyMatrix4(matrices.get(g.j).world);
      g.delta.set(0,0,0);
    }
    // Stable summation, including two different regions on this same actor.
    for(const c of [...contacts].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)){
      for(const [side,key] of [c.a,c.b].entries()){
        if(!key.startsWith(actor+'/') || !c.depth_m[side]) continue;
        const patch=byRegion.get(key.slice(actor.length+1));
        if(!patch?.length || !patch[0].limit) continue;
        const center=new THREE.Vector3().fromArray(c.point);
        const n=new THREE.Vector3().fromArray(c.normal).normalize();
        let near=Infinity;
        for(const g of patch) near=Math.min(near,g.world.distanceToSquared(center));
        // The open palm has sparse geometry. Ensure its closest sample receives full load.
        if(near>.08**2) continue;
        for(const g of patch){
          const u=Math.max(0,1-(g.world.distanceToSquared(center)-near)/.04**2);
          g.delta.addScaledVector(n,(side?1:-1)*c.depth_m[side]*u*u);
        }
      }
    }
    let penetration=0,compression=0;
    for(const g of groups.values()){
      const d=g.delta.clampLength(0,g.limit);
      const floor=Math.min(.003,Math.max(0,-g.world.y-d.y));
      d.y+=floor;
      compression=Math.max(compression,floor);
      penetration=Math.max(penetration,-g.world.y-d.y);
      if(!d.lengthSq()) continue;
      d.applyMatrix3(matrices.get(g.j).inverse);
      for(const i of g.indices){
        const original=base.attributes.position;
        position.setXYZ(i,original.getX(i)+d.x,original.getY(i)+d.y,original.getZ(i)+d.z);
        affected[i]=1;
        if(indices) for(const v of adjacent[i]) affected[v]=1;
        else affected.fill(1,i-i%3,i-i%3+3);
      }
      dirty=true;
    }
    if(dirty){
      position.needsUpdate=true;
      geometry.computeVertexNormals();
      for(let i=0;i<position.count;i++) if(!affected[i]) normal.copyAt(i,base.attributes.normal,i);
      normal.needsUpdate=true;
    }
    return {penetration,compression};
  }
  return {reset,solve};
}
