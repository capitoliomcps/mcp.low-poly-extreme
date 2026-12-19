import { controls } from './ual-rig.js';
// Initial pose of the pair interaction. Both original actors stand where they were placed, facing each other along X.
// 'palms' (0.18): each right arm reaches one contact point with the palm open and flat on the plane between them, the
// 0.16 palm pose at full approach, without compression. 'brace' (0.19): bilateral support with both palms, A's right
// palm against B's left one on A's right side and A's left palm against B's right one on the other side. The right arm
// uses the 0.16 pose; the left arm is the exact mirror of a right arm posed for the mirrored target, so its palm, wrist
// and open fingers match. The solver captures the 17 segments in this pose at `at`; the viewer applies the same pose
// before `at`, and under every physics frame, so the bones inside each segment keep the pose they had at the transition
// (applySegmentPoses moves only the first bone of each segment).
import * as THREE from 'three';

// Palm height of the 0.16 examples, in metres above the floor.
export const SUPPORT_HEIGHT_M = 1.32;
export const GESTURES = ['palms', 'brace'];

// Default contact point in scene XYZ (Z up): between the two actors, at palm height.
export function supportPoint(entries) {
  const [a, b] = entries.map((entry) => entry.location ?? [0, 0, 0]);
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, SUPPORT_HEIGHT_M];
}

const ARM = ['upper_arm', 'elbow', 'hand',
  ...['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap((digit) => [1, 2, 3].map((n) => `${digit}0${n}`))];

// The rig is symmetric about the actor's sagittal plane (the placed object's local XY plane): a bone's world rotation
// mirrors as S·R·S·C, with S that reflection and C the fixed turn between left and right bone frames, read once from
// the symmetric standing pose. Create it while the rig is at rest.
function mirrorArm(object) {
  const bones = controls(object);
  const chain = ARM.map((name) => [bones.get(`${name}R`), bones.get(`${name}L`)]);
  object.updateWorldMatrix(true, true);
  const reflection = () => {
    const turn = new THREE.Matrix4().extractRotation(object.matrixWorld);
    return turn.clone().multiply(new THREE.Matrix4().makeScale(1, 1, -1)).multiply(turn.transpose());
  };
  const rotation = (bone) => new THREE.Matrix4().extractRotation(bone.matrixWorld);
  const S = reflection();
  const fixed = chain.map(([right, left]) => S.clone().multiply(rotation(right)).multiply(S).transpose().multiply(rotation(left)));
  return {
    // A world point mirrored through the actor's sagittal plane.
    point(p) {
      const local = p.clone().applyMatrix4(object.matrixWorld.clone().invert());
      local.z = -local.z;
      return local.applyMatrix4(object.matrixWorld);
    },
    // World rotations of the right arm as posed now.
    capture: () => chain.map(([right]) => rotation(right)),
    // Pose the left arm as the mirror of captured right-arm rotations.
    apply(rights) {
      const S = reflection(), wanted = new Map();
      chain.forEach(([, left], i) => {
        wanted.set(left, new THREE.Quaternion().setFromRotationMatrix(S.clone().multiply(rights[i]).multiply(S).multiply(fixed[i])));
      });
      for (const [, left] of chain) {
        const parent = wanted.get(left.parent) ?? left.parent.getWorldQuaternion(new THREE.Quaternion());
        left.quaternion.copy(parent.clone().invert().multiply(wanted.get(left)));
      }
      object.updateMatrixWorld(true);
    },
  };
}

// objects: the two placed scene objects, in actor order. Returns a function that poses both rigs; call it after the
// scene has drawn the frame. Create it while the rigs are still in their rest pose (the 0.16 pose function keeps it).
export function pairSupport(objects, point, gesture = 'palms') {
  if (!GESTURES.includes(gesture)) throw new Error(`Gesto de apoio desconhecido: ${gesture}.`);
  const poses = objects.map((object) => {
    const rig = object?.children?.find((child) => child.userData.prepareContactPalm);
    if (!rig) throw new Error('O apoio entre palmas exige dois manequins UAL em pé.');
    return rig.userData.prepareContactPalm(false, undefined, true);
  });
  const target = new THREE.Vector3(point[0], point[2], -point[1]);
  // +1 when the actor stands on the -X side of the contact point, so its palm faces +X.
  const sides = objects.map((object) => (object.position.x < target.x ? 1 : -1));
  // Retreat toward each actor while keeping the palms facing each other.
  const retreat = (p, i, distance) => distance ? p.clone().setX(p.x - sides[i] * distance) : p;
  if (gesture === 'palms') return (distance = 0) => poses.map((pose, i) => pose(retreat(target, i, distance), sides[i], 1, 0, null, i, distance > 0));
  // Both palms: the contact points sit half a shoulder width (the mean of both actors) to each side of the point.
  const mirrors = objects.map(mirrorArm);
  const half = objects.map((object) => {
    const bones = controls(object);
    const at = (name) => bones.get(name).getWorldPosition(new THREE.Vector3());
    return at('upper_armR').distanceTo(at('upper_armL')) / 2;
  });
  const width = (half[0] + half[1]) / 2;
  const targets = objects.map((object) => {
    const right = new THREE.Vector3(0, 0, 1).applyQuaternion(object.getWorldQuaternion(new THREE.Quaternion()));
    return { right: target.clone().addScaledVector(right, width), left: target.clone().addScaledVector(right, -width) };
  });
  return (distance = 0) => poses.map((pose, i) => {
    pose(mirrors[i].point(retreat(targets[i].left, i, distance)), sides[i], 1, 0, null, i, distance > 0);
    const rights = mirrors[i].capture();
    const result = pose(retreat(targets[i].right, i, distance), sides[i], 1, 0, null, i, distance > 0);
    mirrors[i].apply(rights);
    return result;
  });
}
