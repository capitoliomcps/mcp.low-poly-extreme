// The two skins of the UAL mannequin share one skeleton. Each vertex contributes
// to its dominant joint's segment after blending all the skin weights.
import { isFemale } from './actor-mode.js';
import { jointName, owner, skins } from './ual-rig.js';
// A segment's frame is its first bone: origin at that bone (the joint with the parent segment) and the bone's world
// rotation (the rig's bone scales are uniform, so the frame is rigid). Mass: de Leva (1996) fractions of the nominal
// 70 kg actor of stance.js, per model. Geometry: box of the segment's vertices in its frame, as posed; centre of mass
// at the box centre and the inertia of a solid box. Engine axes (three.js world, Y up), metres, seconds, radians.

import * as THREE from 'three';
import { captureBodyState } from './body-state.js';

export const BODY_SEGMENTS_SCHEMA = 1;
export const NOMINAL_MASS_KG = 70;

const fingers = (side) => ['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap((digit) => (digit === 'thumb' ? [1, 2, 3] : [1, 2, 3, 4]).map((n) => `${digit}0${n}${side}`));

// Segment, parent segment, bones (the first carries the frame), % of body mass male / female. de Leva's lower,
// middle and upper trunk are the pelvis, abdomen and thorax.
// de Leva's head reaches C7; the neck takes 1/6 of it, an assumption until a measured split exists.
const TABLE = [
  ['pelvis', null, ['pelvis'], 11.17, 12.47],
  ['abdomen', 'pelvis', ['spine01', 'spine02'], 16.33, 14.65],
  ['thorax', 'abdomen', ['chest', 'clavicleL', 'clavicleR'], 15.96, 15.45],
  ['neck', 'thorax', ['neck'], 6.94 / 6, 6.68 / 6],
  ['head', 'neck', ['head'], 6.94 * 5 / 6, 6.68 * 5 / 6],
  ...['L', 'R'].flatMap((side) => [
    [`upper_arm${side}`, 'thorax', [`upper_arm${side}`], 2.71, 2.55],
    [`forearm${side}`, `upper_arm${side}`, [`elbow${side}`], 1.62, 1.38],
    [`hand${side}`, `forearm${side}`, [`hand${side}`, ...fingers(side)], .61, .56],
    [`thigh${side}`, 'pelvis', [`thigh${side}`], 14.16, 14.78],
    [`shin${side}`, `thigh${side}`, [`knee${side}`], 4.33, 4.81],
    [`foot${side}`, `shin${side}`, [`foot${side}`, `toe${side}`], 1.37, 1.29],
  ]),
].map(([segment, parent, joints, ...mass]) => [segment, parent, joints.map(jointName), ...mass]);

// Parents always come before their children.
export const SEGMENTS = TABLE.map(([name, parent, bones]) => ({ name, parent, bones: [...bones] }));

function rigOf(group) {
  const { armature, bind } = captureBodyState(group).rig;
  const meshes = skins(group), [mesh] = meshes;
  const model = mesh.userData.massProfile ?? 'universal_pro';
  const column = isFemale(model) ? 4 : 3;
  const bones = new Map(mesh.skeleton.bones.map((bone) => [bone.name, bone]));
  const missing = TABLE.flatMap(([, , names]) => names).find((name) => !bones.has(name));
  if (missing) throw new Error(`O rig não tem o osso ${missing}.`);
  const total = TABLE.reduce((sum, row) => sum + row[column], 0); // the female table adds to 99.99 %
  return { rig: { armature, bind }, model, meshes, bones, masses: TABLE.map((row) => NOMINAL_MASS_KG * row[column] / total) };
}

// World matrices of the group's ancestors and of the whole rig, the skinned mesh's bind inverse included.
function refresh(group) {
  group.parent?.updateWorldMatrix(true, false);
  group.updateMatrixWorld(true);
}

// Rotation of a world matrix. The rig's float32 bone scales leave about 1e-7 of skew, and extracting a quaternion
// from a skewed matrix jumps wherever the formula changes branch, which differences in time turn into spikes:
// square the axes first (Gram-Schmidt), so the rotation is smooth in the pose.
function rotationOf({ elements: e }) {
  const x = new THREE.Vector3(e[0], e[1], e[2]).normalize();
  const y = new THREE.Vector3(e[4], e[5], e[6]);
  y.addScaledVector(x, -y.dot(x)).normalize();
  const basis = new THREE.Matrix4().makeBasis(x, y, new THREE.Vector3().crossVectors(x, y));
  return new THREE.Quaternion().setFromRotationMatrix(basis);
}

function frames(bones) {
  return TABLE.map(([, , [first]]) => {
    const { matrixWorld } = bones.get(first);
    return { origin: new THREE.Vector3().setFromMatrixPosition(matrixWorld), rotation: rotationOf(matrixWorld) };
  });
}

// Box of each segment's vertices, as drawn now, in the segment's frame.
function boxes(meshes, at) {
  const segmentOf = new Map(TABLE.flatMap(([, , names], i) => names.map((name) => [name, i])));
  const inverse = at.map(({ rotation }) => rotation.clone().invert());
  const result = at.map(() => new THREE.Box3()), vertex = new THREE.Vector3();
  for (const mesh of meshes) for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    const bone = owner(mesh, i), s = segmentOf.get(bone);
    if (s === undefined) throw new Error(`O vértice ${i} segue o osso ${bone}, fora dos 17 segmentos.`);
    mesh.getVertexPosition(i, vertex).applyMatrix4(mesh.matrixWorld);
    result[s].expandByPoint(vertex.sub(at[s].origin).applyQuaternion(inverse[s]));
  }
  const empty = result.findIndex((box) => box.isEmpty());
  if (empty >= 0) throw new Error(`O segmento ${TABLE[empty][0]} não tem vértices.`);
  return result;
}

