import * as THREE from 'three';

// Artistic segment weights. Each pair puts its mass at the midpoint of
// two bone origins. X is the contact normal, Y is up, Z is lateral.
export const segments = [
  ['pelvis','chest',.42], ['neck','head',.08],
  ...['L','R'].flatMap(side => [
    ['thigh'+side,'knee'+side,.12], ['knee'+side,'foot'+side,.07],
    ['foot'+side,'foot'+side,.02], ['upper_arm'+side,'elbow'+side,.02],
    ['elbow'+side,'hand'+side,.02],
  ]),
];

function soleBounds(group, left, right) {
  const boxes = [new THREE.Box3(),new THREE.Box3()];
  const scale = group.getWorldScale(new THREE.Vector3()).x;
  const v = new THREE.Vector3();
  group.traverse(mesh => {
    if (!mesh.isSkinnedMesh) return;
    for (let i=0;i<mesh.geometry.attributes.position.count;i++) {
      mesh.localToWorld(mesh.getVertexPosition(i,v));
      if (v.y > .025*scale) continue;
      boxes[Math.abs(v.z-left.z)<Math.abs(v.z-right.z) ? 0 : 1].expandByPoint(v);
    }
  });
  if (boxes.some(box=>box.isEmpty())) throw Error('Não foi possível medir o apoio dos dois pés.');
  return boxes;
}

export function stanceEstimator(group,bones) {
  let soles;
  const pos = name => new THREE.Vector3().setFromMatrixPosition(bones.get(name).matrixWorld);
  return (direction,force,height) => {
    soles ??= soleBounds(group,pos('footL'),pos('footR'));
    const center = new THREE.Vector3();
    for (const [a,b,w] of segments) center.addScaledVector(pos(a).add(pos(b)),w/2);
    const [l,r] = soles.map(box=>box.getCenter(new THREE.Vector3()));
    // Quasi-static moment balance, nominal actor mass 70 kg. No friction
    // model or vertical acceleration. Negative margin means a step is needed.
    const pressureX = center.x-direction*force*height/(70*9.81);
    const right = THREE.MathUtils.clamp((center.z-l.z)/(r.z-l.z),0,1);
    const xmin = Math.max(...soles.map(b=>b.min.x));
    const xmax = Math.min(...soles.map(b=>b.max.x));
    const margin = Math.min(pressureX-xmin,xmax-pressureX,
      center.z-Math.min(l.z,r.z),Math.max(l.z,r.z)-center.z);
    const lateralError = center.z-(l.z+r.z)/2;
    return {
      center_m:[center.x,-center.z,center.y],
      pressure_xy_m:[pressureX,-center.z],
      foot_share:[1-right,right], margin_m:margin,
      lateral_error_m:lateralError,
    };
  };
}
