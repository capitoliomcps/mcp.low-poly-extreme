// Physical map of an original Body-kun rig as 17 rigid segments: pelvis, abdomen, thorax, neck, head and, per side,
// upper arm, forearm, hand, thigh, shin and foot. Each of the 54 bones that carry vertices belongs to exactly one
// segment, and every vertex follows a single bone, so a segment moves as one rigid piece.
// A segment's frame is its first bone: origin at that bone (the joint with the parent segment) and the bone's world
// rotation (the rig's bone scales are uniform, so the frame is rigid). Mass: de Leva (1996) fractions of the nominal
// 70 kg actor of stance.js, per model. Geometry: box of the segment's vertices in its frame, as posed; centre of mass
// at the box centre and the inertia of a solid box. Engine axes (three.js world, Y up), metres, seconds, radians.

import * as THREE from 'three';
import { captureBodyState } from './body-state.js';

export const BODY_SEGMENTS_SCHEMA = 1;
export const NOMINAL_MASS_KG = 70;

const fingers = (side) => ['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap((digit) => [1, 2, 3].map((n) => `${digit}0${n}${side}`));

// Segment, parent segment, bones (the first carries the frame), % of body mass male / female. de Leva's lower,
// middle and upper trunk are the pelvis, abdomen and thorax.
// ponytail: de Leva's head reaches C7; the neck takes 1/6 of it, an assumption until a measured split exists.
const TABLE = [
  ['pelvis', null, ['pelvis'], 11.17, 12.47],
  ['abdomen', 'pelvis', ['spine01', 'spine02'], 16.33, 14.65],
  ['thorax', 'abdomen', ['chest', 'clavicleL', 'clavicleR'], 15.96, 15.45],
  ['neck', 'thorax', ['neck'], 6.94 / 6, 6.68 / 6],
  ['head', 'neck', ['head'], 6.94 * 5 / 6, 6.68 * 5 / 6],
  ...['L', 'R'].flatMap((side) => [
    [`upper_arm${side}`, 'thorax', [`upper_arm${side}`], 2.71, 2.55],
    [`forearm${side}`, `upper_arm${side}`, [`elbow${side}`, `forearm${side}`], 1.62, 1.38],
    [`hand${side}`, `forearm${side}`, [`hand${side}`, ...fingers(side)], .61, .56],
    [`thigh${side}`, 'pelvis', [`thigh${side}`], 14.16, 14.78],
    [`shin${side}`, `thigh${side}`, [`knee${side}`, `shin${side}`], 4.33, 4.81],
    [`foot${side}`, `shin${side}`, [`foot${side}`], 1.37, 1.29],
  ]),
];
const MODELS = { CHAR_Homem_RIG: ['male', 3], CHAR_Mulher_RIG: ['female', 4] };

// Parents always come before their children.
export const SEGMENTS = TABLE.map(([name, parent, bones]) => ({ name, parent, bones: [...bones] }));

function rigOf(group) {
  const { armature, bind } = captureBodyState(group).rig; // one original 63-bone rig, inside this group
  if (!MODELS[armature]) throw new Error(`Não há tabela de massas para o rig ${armature || 'sem nome'}.`);
  let mesh;
  group.traverse((object) => { if (object.isSkinnedMesh) mesh = object; });
  const bones = new Map(mesh.skeleton.bones.map((bone) => [bone.name, bone]));
  const missing = TABLE.flatMap(([, , names]) => names).find((name) => !bones.has(name));
  if (missing) throw new Error(`O rig não tem o osso ${missing}.`);
  const [model, column] = MODELS[armature];
  const total = TABLE.reduce((sum, row) => sum + row[column], 0); // the female table adds to 99.99 %
  return { rig: { armature, bind }, model, mesh, bones, masses: TABLE.map((row) => NOMINAL_MASS_KG * row[column] / total) };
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
function boxes(mesh, at) {
  const segmentOf = new Map(TABLE.flatMap(([, , names], i) => names.map((name) => [name, i])));
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
  const inverse = at.map(({ rotation }) => rotation.clone().invert());
  const result = at.map(() => new THREE.Box3()), vertex = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    let main = 0;
    for (let j = 1; j < 4; j++) if (skinWeight.getComponent(i, j) > skinWeight.getComponent(i, main)) main = j;
    const bone = mesh.skeleton.bones[skinIndex.getComponent(i, main)].name, s = segmentOf.get(bone);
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
  const { rig, model, mesh, bones, masses } = rigOf(group);
  refresh(group);
  const at = frames(bones), shapes = boxes(mesh, at);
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
export function applySegmentPoses(group, segments) {
  const { bones } = rigOf(group);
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
  TABLE.forEach(([, , [first]], i) => {
    const bone = bones.get(first), [x, y, z, qx, qy, qz, qw] = poses[i];
    bone.quaternion.set(qx, qy, qz, qw).normalize().premultiply(rotationOf(bone.parent.matrixWorld).invert());
    bone.position.copy(bone.parent.worldToLocal(new THREE.Vector3(x, y, z)));
    bone.updateWorldMatrix(false, true); // the next segments hang from these bones
  });
  refresh(group);
}
