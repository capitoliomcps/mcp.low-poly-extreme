import { skinMatrix } from './ual-rig.js';
import * as THREE from 'three';

// Quasi-static arm drives in series with two compliant pads. The drive targets
// close by the same amount on each side. The contact plane is free to shift.
export function palmResponse(compression, [left, right]) {
  const arm = 6000; // N/m per assisted arm, artistic calibration
  const travel = compression * .020; // metres per arm
  const cap = .004;
  const depth = (force, stiffness) => Math.min(cap, force / stiffness);
  let lo = 0, hi = arm * travel;
  for (let i = 0; i < 36; ++i) {
    const f = (lo + hi) / 2;
    if (depth(f,left) + depth(f,right) + 2*f/arm < 2*travel) lo = f;
    else hi = f;
  }
  const force = (hi+lo)/2;
  const depths = [depth(force,left), depth(force,right)];
  return {force_n:force, depths_m:depths, plane_offset_m:(depths[1]-depths[0])/2,
    wrist_advance_m:travel-force/arm, arm_deflection_m:force/arm};
}

// Add a small triangle on the native palm. Its three samples follow the
// hand frame directly, independently of blended wrist vertices.
// It lies flush with its source face at rest. Opening the hand brings the
// inset up to the support plane, so a protruding thumb cannot take all load.
function insetPalm(mesh, geometry, points, alignment, hand) {
  const coords = new Map(points.filter(p=>p[0]===mesh && p[2]).map(p=>[p[1],p[3]]));
  const index = Array.from(geometry.index.array);
  let best;
  for (let i=0;i<index.length;i+=3) {
    const ids = index.slice(i,i+3);
    if (!ids.every(id=>coords.has(id))) continue;
    const face = ids.map(id=>coords.get(id));
    // Place the small contact patch on a real outward-facing palm facet.
    // The UAL thumb and the wrist leave gaps in the projection of the skin.
    const center = face[0].clone().add(face[1]).add(face[2]).divideScalar(3);
    const score = center.distanceToSquared(alignment);
    if (alignment.z - center.z > .013 || (best && best.score <= score)) continue;
    best = {i,ids,face,weights:[1/3,1/3,1/3],z:center.z,score};
  }
  if (!best) throw Error('A palma não oferece uma superfície de apoio compatível.');
  const {i,ids,face,weights} = best;
  const first = geometry.attributes.position.count;
  const factor = .12;
  const mixes = ids.map((_,j)=>weights.map((w,k)=>w*(1-factor)+(j===k?factor:0)));
  for (const [name,attr] of Object.entries(geometry.attributes)) {
    const size = attr.itemSize;
    const arr = new attr.array.constructor(attr.array.length+3*size);
    arr.set(attr.array);
    mixes.forEach((mix,j)=>{
      for (let k=0;k<size;k++) {
        arr[(first+j)*size+k] = name.startsWith('skin') ? attr.array[ids[0]*size+k]
          : mix.reduce((s,w,n)=>s+w*attr.array[ids[n]*size+k],0);
      }
    });
    geometry.setAttribute(name,new THREE.BufferAttribute(arr,size,attr.normalized));
  }
  const triangles = [first,first+1,first+2];
  const bind = mesh.bindMatrix.clone().invert().multiply(
    mesh.skeleton.boneInverses[mesh.skeleton.bones.indexOf(hand)].clone().invert());
  for(let j=0;j<3;j++) {
    const k=(j+1)%3;
    triangles.push(ids[j],ids[k],first+k,ids[j],first+k,first+j);
    // These three samples live in the hand frame. Each corner of the source
    // triangle can have different skin weights. Copying one would shift the pad.
    const sample = face.reduce((p,v,k) => p.addScaledVector(v,mixes[j][k]), new THREE.Vector3());
    const rest = new THREE.Vector3(-sample.z,sample.y,sample.x).applyMatrix4(bind);
    geometry.attributes.position.setXYZ(first+j,rest.x,rest.y,rest.z);
    geometry.attributes.skinIndex.setXYZW(first+j,mesh.skeleton.bones.indexOf(hand),0,0,0);
    geometry.attributes.skinWeight.setXYZW(first+j,1,0,0,0);
    const height = alignment.z-(best.z*(1-factor)+factor*face[j].z);
    const rise = new THREE.Vector3(-height,0,0).applyMatrix3(new THREE.Matrix3().setFromMatrix4(bind));
    points.push([mesh,first+j,true,null,rise]);
  }
  index.splice(i,3,...triangles);
  geometry.setIndex(index);
}

// A local copy of the bind geometry keeps deformation out of the shared GLB.
// Invert the weighted skin transform per vertex so CPU inspection, shadows,
// depth and colour see the same displaced surface.
export function palmSurface(points, alignment, hand) {
  const meshes = new Map();
  for (const [mesh] of points) if (!meshes.has(mesh)) {
    const original = mesh.geometry.clone();
    if (mesh.material.name === 'M_Main') insetPalm(mesh,original,points,alignment,hand);
    meshes.set(mesh, original);
    mesh.geometry = original.clone();
  }
  const affected = new Map();
  for (const [mesh,i] of points) {
    if (!affected.has(mesh)) affected.set(mesh,new Set());
    affected.get(mesh).add(i);
  }
  const v = new THREE.Vector3(), blend = new THREE.Matrix4(), bone = new THREE.Matrix4();
  return (plane, sign, limit, approach) => {
    let moved = 0, palmMoved = 0, padMoved = 0, maximum = 0;
    for (const [mesh, i, isPalm,, rise] of points) {
      const {position} = mesh.geometry.attributes;
      const base = meshes.get(mesh).attributes.position;
      position.copyAt(i,base,i);
      if (rise && approach) {
        v.fromBufferAttribute(base,i).addScaledVector(rise,approach);
        position.setXYZ(i,v.x,v.y,v.z);
      }
      if (!limit) continue;
      mesh.localToWorld(mesh.getVertexPosition(i,v));
      const delta = Math.min(limit, sign*(v.x-plane));
      if (delta <= 1e-8) continue;
      skinMatrix(mesh,i,blend,bone);
      if (Math.abs(blend.determinant()) < 1e-12) continue;
      v.x -= sign*delta;
      v.applyMatrix4(blend.invert());
      position.setXYZ(i,v.x,v.y,v.z);
      maximum = Math.max(maximum,delta);
      moved++;
      if (isPalm) palmMoved++;
      if (rise) padMoved++;
    }
    for (const [mesh,base] of meshes) {
      mesh.geometry.attributes.position.needsUpdate = true;
      const normals = mesh.geometry.attributes.normal;
      const original = base.attributes.normal;
      if (moved || approach) {
        mesh.geometry.computeVertexNormals();
        // Preserve authored shading everywhere outside the hand.
        const hand = affected.get(mesh);
        for (let i=0; i<normals.count; i++) if (!hand.has(i)) normals.copyAt(i,original,i);
      } else normals.array.set(original.array);
      normals.needsUpdate = true;
    }
    return {pad_vertices:padMoved,moved_vertices:moved,palm_vertices:palmMoved,max_displacement_m:maximum};
  };
}
