// Pose state of a UAL mannequin: the local transform (position, quaternion and scale, which the rest pose
// itself uses) of each of its 65 bones, captured and restored number for number. A state is tied to the rig's identity
// (armature and inverse bind matrices) and topology (bone names and parents); restoring checks both before touching
// any bone. Works on the THREE group that holds the rig's SkinnedMesh; no THREE import, no scene knowledge.

export const BODY_STATE_SCHEMA = 1;
export const RIG_BONES = 65;

function skeletonOf(group) {
  const skinned = [];
  group?.traverse?.((object) => { if (object.isSkinnedMesh) skinned.push(object); });
  if (skinned.length !== 2) {
    throw new Error(`O grupo precisa conter as duas SkinnedMesh de um manequim UAL (encontradas ${skinned.length}).`);
  }
  const bones = skinned[0].skeleton?.bones ?? [];
  if (bones.length !== RIG_BONES) {
    throw new Error(`O rig original tem ${RIG_BONES} ossos; este esqueleto tem ${bones.length}.`);
  }
  const other = skinned[1].skeleton;
  if (other?.bones.length !== bones.length || bones.some((bone, i) =>
    other.bones[i] !== bone || !other.boneInverses[i].equals(skinned[0].skeleton.boneInverses[i]))) {
    throw new Error('As malhas UAL precisam compartilhar o mesmo esqueleto e pose de referência.');
  }
  // The bones must live in this group, or a restore would move another body.
  for (let ancestor of bones) {
    while (ancestor && ancestor !== group) ancestor = ancestor.parent;
    if (!ancestor) throw new Error('Os ossos do rig não pertencem a este grupo.');
  }
  return skinned[0].skeleton;
}

// FNV-1a over the float32 words of the inverse bind matrices: equal for every clone of one rig, different between rigs.
function bindPrint(skeleton) {
  const words = new Uint32Array(new Float32Array(skeleton.boneInverses.flatMap((matrix) => matrix.elements)).buffer);
  let hash = 0x811c9dc5;
  for (const word of words) {
    for (let shift = 0; shift < 32; shift += 8) hash = Math.imul(hash ^ ((word >>> shift) & 0xff), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function identity(skeleton) {
  const { bones } = skeleton;
  const names = bones.map((bone) => bone.name);
  if (new Set(names).size !== names.length) throw new Error('O rig tem ossos com nomes repetidos.');
  return {
    armature: bones.find((bone) => !bone.parent?.isBone)?.parent?.name ?? '',
    bind: bindPrint(skeleton),
    names,
    parents: bones.map((bone) => bones.indexOf(bone.parent)),
  };
}

const sameList = (a, b) => Array.isArray(a) && a.length === b.length && Array.from(a).every((value, i) => value === b[i]);

export function captureBodyState(group) {
  const skeleton = skeletonOf(group);
  return {
    schema: BODY_STATE_SCHEMA,
    rig: identity(skeleton),
    // Per bone, in skeleton order: position x y z, quaternion x y z w, scale x y z.
    bones: skeleton.bones.map(({ position: p, quaternion: q, scale: s }) => [p.x, p.y, p.z, q.x, q.y, q.z, q.w, s.x, s.y, s.z]),
  };
}

export function restoreBodyState(group, state) {
  const skeleton = skeletonOf(group);
  if (state?.schema !== BODY_STATE_SCHEMA) throw new Error('Estado de corpo com esquema desconhecido.');
  const rig = identity(skeleton);
  const saved = state.rig ?? {};
  if (!sameList(saved.names, rig.names) || !sameList(saved.parents, rig.parents)) {
    throw new Error('O estado é de outra topologia de ossos: nomes ou hierarquia diferentes.');
  }
  if (saved.armature !== rig.armature || saved.bind !== rig.bind) {
    throw new Error(`O estado é de outro rig (${saved.armature || 'sem nome'}), não deste (${rig.armature}).`);
  }
  const { bones } = state;
  if (!Array.isArray(bones) || bones.length !== RIG_BONES
      || !Array.from(bones).every((values) => Array.isArray(values) && values.length === 10 && Array.from(values).every(Number.isFinite))) {
    throw new Error('O estado precisa de 10 números finitos por osso: posição, quaternion e escala.');
  }
  if (bones.some((values) => Math.abs(Math.hypot(values[3], values[4], values[5], values[6]) - 1) > 1e-3)) {
    throw new Error('O estado tem um quaternion de osso que não é unitário.');
  }
  // Everything is checked before the first bone moves. Exact copy, no normalising or recomposing: a capture
  // restored is the capture, number for number.
  skeleton.bones.forEach((bone, i) => {
    const [px, py, pz, qx, qy, qz, qw, sx, sy, sz] = bones[i];
    bone.position.set(px, py, pz);
    bone.quaternion.set(qx, qy, qz, qw);
    bone.scale.set(sx, sy, sz);
  });
  group.updateMatrixWorld(true);
}