// The 17 segments as the rig is posed now: frame, mass, centre of mass, collision box and inertia.
export function captureSegments(group) {
  const { rig, model, meshes, bones, masses } = rigOf(group);
  refresh(group);
  const at = frames(bones), shapes = boxes(meshes, at);
  return {
    schema: BODY_SEGMENTS_SCHEMA,
    model,
    rig,
    mass_kg: NOMINAL_MASS_KG,
    segments: TABLE.map(([name, parent, names], i) => {
      const { origin, rotation } = at[i], mass = masses[i];
      const center = shapes[i].getCenter(new THREE.Vector3());
      const [x, y, z] = shapes[i].getSize(new THREE.Vector3()).multiplyScalar(.5).toArray();
      return {
        name,
        parent,
        bones: [...names],
        mass_kg: mass,
        position: origin.toArray(),
        quaternion: rotation.toArray(),
        center_of_mass: center.clone().applyQuaternion(rotation).add(origin).toArray(),
        // In the segment frame. The box is the initial collision geometry; its centre is the centre of mass.
        box: { center: center.toArray(), half_extents: [x, y, z] },
        // Principal moments about the centre of mass, along the segment axes.
        inertia_kgm2: [mass / 3 * (y * y + z * z), mass / 3 * (x * x + z * z), mass / 3 * (x * x + y * y)],
      };
    }),
  };
}

// Rotation vector (axis × angle, world frame) of from · to⁻¹, the shorter way round.
function rotationVector(from, to) {
  const q = from.clone().multiply(to.clone().invert());
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const sine = Math.hypot(q.x, q.y, q.z);
  return new THREE.Vector3(q.x, q.y, q.z).multiplyScalar(sine < 1e-12 ? 2 / q.w : 2 * Math.atan2(sine, q.w) / sine);
}

