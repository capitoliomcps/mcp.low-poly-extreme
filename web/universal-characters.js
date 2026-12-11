import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import motionAsset from './assets/universal-animation-1.glb';

let assetProvider;
let template;
let motions;
let loading;

const mapping = [
  ['pelvis', 'pelvis'],
  ['spine_01', 'spine01'], ['spine_02', 'spine02'], ['spine_03', 'chest'],
  ['neck_01', 'neck'], ['Head', 'head'],
  ...['l', 'r'].flatMap(side => {
    const target = side.toUpperCase();
    return [
      [`clavicle_${side}`, `clavicle${target}`],
      [`upperarm_${side}`, `upper_arm${target}`],
      [`lowerarm_${side}`, `elbow${target}`],
      [`hand_${side}`, `hand${target}`],
      [`thigh_${side}`, `thigh${target}`],
      [`calf_${side}`, `knee${target}`],
      [`foot_${side}`, `foot${target}`],
      ...['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap(finger =>
        [1, 2, 3].map(index => [`${finger}_0${index}_${side}`, `${finger}0${index}${target}`])),
    ];
  }),
];

export function setUniversalAssetProvider(provider) {
  assetProvider = provider;
}

export function isUniversalModel(name) {
  return name === 'universal_male' || name === 'universal_female';
}

export async function preloadUniversalActors(models) {
  if (!models.size) return;
  if (!loading) {
    loading = (async () => {
      const bytes = motionAsset.byteLength ? motionAsset : await assetProvider?.('motions');
      if (!bytes) throw new Error('Universal Animation Library is unavailable');
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const gltf = await new GLTFLoader().parseAsync(buffer, '');
      template = gltf.scene;
      motions = new Map(gltf.animations.map(clip => [clip.name, clip]));
      for (const name of ['Idle_Loop', 'Walk_Loop', 'Sprint_Loop']) {
        if (!motions.has(name)) throw new Error('Universal animation missing: ' + name);
      }
    })().catch(error => { loading = undefined; throw error; });
  }
  await loading;
}

export function applyUniversalMotion(group, motion) {
  if (!template || !motions) throw new Error('Universal Animation Library is not loaded');
  if (motion && !motions.has(motion)) throw new Error('Unknown universal animation: ' + motion);
  const source = clone(template);
  source.rotation.y = Math.PI / 2;
  source.visible = false;
  group.add(source);
  group.updateMatrixWorld(true);
  const sourceNodes = new Map();
  const targetBones = new Map();
  source.traverse(node => { if (node.name) sourceNodes.set(node.name, node); });
  group.traverse(node => { if (node.isBone) targetBones.set(node.name, node); });
  const joints = mapping.map(([from, to]) => {
    const sourceNode = sourceNodes.get(from);
    const targetBone = targetBones.get(to);
    if (!sourceNode || !targetBone) throw new Error(`Cannot retarget universal motion: ${from} → ${to}`);
    return { sourceNode, targetBone,
      sourceRest: sourceNode.getWorldQuaternion(new THREE.Quaternion()),
      targetRest: targetBone.getWorldQuaternion(new THREE.Quaternion()) };
  });
  // Parents precede children, so each target world rotation uses the posed parent.
  joints.sort((a, b) => {
    const depth = bone => { let count = 0; while (bone.parent) { bone = bone.parent; count++; } return count; };
    return depth(a.targetBone) - depth(b.targetBone);
  });
  const mixer = new THREE.AnimationMixer(source);
  const actions = new Map();
  let current;
  const sourcePose = new THREE.Quaternion();
  const parentPose = new THREE.Quaternion();
  const delta = new THREE.Quaternion();
  function update(distance = 0, phase = 0, moving = false, gait = 'walk', seconds = 0) {
    const selected = motion ?? (moving ? gait === 'run' ? 'Sprint_Loop' : 'Walk_Loop' : 'Idle_Loop');
    const clip = motions.get(selected);
    if (current !== selected) {
      if (current) actions.get(current).stop();
      if (!actions.has(selected)) actions.set(selected, mixer.clipAction(clip));
      actions.get(selected).reset().play();
      current = selected;
    }
    const stride = selected === 'Sprint_Loop' ? 2.7 : selected === 'Walk_Loop' ? 1.45 : 0;
    mixer.setTime(Math.max(0, stride ? (distance / stride + phase) * clip.duration : seconds));
    source.updateMatrixWorld(true);
    for (const { sourceNode, targetBone, sourceRest, targetRest } of joints) {
      sourceNode.getWorldQuaternion(sourcePose);
      delta.copy(sourcePose).multiply(sourceRest.clone().invert());
      targetBone.parent.getWorldQuaternion(parentPose);
      targetBone.quaternion.copy(parentPose.invert().multiply(delta).multiply(targetRest));
      targetBone.updateWorldMatrix(false, true);
    }
  }
  group.userData.updateWalk = update;
  group.userData.updateUniversal = update;
  group.userData.availableMotions = [...motions.keys()];
  return group;
}
