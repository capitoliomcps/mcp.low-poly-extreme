// The UAL clip player binds directly to the imported joint names. Keep the
// director's anatomical controls separate so IK never renames a clip target.
const names = {
  pelvis: 'pelvis', spine01: 'spine_01', spine02: 'spine_02', chest: 'spine_03',
  neck: 'neck_01', head: 'Head',
};
for (const side of ['L', 'R']) {
  const suffix = '_' + side.toLowerCase();
  for (const [control, joint] of Object.entries({
    clavicle: 'clavicle', upper_arm: 'upperarm', elbow: 'lowerarm', hand: 'hand',
    thigh: 'thigh', knee: 'calf', foot: 'foot', toe: 'ball',
  })) names[control + side] = joint + suffix;
  for (const digit of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
    // The UAL2 female mesh also weights the tips of the four long fingers.
    if (digit !== 'thumb') names[digit + '04' + side] = digit + '_04_leaf' + suffix;
    for (const i of [1, 2, 3]) names[digit + '0' + i + side] = digit + '_0' + i + suffix;
  }
}

export function jointName(control) {
  if (!Object.hasOwn(names, control)) throw new Error('Controle UAL desconhecido: ' + control);
  return names[control];
}

export function controls(object) {
  const native = new Map();
  object.traverse(node => { if (node.isBone) native.set(node.name, node); });
  return new Map(Object.entries(names).map(([control, name]) => {
    if (!native.has(name)) throw new Error('O manequim UAL não tem o osso ' + name);
    return [control, native.get(name)];
  }));
}

// Segment ownership is discrete. The actual vertex position still uses every weight.
export function owner(mesh, i) {
  const { skinIndex, skinWeight } = mesh.geometry.attributes;
  let main = 0;
  for (let j = 1; j < 4; j++)
    if (skinWeight.getComponent(i, j) > skinWeight.getComponent(i, main)) main = j;
  return mesh.skeleton.bones[skinIndex.getComponent(i, main)].name;
}

export function skins(object) {
  const meshes = [];
  object.traverse(node => { if (node.isSkinnedMesh) meshes.push(node); });
  return meshes;
}

export function footSide(name) {
  return /^(foot|ball)_[lr]$/.test(name) ? name.at(-1).toUpperCase() : null;
}

// Combined world transform of a point in bind coordinates. Normalize the
// homogeneous row as getVertexPosition does after the weighted sum.
export function skinMatrix(mesh, i, matrix, scratch) {
  const { skinIndex, skinWeight } = mesh.geometry.attributes;
  const { bones, boneInverses } = mesh.skeleton;
  const e = matrix.elements;
  e.fill(0);
  for (let k = 0; k < 4; ++k) {
    const weight = skinWeight.getComponent(i, k);
    if (!weight) continue;
    const j = skinIndex.getComponent(i, k);
    scratch.multiplyMatrices(bones[j].matrixWorld, boneInverses[j]);
    for (let n = 0; n < 16; ++n) e[n] += weight * scratch.elements[n];
  }
  e[15] = 1;
  return matrix.multiply(mesh.bindMatrix).premultiply(mesh.bindMatrixInverse).premultiply(mesh.matrixWorld);
}
