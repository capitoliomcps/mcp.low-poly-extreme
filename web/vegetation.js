import * as THREE from 'three';

// A small grammar per silhouette family. Branches support the crown; seeds vary form without changing anatomy.
export function buildVegetation(spec, fallbackColor) {
  let state=spec.seed ?? 1;
  const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
  const group=new THREE.Group();
  group.name='Vegetação '+spec.species;
  const h=spec.height ?? 5, w=spec.crown_width ?? 3.4, r=spec.trunk_radius ?? .14;
  const trunk=new THREE.MeshStandardMaterial({color:'#66503a',flatShading:true,roughness:.96});
  const color=new THREE.Color(fallbackColor ?? '#657348');
  const leaves=[.79,.93,1.05].map(value=>new THREE.MeshStandardMaterial({color:color.clone().multiplyScalar(value),flatShading:true,roughness:.9}));
  const up=new THREE.Vector3(0,1,0);
  const add=(geometry,material,at)=>{
    const mesh=new THREE.Mesh(geometry,material);mesh.position.set(...at);mesh.castShadow=mesh.receiveShadow=true;group.add(mesh);return mesh;
  };
  const branch=(a,b,bottom,top=bottom*.5)=>{
    const start=new THREE.Vector3(...a),end=new THREE.Vector3(...b),axis=end.clone().sub(start);
    const mesh=add(new THREE.CylinderGeometry(top,bottom,axis.length(),7),trunk,start.clone().add(end).multiplyScalar(.5).toArray());
    mesh.quaternion.setFromUnitVectors(up,axis.normalize());
  };
  const crownGeometry=()=>{
    const geometry=new THREE.IcosahedronGeometry(1,1),positions=geometry.attributes.position;
    const phase=random()*Math.PI*2;
    for(let i=0;i<positions.count;i++) {
      const x=positions.getX(i),y=positions.getY(i),z=positions.getZ(i);
      const radius=1+.095*Math.sin(x*4.7+y*3.1+z*5.3+phase);
      positions.setXYZ(i,x*radius,y*radius,z*radius);
    }
    geometry.computeVertexNormals();return geometry;
  };
  if(spec.species==='conifer') {
    branch([0,0,0],[0,h*.95,0],r,r*.10);
    const phase=random()*Math.PI*2;
    for(let level=0;level<7;level++) {
      const y=h*(.23+level*.095),length=w*(.48-level*.052);
      for(let i=0;i<8;i++) {
        const angle=phase+i*Math.PI/4+level*.43+(random()-.5)*.16;
        const reach=length*(.9+random()*.1),spread=reach*.31;
        branch([0,y,0],[Math.cos(angle)*reach*.78,y-h*.035,Math.sin(angle)*reach*.78],r*.24,r*.05);
        const geometry=new THREE.BufferGeometry();
        geometry.setAttribute('position',new THREE.Float32BufferAttribute([
          0,h*.10,0, reach*.45,h*.035,spread, reach*.45,h*.035,-spread,
          reach,-h*.065,0, reach*.4,-h*.06,0,
        ],3));
        geometry.setIndex([0,1,2,1,3,2,0,4,1,1,4,3,3,4,2,2,4,0]);geometry.computeVertexNormals();
        const mesh=add(geometry,leaves[(i+level)%3],[0,y,0]);mesh.name='ramo de conífera';mesh.rotation.y=-angle;
      }
    }
    add(new THREE.ConeGeometry(w*.105,h*.22,7),leaves[1],[0,h*.89,0]);
  } else if(spec.species==='palm') {
    for(let i=0;i<6;i++)branch([.04*w*Math.sin(i*.18),h*.90*i/6,0],[.04*w*Math.sin((i+1)*.18),h*.90*(i+1)/6,0],r*(1-i*.055),r*(1-(i+1)*.055));
    const center=new THREE.Vector3(.04*w*Math.sin(1.08),h*.90,0);
    const phase=random()*Math.PI*2;
    for(let i=0;i<9;i++) {
      const angle=phase+i*Math.PI*2/9;
      const along=new THREE.Vector3(Math.cos(angle),0,Math.sin(angle)),across=new THREE.Vector3(-Math.sin(angle),0,Math.cos(angle));
      const vertices=[],indices=[];
      for(let j=0;j<5;j++) {
        const t=j/4,point=center.clone().addScaledVector(along,t*w*.5);
        point.y+=Math.sin(t*Math.PI)*h*.17-t*h*.13;
        const half=Math.sin(t*Math.PI)*w*.065;
        const ridge=point.clone();ridge.y+=Math.sin(t*Math.PI)*h*.018;
        vertices.push(...point.clone().addScaledVector(across,half).toArray(),...ridge.toArray(),...point.clone().addScaledVector(across,-half).toArray());
        if(j) {
          const a=(j-1)*3,b=j*3;
          indices.push(a,a+1,b+1,a,b+1,b,a+1,a+2,b+2,a+1,b+2,b+1);
        }
      }
      const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
      geometry.setIndex(indices);geometry.computeVertexNormals();
      const mat=leaves[i%3].clone();mat.side=THREE.DoubleSide;add(geometry,mat,[0,0,0]);
    }
  } else {
    const fork=[.03*w,h*.36,0],tip=[0,h*.68,.03*w];
    branch([0,0,0],fork,r,r*.65);branch(fork,tip,r*.65,r*.23);
    const phase=random()*Math.PI*2;
    for(let i=0;i<7;i++) {
      const angle=phase+i*Math.PI*2/7+(random()-.5)*.35;
      const radial=w*(.24+random()*.07),z=h*(.55+random()*.2);
      const point=[Math.cos(angle)*radial,z,Math.sin(angle)*radial];
      branch(fork,point,r*.40,r*.10);
      const mesh=add(crownGeometry(),leaves[i%3],point);
      mesh.scale.set(w*(.19+random()*.04),Math.min((h-z)/1.1,h*.19),w*(.19+random()*.04));
      mesh.rotation.y=angle;
    }
    const top=add(crownGeometry(),leaves[1],[0,h*.84,.03*w]);
    top.scale.set(w*.24,h*.145,w*.22);
  }
  // A leaning stem has a tilted bottom cap: seat its lowest vertex on the ground.
  group.position.y=-new THREE.Box3().setFromObject(group).min.y;
  return group;
}