// State of the 17 segments at the handoff from animation to physics. poseAt(seconds) poses the rig, bones and
// placement, at that time; it is called at seconds - 2·step, seconds - step and seconds, so the rig is left at the
// transition. Velocities are second-order backward differences (BDF2): only the motion up to the transition counts,
// so the bodies carry the momentum the animation brought in, even if the animation turns at that very instant.
// The default step keeps that window to about 1 ms: gaits have kinks (a running foot lands) that a wider window
// would blend in. linear_velocity is the centre of mass's, angular_velocity is in the world frame (Rapier's linvel
// and angvel).
export function segmentTransition(group, poseAt, seconds, step = 1 / 1920) {
  if (typeof poseAt !== 'function') throw new Error('A transição precisa de uma função que posicione o rig no tempo.');
  if (!Number.isFinite(seconds) || !Number.isFinite(step) || step <= 0) {
    throw new Error('A transição precisa de um instante finito e de um passo positivo.');
  }
  const { bones } = rigOf(group);
  const past = [2, 1].map((back) => { poseAt(seconds - back * step); refresh(group); return frames(bones); });
  poseAt(seconds);
  const state = captureSegments(group);
  const [early, late, now] = [...past, frames(bones)], rate = 1 / (2 * step);
  state.segments.forEach((segment, i) => {
    const local = new THREE.Vector3(...segment.box.center);
    const com = ({ origin, rotation }) => local.clone().applyQuaternion(rotation).add(origin);
    segment.linear_velocity = com(now[i]).multiplyScalar(3).sub(com(late[i]).multiplyScalar(4)).add(com(early[i]))
      .multiplyScalar(rate).toArray();
    segment.angular_velocity = rotationVector(early[i].rotation, now[i].rotation)
      .sub(rotationVector(late[i].rotation, now[i].rotation).multiplyScalar(4)).multiplyScalar(rate).toArray();
  });
  return { ...state, seconds, step };
}

// Poses the rig from segment frames (a physics step, a stored transition): the first bone of each segment takes the
// frame's world pose, the other bones keep their local pose and follow as one rigid piece. Everything is checked
// before the first bone moves.
export function applySegmentPoses(group, segments, firstFrame = null) {
  const { bones, model } = rigOf(group);
  const byName = new Map(Array.from(Array.isArray(segments) ? segments : [], (segment) => [segment?.name, segment]));
  const poses = TABLE.map(([name]) => {
    const segment = byName.get(name);
    const values = Array.isArray(segment?.position) && Array.isArray(segment?.quaternion)
      ? [...segment.position, ...segment.quaternion] : [];
    if (values.length !== 7 || !values.every(Number.isFinite)) {
      throw new Error(`O segmento ${name} precisa de posição e quaternion finitos.`);
    }
    if (Math.abs(Math.hypot(...values.slice(3)) - 1) > 1e-3) throw new Error(`O segmento ${name} tem quaternion que não é unitário.`);
    return values;
  });
  refresh(group);
  // Old recordings have no rig ID. Identify the two unit-scale bind lengths
  // of the pelvis-to-abdomen link, measured on the first frame before drift.
  // The native link is 0.138176 m. Callers restore the directed pose each draw.
  const link = firstFrame?.length === TABLE.length * 7
    ? Math.hypot(...[0, 1, 2].map(k => firstFrame[k] - firstFrame[k + 7])) : 0;
  const legacy = [0.13478327, 0.10075545].some(d => Math.abs(link - d) < 5e-5);
  // Before UAL2, female profiles used the Pro upper arm (0.27444 m).
  // Retain the recorded world rotations but keep UAL2's own shoulder and
  // elbow offsets. Segment indices 5 and 6 are upper_armL and forearmL.
  const proArms = isFemale(model) && firstFrame?.length === TABLE.length * 7 &&
    Math.abs(Math.hypot(...[0,1,2].map(k => firstFrame[35+k] - firstFrame[42+k])) - .27444) < 5e-5;
  const base = legacy && frames(bones);
  TABLE.forEach(([, , [first]], i) => {
    const bone = bones.get(first), [x, y, z, qx, qy, qz, qw] = poses[i];
    bone.quaternion.set(qx, qy, qz, qw).normalize();
    if (legacy) {
      // Apply only the recorded world rotation delta and pelvis trajectory.
      // Absolute joint frames from a different rig stretch the skin.
      const initial = new THREE.Quaternion().fromArray(firstFrame, i * 7 + 3).normalize();
      bone.quaternion.multiply(initial.invert()).multiply(base[i].rotation);
    }
    bone.quaternion.premultiply(rotationOf(bone.parent.matrixWorld).invert());
    const keepArm = proArms && /^(upper_arm|forearm|hand)[LR]$/.test(TABLE[i][0]);
    if (!keepArm && (!legacy || i === 0)) bone.position.copy(bone.parent.worldToLocal(new THREE.Vector3(x, y, z)));
    bone.updateWorldMatrix(false, true); // the next segments hang from these bones
  });
  refresh(group);
}
