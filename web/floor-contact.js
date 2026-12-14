import * as THREE from 'three';

// Original DX meshes are rigidly weighted. Resolve at most 3 mm of local
// compression in bind coordinates. No extra impulse on the physical body.
export function floorContact(root){
  let mesh;
  root.traverse(o=>{if(o.isSkinnedMesh)mesh=o});
  const original=mesh.geometry;
  const geom=mesh.geometry=original.clone();
  const {position,normal,skinIndex}=geom.attributes;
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
        const j=skinIndex.getX(i), sk=mesh.skeleton;
        matrix.multiplyMatrices(sk.bones[j].matrixWorld,sk.boneInverses[j]).multiply(mesh.bindMatrix);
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
