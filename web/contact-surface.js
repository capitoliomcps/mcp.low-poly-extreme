import * as THREE from 'three';
import {SEGMENTS} from './body-segments.js';

const regions = new Map(SEGMENTS.flatMap(({name,bones}) =>
  bones.map(bone=>[bone,name.replace(/^hand/,'palm').replace(/^upper_arm/,'shoulder')])));
const travel = {palm:.004,forearm:.006,shoulder:.008,foot:.005};

import { owner, skinMatrix, skins } from './ual-rig.js';

export function contactSurface(root, actor) {
  const patches = skins(root).map(mesh => contactPatch(mesh, actor));
  return {
    reset() { for (const p of patches) p.reset(); },
    solve(contacts) {
      const states = patches.map(p => p.solve(contacts));
      return { penetration: Math.max(...states.map(s => s.penetration)),
        compression: Math.max(...states.map(s => s.compression)) };
    },
  };
}

function contactPatch(mesh, actor) {
  const scratch = new THREE.Matrix4();
  const base=mesh.geometry;
  const geometry=mesh.geometry=base.clone();
  const {position,normal,skinIndex,skinWeight}=geometry.attributes;
  const groups=new Map(), byRegion=new Map(), matrices=new Map();
  for(let i=0;i<position.count;i++){
    // Only weld coincident points with identical skin transforms.
    const j = [0,1,2,3].map(k => skinIndex.getComponent(i,k)+'/'+skinWeight.getComponent(i,k)).join(',');
    const region = regions.get(owner(mesh, i));
    if (!region) throw Error('Mapa de pele incompatível com o manequim.');
    const bind=new THREE.Vector3().fromBufferAttribute(position,i);
    const key=j+':'+bind.toArray().map(n=>Math.round(n*1e6)).join(',');
    if(!groups.has(key)){
      const group={j,bind,indices:[],world:new THREE.Vector3(),delta:new THREE.Vector3(),
        limit:travel[region.slice(0,-1)] ?? 0};
      groups.set(key,group);
      if(!byRegion.has(region)) byRegion.set(region,[]);
      byRegion.get(region).push(group);
      if(!matrices.has(j)) matrices.set(j,{i,world:new THREE.Matrix4(), inverse:new THREE.Matrix3()});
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
    for(const m of matrices.values()){
      skinMatrix(mesh, m.i, m.world, scratch);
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
