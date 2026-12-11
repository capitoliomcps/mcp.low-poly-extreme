import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { buildVegetation } from '../web/vegetation.js';
import { applyAppearance } from '../web/appearance.js';

function geometry(group) {
  const meshes=[];group.traverse(n=>{if(n.isMesh)meshes.push([...n.geometry.attributes.position.array,...n.position.toArray(),...n.quaternion.toArray(),...n.scale.toArray()]);});
  return meshes;
}

test('vegetation families are deterministic, rooted, finite and have distinct supported silhouettes',()=>{
  const shapes=[];
  for(const species of ['broadleaf','conifer','palm']) {
    const recipe={species,height:6,crown_width:3.4,trunk_radius:.17,seed:4};
    const a=buildVegetation(recipe),b=buildVegetation(recipe);
    assert.deepEqual(geometry(a),geometry(b));
    const box=new THREE.Box3().setFromObject(a),size=box.getSize(new THREE.Vector3());
    assert.ok(Math.abs(box.min.y)<1e-5,'trunk rests on the ground');
    assert.ok(size.y>=5.5 && size.y<=6.2,'nominal height is respected');
    assert.ok(geometry(a).flat().every(Number.isFinite));
    a.traverse(node=>{
      if(node.name!=='ramo de conífera')return;
      const positions=node.geometry.attributes.position,index=node.geometry.index;
      const center=new THREE.Vector3();
      for(let i=0;i<positions.count;i++)center.add(new THREE.Vector3().fromBufferAttribute(positions,i));
      center.divideScalar(positions.count);
      for(let i=0;i<index.count;i+=3) {
        const [p,q,r]=[0,1,2].map(j=>new THREE.Vector3().fromBufferAttribute(positions,index.getX(i+j)));
        const normal=q.clone().sub(p).cross(r.clone().sub(p));
        assert.ok(normal.dot(p.clone().sub(center))>0,'closed foliage faces point outward, so its lit surface is visible');
      }
    });
    shapes.push(geometry(a));
    assert.notDeepEqual(geometry(buildVegetation({...recipe,seed:5})),geometry(a),'a seed varies the family');
    const before=geometry(a);
    applyAppearance(a,'clay');
    assert.deepEqual(geometry(a),before,'Clay does not deform the plant');
    a.traverse(n=>{if(n.isMesh)assert.ok(Math.abs(n.material.color.r-n.material.color.g)<1e-8);});
  }
  assert.notDeepEqual(shapes[0],shapes[1]);assert.notDeepEqual(shapes[1],shapes[2]);
});
