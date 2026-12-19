import * as THREE from 'three';

import { skinMatrix, skins } from './ual-rig.js';

// Resolve up to 3 mm of compression in bind coordinates on both skins.
export function floorContact(root) {
  const patches = skins(root).map(floorPatch);
  return {
    reset() { for (const p of patches) p.reset(); },
    solve() {
      const states = patches.map(p => p.solve());
      return { penetration: Math.max(...states.map(s => s.penetration)),
        compression: Math.max(...states.map(s => s.compression)),
        clearance: Math.min(...states.map(s => s.clearance)) };
    },
  };
}

function floorPatch(mesh) {
  const scratch = new THREE.Matrix4();
  const original=mesh.geometry;
  const geom=mesh.geometry=original.clone();
  const {position,normal}=geom.attributes;
  const p=new THREE.Vector3(), matrix=new THREE.Matrix4();
  const moved=[];
  function reset(){
    for(const i of moved) position.copyAt(i,original.attributes.position,i);
    if(moved.length){
      normal.array.set(original.attributes.normal.array);
      normal.needsUpdate=position.needsUpdate=true;
    }
    moved.length=0;
  }
  function solve(){
    let penetration=0,compression=0,clearance=Infinity;
    for(let i=0;i<position.count;i++){
      mesh.getVertexPosition(i,p).applyMatrix4(mesh.matrixWorld);
      if(p.y<0){
        const depth=Math.min(.003,-p.y);
        compression=Math.max(compression,depth);
        p.y+=depth;
        skinMatrix(mesh, i, matrix, scratch);
        p.applyMatrix4(matrix.invert());
        position.setXYZ(i,p.x,p.y,p.z);
        moved.push(i);
        mesh.getVertexPosition(i,p).applyMatrix4(mesh.matrixWorld);
      }
      clearance=Math.min(clearance,p.y);
      penetration=Math.max(penetration,-p.y);
    }
    if(moved.length){
      position.needsUpdate=true;
      geom.computeVertexNormals();
      for(let i=0;i<position.count;i++)if(!moved.includes(i))normal.copyAt(i,original.attributes.normal,i);
    }
    return {penetration,compression,clearance};
  }
  return {reset,solve};
}
