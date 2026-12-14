// Initial pose of the 0.18 pair interaction. Both original actors stand where they were placed, facing each other along
// X, and each right arm reaches one contact point with the palm open and flat on the plane between them: the 0.16 palm
// pose at full approach, without compression. The solver captures the 17 segments in this pose at `at`; the viewer
// applies the same pose before `at`, and under every physics frame, so the bones inside each segment keep the pose they
// had at the transition (applySegmentPoses moves only the first bone of each segment).
import * as THREE from 'three';

// Palm height of the 0.16 examples, in metres above the floor.
export const SUPPORT_HEIGHT_M = 1.32;

// Default contact point in scene XYZ (Z up): between the two actors, at palm height.
export function supportPoint(entries) {
  const [a, b] = entries.map((entry) => entry.location ?? [0, 0, 0]);
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, SUPPORT_HEIGHT_M];
}

// objects: the two placed scene objects, in actor order. Returns a function that poses both rigs; call it after the
// scene has drawn the frame. Create it while the rigs are still in their rest pose (the 0.16 pose function keeps it).
export function pairSupport(objects, point) {
  const poses = objects.map((object) => {
    const rig = object?.children?.find((child) => child.userData.prepareContactPalm);
    if (!rig) throw new Error('O apoio entre palmas exige dois manequins originais em pé.');
    return rig.userData.prepareContactPalm(false);
  });
  const target = new THREE.Vector3(point[0], point[2], -point[1]);
  // +1 when the actor stands on the -X side of the contact point, so its palm faces +X.
  const sides = objects.map((object) => (object.position.x < target.x ? 1 : -1));
  return () => poses.map((pose, i) => pose(target, sides[i], 1, 0, null, i));
}
