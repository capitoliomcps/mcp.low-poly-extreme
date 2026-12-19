import * as THREE from 'three';

// One draw per part, independent of the number of copies. These meshes belong
// to the environment (depth and occlusion), never to an actor or a contact rig.
export function addScenery(environment, scenery, rotateObject) {
  const geometries = new Map();
  const transform = new THREE.Object3D();
  for (const group of scenery.groups) {
    const root = new THREE.Group();
    root.name = group.id;
    environment.add(root);
    for (const part of group.parts) {
      if (!geometries.has(part.kind)) {
        geometries.set(part.kind, part.kind === 'box' ? new THREE.BoxGeometry()
          : new THREE.CylinderGeometry(.5, .5, 1, 12));
      }
      const { color, roughness = .72, metalness = .04 } = part;
      const material = part.unlit ? new THREE.MeshBasicMaterial({ color, toneMapped: false })
        : new THREE.MeshStandardMaterial({ color, roughness, metalness });
      const mesh = new THREE.InstancedMesh(geometries.get(part.kind), material, group.instances.length);
      const [dx, dy, dz] = part.offset ?? [0, 0, 0];
      const [width, depth, height] = part.size;
      rotateObject(transform, part);
      transform.scale.set(width, height, depth);
      group.instances.forEach(([x, y, z], i) => {
        transform.position.set(x + dx, z + dz, -y - dy);
        transform.updateMatrix();
        mesh.setMatrixAt(i, transform.matrix);
      });
      mesh.userData.sceneryPart = true;
      mesh.castShadow = part.cast_shadow ?? false;
      mesh.receiveShadow = !part.unlit;
      root.add(mesh);
    }
  }
}

// UAL creates a private material per skin. Preserve normals, topology and rig.
export function finishMannequin(group, finish) {
  group.traverse(node => {
    if (!node.isSkinnedMesh) return;
    const material = node.material;
    if (material.name === 'M_Joints') material.color.set(finish.joint_color);
    material.flatShading = !finish.smooth;
    material.roughness = finish.roughness ?? .75;
    material.metalness = finish.metalness ?? .03;
  });
}
