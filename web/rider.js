import { recoveryRig } from './recovery.js';
import { stanceEstimator } from './stance.js';
import { palmSurface } from './palm-contact.js';
import * as THREE from 'three';
import { controls } from './ual-rig.js';
import { isFemale, mannequinAssets } from './actor-mode.js';
import { walkingPose } from './walking.js';
import { carryHandle, smoothProgress } from './carry-motion.js';
import { createMannequin, buildUniversalMannequin, preloadUniversalActors } from './universal-characters.js';
import { preloadLibraryVehicles } from './library-vehicles.js';

const toRadians = Math.PI / 180;
const axisX = new THREE.Vector3(1, 0, 0);
const axisY = new THREE.Vector3(0, 1, 0);
const axisZ = new THREE.Vector3(0, 0, 1);

export async function preloadRiders(spec) {
  await Promise.all([preloadUniversalActors(mannequinAssets(spec)), preloadLibraryVehicles(spec)]);
}

function matte(color, roughness = 0.85, metalness = 0.05) {
  return new THREE.MeshStandardMaterial({
    color, roughness, metalness, flatShading: true,
  });
}

function mesh(name, geometry, material) {
  const object = new THREE.Mesh(geometry, material);
  object.name = name;
  object.castShadow = true;
  object.receiveShadow = true;
  return object;
}

function point(values) {
  return new THREE.Vector3(...values);
}

function position(object) {
  return object.getWorldPosition(new THREE.Vector3());
}

function worldRotation(object) {
  return object.getWorldQuaternion(new THREE.Quaternion());
}

function setRotation(object, worldQuaternion) {
  object.quaternion.copy(worldRotation(object.parent).invert().multiply(worldQuaternion));
  object.updateWorldMatrix(false, true);
}

function attach(bone, object, at, orientation) {
  object.position.copy(bone.worldToLocal(at.clone()));
  object.quaternion.copy(worldRotation(bone).invert().multiply(orientation));
  bone.add(object);
}

function modelInstance(model, color) {
  const group = createMannequin(color, model);
  return { group, bones: controls(group) };
}

function aim(bone, child, target) {
  const origin = position(bone);
  const from = position(child).sub(origin).normalize();
  const to = target.clone().sub(origin).normalize();
  const delta = new THREE.Quaternion().setFromUnitVectors(from, to);
  setRotation(bone, delta.multiply(worldRotation(bone)));
}

function reach(bones, names, target, bendDirection) {
  const [start, hinge, end] = names.map((name) => bones.get(name));
  const origin = position(start);
  const mid = position(hinge);
  const upperLength = origin.distanceTo(mid);
  const lowerLength = mid.distanceTo(position(end));
  const axis = target.clone().sub(origin).normalize();
  const distance = THREE.MathUtils.clamp(
    origin.distanceTo(target), Math.abs(upperLength - lowerLength) + 0.0001,
    upperLength + lowerLength - 0.0001,
  );
  const along = (upperLength ** 2 - lowerLength ** 2 + distance ** 2) / (2 * distance);
  const height = Math.sqrt(Math.max(0, upperLength ** 2 - along ** 2));
  const sideways = bendDirection.addScaledVector(axis, -bendDirection.dot(axis)).normalize();
  const elbow = origin.clone().addScaledVector(axis, along).addScaledVector(sideways, height);
  const wrist = origin.clone().addScaledVector(axis, distance);
  aim(start, hinge, elbow);
  aim(hinge, end, wrist);
}

function bend(bone, degrees) {
  bone.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(axisX, degrees * toRadians));
}

// In the native hand frame +Y runs along the fingers, ±X faces the palm.
const palmFrame = side => new THREE.Quaternion().setFromAxisAngle(axisY, (side === 'R' ? 1 : -1) * Math.PI / 2);

export function grip(bones, side, amount = 1) {
  const sign = side === 'L' ? 1 : -1;
  for (const digit of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
    const rotations = digit === 'thumb'
      ? [[0.80727001, sign * 0.66783219, sign * -0.37238332], [0.55944915, 0, 0], [0.47109777, 0, 0]]
      : [[0.55, 0, 0], [1.08, 0, 0], [0.62, 0, 0]];
    for (const [index, angles] of rotations.entries()) {
      const bone = bones.get(digit + '0' + (index + 1) + side);
      const [x, y, z] = angles.map((angle) => angle * amount);
      bone.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z)));
    }
  }
}

function shell(rows, { sides = 12, arc = Math.PI, center = 0, close = true, profile = () => 0 } = {}) {
  const positions = [];
  const indices = [];
  const columns = close ? sides : sides + 1;
  for (const [height, front, back, width, shift = 0] of rows) {
    for (let column = 0; column < columns; column++) {
      const angle = center - arc + 2 * arc * column / sides;
      const cosine = Math.cos(angle);
      positions.push(
        shift + cosine * (cosine >= 0 ? front : back),
        height + profile(angle, height),
        width * Math.sin(angle),
      );
    }
  }
  for (let row = 0; row < rows.length - 1; row++) {
    for (let column = 0; column < sides; column++) {
      const next = (column + 1) % columns;
      const a = row * columns + column;
      const d = row * columns + next;
      indices.push(a, a + columns, d, d, a + columns, d + columns);
    }
  }
  if (close) {
    const last = (rows.length - 1) * columns;
    for (let column = 1; column < columns - 1; column++) {
      indices.push(0, column, column + 1, last, last + column + 1, last + column);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function addShell(group, name, rows, material, options) {
  group.add(mesh(name, shell(rows, options), material));
}

function helmet(armorColor) {
  const group = new THREE.Group();
  group.name = 'Capacete integral';
  const crown = matte(armorColor.clone().lerp(new THREE.Color('#12161a'), 0.36), 0.66, 0.09);
  const graphite = matte('#282d33', 0.76);
  const rubber = matte('#101419');
  const visor = matte('#1b2632', 0.36, 0.27);
  const visorTop = matte('#2f4558', 0.47, 0.18);
  const titanium = matte('#a7afb7', 0.63, 0.11);

  addShell(group, 'Casco facetado', [
    [-0.137, 0.134, 0.103, 0.103, 0.001],
    [-0.105, 0.175, 0.137, 0.120, -0.009],
    [-0.047, 0.151, 0.147, 0.122, -0.008],
    [0.064, 0.163, 0.145, 0.119, -0.013],
    [0.120, 0.138, 0.136, 0.108, -0.015],
    [0.155, 0.109, 0.111, 0.088, -0.016],
    [0.183, 0.061, 0.072, 0.057, -0.020],
  ], crown);

  const eyePort = { sides: 10, arc: 1.41, close: false, profile: (angle) => -0.025 * Math.cos(angle) ** 5 };
  addShell(group, 'Borracha da viseira', [
    [-0.040, 0.166, 0.153, 0.123, -0.006],
    [-0.010, 0.167, 0.152, 0.123, -0.007],
    [0.072, 0.170, 0.149, 0.122, -0.010],
    [0.085, 0.167, 0.149, 0.120, -0.011],
  ], rubber, eyePort);
  addShell(group, 'Viseira fumê', [
    [-0.026, 0.171, 0.151, 0.125, -0.005],
    [0.015, 0.174, 0.151, 0.124, -0.007],
    [0.064, 0.173, 0.149, 0.124, -0.010],
  ], visor, { ...eyePort, arc: 1.31 });
  addShell(group, 'Reflexo superior da viseira', [
    [0.046, 0.176, 0.149, 0.1245, -0.009],
    [0.065, 0.174, 0.149, 0.1245, -0.010],
  ], visorTop, { ...eyePort, arc: 1.27 });
  addShell(group, 'Contorno de proteção no queixo', [
    [-0.050, 0.172, 0.151, 0.125, -0.004],
    [-0.035, 0.175, 0.151, 0.126, -0.005],
  ], titanium, { ...eyePort, arc: 1.24 });
  addShell(group, 'Entrada de ar do queixo', [
    [-0.105, 0.180, 0.149, 0.127, -0.001],
    [-0.087, 0.173, 0.149, 0.127, 0.004],
    [-0.080, 0.167, 0.149, 0.127, 0.005],
  ], graphite, { ...eyePort, arc: 0.56, profile: (angle) => 0.012 * Math.cos(angle) });
  for (const side of [-1, 1]) {
    const hinge = mesh('Dobradiça da viseira', new THREE.CylinderGeometry(0.026, 0.031, 0.013, 6), graphite);
    hinge.position.set(0.01, 0.025, side * 0.117);
    hinge.rotation.x = Math.PI / 2;
    group.add(hinge);
  }
  return group;
}

function fittedShell(bone, name, at, along, material, rows, sides = 8) {
  const object = mesh(name, shell(rows, { sides }), material);
  const orientation = new THREE.Quaternion().setFromUnitVectors(axisY, along);
  attach(bone, object, at, orientation);
}

function segment(bone, end, name, material, width, thickness, fraction, side = 0, projection = 0) {
  const start = position(bone);
  const finish = position(end);
  const half = start.distanceTo(finish) * 0.37;
  const direction = finish.clone().sub(start).normalize();
  const at = start.lerp(finish, fraction).addScaledVector(axisZ, side * projection);
  fittedShell(bone, name, at, direction, material, [
    [-half, thickness * 0.55, thickness * 0.54, width * 0.50],
    [-half * 0.39, thickness, thickness * 0.89, width],
    [half * 0.56, thickness * 0.93, thickness * 0.80, width * 0.94],
    [half, thickness * 0.64, thickness * 0.54, width * 0.68],
  ]);
}

function ridingSuit(bones, color) {
  const armor = matte(color.clone().lerp(new THREE.Color('#75838e'), 0.23), 0.73);
  const hardPoints = matte(color.clone().lerp(new THREE.Color('#161c23'), 0.31), 0.78);
  const seams = matte(color.clone().lerp(new THREE.Color('#879099'), 0.48), 0.82);
  for (const [side, sign] of [['L', -1], ['R', 1]]) {
    const b = (name) => bones.get(name + side);
    segment(b('upper_arm'), b('elbow'), 'Ombreira facetada', armor, 0.079, 0.080, 0.33, sign, 0.014);
    segment(b('elbow'), b('hand'), 'Proteção do antebraço', hardPoints, 0.054, 0.053, 0.43, sign, 0.008);
    segment(b('thigh'), b('knee'), 'Painel lateral da calça', armor, 0.068, 0.071, 0.54, sign, 0.018);
    segment(b('knee'), b('foot'), 'Joelheira', hardPoints, 0.064, 0.062, 0.28, sign, 0.013);
    segment(b('knee'), b('foot'), 'Caneleira', armor, 0.057, 0.056, 0.66, sign, 0.011);
    const hand = b('hand');
    const handFront = position(b('middle01'));
    segment(hand, b('middle01'), 'Luva de pilotagem', hardPoints, 0.047, 0.032, 0.33);
    const knuckles = mesh('Proteção dos nós dos dedos', new THREE.BoxGeometry(0.024, 0.015, 0.061), seams);
    attach(hand, knuckles, handFront.add(point([0, 0.017, 0])), new THREE.Quaternion());
  }
  const chest = bones.get('chest');
  const spine = bones.get('spine01');
  const up = position(bones.get('neck')).sub(position(spine)).normalize();
  const back = new THREE.Vector3().crossVectors(up, axisZ).negate().normalize();
  const at = position(spine).lerp(position(bones.get('neck')), 0.60).addScaledVector(back, 0.105);
  fittedShell(chest, 'Protetor dorsal articulado', at, up, armor, [
    [-0.174, 0.027, 0.023, 0.049],
    [-0.094, 0.039, 0.029, 0.082],
    [0.070, 0.046, 0.038, 0.109],
    [0.138, 0.032, 0.023, 0.077],
  ]);
  for (const offset of [-0.068, 0.021, 0.090]) {
    const band = mesh('Friso do protetor dorsal', new THREE.BoxGeometry(0.009, 0.013, 0.135), seams);
    attach(chest, band, at.clone().addScaledVector(up, offset).addScaledVector(back, 0.041),
      new THREE.Quaternion().setFromUnitVectors(axisY, up));
  }
}

export function buildRider(model, mounts, color = '#384655') {
  const baseColor = new THREE.Color(color);
  const cloth = baseColor.clone().lerp(new THREE.Color('#1e2630'), 0.30);
  const { group, bones } = modelInstance(model, cloth);
  group.name = 'Piloto ' + group.name;
  const pelvis = bones.get('pelvis');
  const hips = point(mounts.seat).add(point([0.018, 0.080, 0]));
  const restFeet = ['L', 'R'].map((side) => worldRotation(bones.get('foot' + side)));
  const restHead = worldRotation(bones.get('head'));
  pelvis.position.copy(pelvis.parent.worldToLocal(hips));
  for (const [name, angle] of [['pelvis', 28], ['spine01', 20], ['spine02', 9], ['chest', 10], ['neck', -12]]) {
    bend(bones.get(name), angle);
  }
  group.updateMatrixWorld(true);

  const localAcross = axisZ.clone().negate();
  const localForward = point([0.88, -0.475, 0]).normalize();
  const localDown = new THREE.Vector3().crossVectors(localAcross, localForward);
  const handRotation = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(localAcross, localForward, localDown),
  );
  for (const [index, side] of ['L', 'R'].entries()) {
    const sign = index === 0 ? -1 : 1;
    const wrist = point(mounts.grips[index]).add(point([-0.069, 0.043, 0]));
    const peg = point(mounts.footrests[index]).add(point([-0.082, 0.110, 0]));
    reach(bones, ['upper_arm', 'elbow', 'hand'].map((name) => name + side), wrist, point([-0.30, -0.57, sign * 0.83]));
    setRotation(bones.get('hand' + side), handRotation.clone().multiply(palmFrame(side)));
    grip(bones, side);
    reach(bones, ['thigh', 'knee', 'foot'].map((name) => name + side), peg, point([1, 0.09, sign * 0.65]));
    setRotation(bones.get('foot' + side), new THREE.Quaternion().setFromAxisAngle(axisZ, -0.10).multiply(restFeet[index]));
  }

  const head = bones.get('head');
  const tilt = new THREE.Quaternion().setFromAxisAngle(axisZ, -0.10);
  setRotation(head, tilt.clone().multiply(restHead));
  // The UAL head pivot is at the neck. Centre the shell over the skull.
  const crown = position(head).add(point([0.010, 0.104, 0]).applyQuaternion(tilt));
  attach(head, helmet(baseColor), crown, tilt);
  ridingSuit(bones, baseColor);
  group.updateMatrixWorld(true);
  group.userData.lowPolyRider = true;
  const rest = [...bones.values()].map(bone => ({ bone, position: bone.position.clone(), quaternion: bone.quaternion.clone(), scale: bone.scale.clone() }));
  const anchors = ['L', 'R'].flatMap(side => ['hand', 'foot'].map(name => ({
    name: name + side, target: group.worldToLocal(position(bones.get(name + side))),
    orientation: worldRotation(group).invert().multiply(worldRotation(bones.get(name + side))),
  })));
  const restHips = group.worldToLocal(position(pelvis));
  group.userData.updateRider = ({ crouch = 0, rise = 0, lean = 0 } = {}) => {
    for (const item of rest) {
      item.bone.position.copy(item.position); item.bone.quaternion.copy(item.quaternion); item.bone.scale.copy(item.scale);
    }
    group.updateWorldMatrix(true, true);
    if (crouch || rise || lean) {
      const hipTarget = restHips.clone().add(point([crouch * .055 + rise * .10, rise * .10 - crouch * .045, Math.sin(lean * toRadians) * .025]));
      pelvis.position.copy(pelvis.parent.worldToLocal(group.localToWorld(hipTarget)));
      group.updateWorldMatrix(true, true);
      const leaningAxis = axisX.clone().applyQuaternion(worldRotation(group));
      setRotation(pelvis, new THREE.Quaternion().setFromAxisAngle(leaningAxis, lean * toRadians).multiply(worldRotation(pelvis)));
      for (const name of ['spine01', 'spine02', 'chest']) bend(bones.get(name), crouch * 8);
      group.updateWorldMatrix(true, true);
      for (const side of ['L', 'R']) {
        const sign = side === 'L' ? -1 : 1;
        const hand = anchors.find(anchor => anchor.name === 'hand' + side);
        const foot = anchors.find(anchor => anchor.name === 'foot' + side);
        const rootRotation = worldRotation(group);
        reach(bones, ['upper_arm', 'elbow', 'hand'].map(name => name + side),
          group.localToWorld(hand.target.clone()), point([-.30, -.57, sign * .83]).applyQuaternion(rootRotation));
        setRotation(bones.get(hand.name), rootRotation.clone().multiply(hand.orientation));
        reach(bones, ['thigh', 'knee', 'foot'].map(name => name + side),
          group.localToWorld(foot.target.clone()), point([1, .09, sign * .65]).applyQuaternion(rootRotation));
        setRotation(bones.get(foot.name), rootRotation.clone().multiply(foot.orientation));
      }
      group.updateWorldMatrix(true, true);
    }
    group.userData.riderAnchors = anchors.map(anchor => {
      const target = group.localToWorld(anchor.target.clone()), actual = position(bones.get(anchor.name));
      return { name: anchor.name, target: target.toArray(), actual: actual.toArray(), error_m: target.distanceTo(actual) };
    });
  };
  group.userData.updateRider();
  return group;
}

export function buildSeatedActor(model, color = '#52627a', driving = false, action = null) {
  const { group, bones } = modelInstance(model, color);
  group.name += ' sentado';
  // Pose once in model space: car translation must never trigger the pedestrian gait.
  const pelvis = bones.get('pelvis');
  pelvis.position.copy(pelvis.parent.worldToLocal(point([0, .80, 0])));
  group.updateMatrixWorld(true);
  for (const [side, sign] of [['L', -1], ['R', 1]]) {
    reach(bones, ['thigh', 'knee', 'foot'].map(name => name + side),
      point([.46, .32, sign * .15]), point([1, .05, sign * .12]));
    const hand = driving ? [.48, 1.04, sign * .18] : [.28, .95, sign * .15];
    reach(bones, ['upper_arm', 'elbow', 'hand'].map(name => name + side),
      point(hand), point([-.2, -.7, sign * .4]));
    grip(bones, side, driving ? .75 : .35);
  }
  group.updateMatrixWorld(true);
  if (action) {
    const rest = [...bones.values()].map(bone => ({ bone, position: bone.position.clone(), quaternion: bone.quaternion.clone() }));
    const smooth = (a, b, t) => { const u = THREE.MathUtils.clamp((t - a) / (b - a), 0, 1); return u * u * (3 - 2 * u); };
    const fingerDirection = point([.88, -.475, 0]).normalize();
    const across = axisZ.clone().negate();
    const wristBasis = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(
      across, fingerDirection, new THREE.Vector3().crossVectors(across, fingerDirection)));
    const grips = [['R', point([-.22, -.04, 0])], ['L', point([.18, -.035, 0])]];
    group.userData.updateSeatedAction = (seconds, prop) => {
      if (!prop) return;
      for (const item of rest) { item.bone.position.copy(item.position); item.bone.quaternion.copy(item.quaternion); }
      group.updateWorldMatrix(true, true);
      const amount = smooth(action.turn_start, action.aim_at, seconds) * (1 - smooth(action.recover_at, action.end, seconds));
      const recoil = smooth(action.shot_at, action.shot_at + .04, seconds) * (1 - smooth(action.shot_at + .04, action.shot_at + .18, seconds));
      const rootRotation = worldRotation(group);
      const up = axisY.clone().applyQuaternion(rootRotation);
      // Only the upper body turns. The cached seated pelvis and leg chains never receive a gait.
      for (const [name, degrees] of [['spine01', 25], ['spine02', 35], ['chest', 50], ['neck', 30], ['head', 40]]) {
        const bone = bones.get(name);
        setRotation(bone, new THREE.Quaternion().setFromAxisAngle(up, degrees * amount * toRadians).multiply(worldRotation(bone)));
      }
      const localAim = new THREE.Quaternion().setFromAxisAngle(axisY, (90 + 90 * amount) * toRadians);
      const origin = point([.30, .98, 0]).lerp(point([-.30, 1.25, -.22]), amount);
      origin.addScaledVector(axisX.clone().applyQuaternion(localAim), -.055 * recoil);
      const worldAim = rootRotation.clone().multiply(localAim);
      prop.position.copy(prop.parent.worldToLocal(group.localToWorld(origin)));
      prop.quaternion.copy(worldRotation(prop.parent).invert().multiply(worldAim));
      prop.updateWorldMatrix(true, true);
      for (const [side, anchor] of grips) {
        const handOrientation = worldAim.clone().multiply(wristBasis);
        const contact = prop.localToWorld(anchor.clone());
        const handLength = .06 * group.getWorldScale(new THREE.Vector3()).x;
        const wrist = contact.clone().addScaledVector(axisY.clone().applyQuaternion(handOrientation), -handLength);
        const bendDirection = point([-.2, -.8, side === 'L' ? -.5 : .5]).applyQuaternion(worldAim);
        reach(bones, ['upper_arm', 'elbow', 'hand'].map(name => name + side), wrist, bendDirection);
        setRotation(bones.get('hand' + side), handOrientation.multiply(palmFrame(side)));
        grip(bones, side, .55);
      }
      group.updateWorldMatrix(true, true);
      group.userData.inspectSeatedAction = () => ({ amount, recoil, grips: grips.map(([side, anchor]) => {
        const expected = prop.localToWorld(anchor.clone());
        const actual = bones.get('hand' + side).localToWorld(point([0, .06, 0]));
        return { side, error_m: actual.distanceTo(expected), expected: expected.toArray(), actual: actual.toArray() };
      }) });
    };
  }
  return group;
}

// Rotate about the line through both hip sockets. Counter-rotate each
// thigh in world space so both feet keep their authored ground transforms.
function supportedPose(bones) {
  const [pelvis, left, right, spine, chest] =
    ['pelvis','thighL','thighR','spine01','chest'].map(name=>bones.get(name));
  const rest = [pelvis,left,right,spine,chest].map(b=>[b,b.quaternion.clone()]);
  const base = pelvis.position.clone();
  return (direction, requested, height) => {
    for (const [b,q] of rest) b.quaternion.copy(q);
    pelvis.position.copy(base);
    pelvis.updateWorldMatrix(true,true);
    const pivot = position(left).lerp(position(right),.5);
    const angle = direction * .065 * Math.tanh(requested*Math.max(0,height-pivot.y)/.065);
    if (!angle) return 0;
    const axis = position(right).sub(position(left)).normalize();
    if (axis.z < 0) axis.negate();
    const legs = [worldRotation(left),worldRotation(right)];
    const turn = (bone, fraction) => {
      const delta = new THREE.Quaternion().setFromAxisAngle(axis, angle*fraction);
      if (bone === pelvis) {
        const p = position(pelvis).sub(pivot).applyQuaternion(delta).add(pivot);
        pelvis.position.copy(pelvis.parent.worldToLocal(p));
      }
      setRotation(bone,delta.multiply(worldRotation(bone)));
    };
    turn(pelvis,.45);
    setRotation(left,legs[0]);
    setRotation(right,legs[1]);
    turn(spine,.35);
    turn(chest,.20);
    return angle;
  };
}

function prepareContactPalm(group, bones, rightFingers, open, local, supported, rigid, female) {
  const balance = supported && supportedPose(bones);
  const recover = supported === 'recovery' && recoveryRig(group,bones);
  const stance = (supported === 'balanced' || recover) && stanceEstimator(group,bones);
  const arm = ['upper_armR', 'elbowR', 'handR'];
  const hand = bones.get('handR');
  const joints = [...arm.map(name => bones.get(name)), ...rightFingers];
  const clavicle = bones.get('clavicleR');
  if (female) joints.push(clavicle);
  const rest = joints.map(bone => bone.quaternion.clone());
  const wristAtRest = group.worldToLocal(position(hand));
  const scaleAtRest = hand.scale.clone();
  rightFingers.forEach((bone, i) => bone.quaternion.copy(open[i]));
  group.updateWorldMatrix(true, false);
  group.updateMatrixWorld(true);
  // Sample vertices bound to the articulated hand so thickness follows the skinned mesh.
  let support;
  const points = [], seam = [];
  const palmCenter = new THREE.Vector3();
  let palmCount = 0;
  const vertex = new THREE.Vector3();
  group.traverse(mesh => {
    if (!mesh.isSkinnedMesh) return;
    const weights = mesh.geometry.getAttribute('skinWeight');
    const indices = mesh.geometry.getAttribute('skinIndex');
    const palmJoints = new Set([hand, ...rightFingers]);
    for (let i = 0; i < weights.count; i++) {
      let sum = 0, palmWeight = 0;
      for (let j = 0; j < 4; j++) {
        const bone = mesh.skeleton.bones[indices.getComponent(i, j)];
        const weight = weights.getComponent(i, j);
        if (palmJoints.has(bone)) sum += weight;
        if (bone === hand) palmWeight += weight;
      }
      if (sum < .999) {
        // Wrist vertices blend the forearm and palm. They follow the patch
        // under compression, but cannot define a fixed hand-space target.
        if (sum >= .5) seam.push([mesh, i, false]);
        continue;
      }
      const local = hand.worldToLocal(mesh.localToWorld(mesh.getVertexPosition(i, vertex))).applyQuaternion(palmFrame('R'));
      if (!support || local.z > support.point.z) support = { mesh, index: i, point: local.clone() };
      const isPalm = palmWeight >= .5;
      if (isPalm) { palmCenter.add(local); palmCount++; }
      points.push([mesh, i, isPalm, local.clone()]);
    }
  });
  joints.forEach((bone, i) => bone.quaternion.copy(rest[i]));
  if (!support || !palmCount) throw new Error('O rig precisa de uma superfície articulada para o contato da mão.');
  palmCenter.divideScalar(palmCount);
  // Align the anatomical palm in the contact plane. Limit depth by the full hand, including fingers.
  const alignment = palmCenter.clone();
  alignment.z = support.point.z;
  // Rigid pair contacts require the same point of support on both hulls.
  // Use the exposed point instead of a projected centre on the palm.
  if (rigid) alignment.copy(support.point);
  // Allow for the model-specific projection of the wrist beyond the rigid
  // palm when bent. Raise the small pad above that seam on opening.
  if (!rigid) alignment.z += female ? .006 : .003;
  points.push(...seam);
  const surfacePatch = rigid ? null : palmSurface(points, alignment, hand);
  return (target, direction, approach, compression, response, index, withdrawing = false) => {
    const tilt = balance && balance(direction, response?.tilt_pair?.[index] ?? response?.tilt_per_m ?? 0, target.y);
    const step = recover && recover(response.step,direction);
    if (stance && response.correction) {
      const spine = bones.get('spine01');
      const delta = new THREE.Quaternion().setFromEuler(new THREE.Euler(...response.correction[index]));
      setRotation(spine, delta.multiply(worldRotation(spine)));
    }
    joints.forEach((bone, i) => bone.quaternion.copy(rest[i]));
    // Turn the long fingers up before the wrist reaches the contact plane.
    const opening = THREE.MathUtils.smoothstep(approach, 0, .62);
    rightFingers.forEach((bone, i) => bone.quaternion.slerp(open[i], opening));
    hand.scale.copy(scaleAtRest);
    group.updateWorldMatrix(true, false);
    group.updateMatrixWorld(true);
    const normal = point([direction, 0, 0]);
    const orientation = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(
      point([0, 0, -direction]), axisY, normal));
    const scale = hand.getWorldScale(new THREE.Vector3());
    const pad = alignment.clone().multiply(scale);
    // Leave half a micrometre per side for float32 skinning, including at release.
    const skinMargin = 5e-7;
    if (response) pad.z -= response.wrist_advance_m - skinMargin;
    else pad.z = pad.z * (1 - compression) + skinMargin;
    const wrist = target.clone().sub(pad.applyQuaternion(orientation));
    const restOrientation = worldRotation(hand);
    const bend = point([-.25, -.8, rigid ? (female ? .95 : .85) : .35]).applyQuaternion(worldRotation(group));
    if (approach > 0) {
      const goal = group.localToWorld(wristAtRest.clone()).lerp(wrist, approach);
      if (female && !rigid) {
        // Protract the shoulder for longer reaches, without lengthening either bone.
        const shoulder = position(joints[0]), pivot = position(clavicle);
        const axis = shoulder.clone().sub(pivot).cross(goal.clone().sub(pivot)).normalize();
        const extension = shoulder.distanceTo(wrist) / group.getWorldScale(new THREE.Vector3()).x;
        const angle = .38 * opening * THREE.MathUtils.smoothstep(extension, .478, .546);
        setRotation(clavicle, new THREE.Quaternion().setFromAxisAngle(axis, angle).multiply(worldRotation(clavicle)));
      }
      if (response?.arm) {
        const axis = goal.clone().sub(position(joints[0])).normalize();
        bend.applyAxisAngle(axis, -response.arm.swivel_rad * approach);
      }
      const rotation = restOrientation.slerp(orientation.multiply(palmFrame('R')), opening);
      if (withdrawing) {
        // Let the fingertips swing to the outside instead of crossing the
        // other palm while the wrist descends. The left arm mirrors this.
        rotation.premultiply(new THREE.Quaternion().setFromAxisAngle(axisX, direction * Math.PI / 2));
      }
      reach(bones, arm, goal, bend);
      setRotation(hand, rotation);
      if (rigid && !withdrawing) {
        // Solve the final few mm on the posed mesh. Its most exposed
        // vertex may be shared with the forearm instead of the thumb.
        for (let pass = 0; pass < 4; pass++) {
          group.updateMatrixWorld(true);
          let edge = null;
          for (const [mesh, i] of points) {
            mesh.localToWorld(mesh.getVertexPosition(i, vertex));
            if (!edge || direction * (vertex.x - edge.x) > 0) edge = vertex.clone();
          }
          // Half the solver's allowed penetration per actor prevents
          // round-off in the convex hull from preloading resting hands.
          const shift = target.clone().sub(edge).addScaledVector(normal, -.00035);
          if (shift.lengthSq() < 1e-14) break;
          reach(bones, arm, goal.add(shift), bend);
          setRotation(hand, rotation);
        }
      }
      // At zero travel the IK pole and authored elbow need not coincide.
      if (local && approach < .15) {
        const mix = THREE.MathUtils.smoothstep(approach, 0, .15);
        for (let i=0; i<arm.length; i++) joints[i].quaternion.slerp(rest[i], 1-mix);
      }
      if (!response) hand.scale.x *= 1 - compression;
    }
    // SkinnedMesh refreshes its attached bind inverse in updateMatrixWorld.
    group.updateMatrixWorld(true);
    const deformation = surfacePatch?.(target.x + (response?.plane_offset_m ?? 0) - direction * skinMargin,
      direction, response?.depths_m[index] ?? 0, approach);
    let surface = -Infinity, palmSurface = -Infinity;
    const center = new THREE.Vector3();
    for (const [mesh, index, isPalm,, rise] of points) {
      mesh.localToWorld(mesh.getVertexPosition(index, vertex));
      surface = Math.max(surface, direction * vertex.x);
      if (isPalm) {
        palmSurface = Math.max(palmSurface, direction * vertex.x);
        if (!rise) center.add(vertex);
      }
    }
    center.divideScalar(palmCount);
    return { ...(step ? {step} : stance && {stance:stance(direction,response.force_n,target.y)}), ...(balance && {tilt_rad:tilt, wrist_error_m:position(hand).distanceTo(wrist)}), ...(local && deformation && {deformation, elbow: position(bones.get("elbowR")).toArray()}), surface_x: direction * surface, palm_surface_x: direction * palmSurface,
      palm_center: center.toArray(), wrist: position(hand).toArray() };
  };
}

export function buildStandingActor(model, color = '#52627a', carry = false) {
  const { group, bones } = modelInstance(model, color);
  const waist = position(bones.get('pelvis')).y;
  const rightFingers = [...bones].filter(([name]) => /^(thumb|index|middle|ring|pinky)0[1234]R$/.test(name)).map(([, bone]) => bone);
  // Spread the native thumb into the palm plane at full contact.
  const open = rightFingers.map(bone => {
    const q = bone.quaternion.clone();
    return bone.name === 'thumb_01_r' ? q.premultiply(new THREE.Quaternion().setFromAxisAngle(axisZ, -.51)) : q;
  });
  for (const [side, sign] of [['L', -1], ['R', 1]]) {
    const wrist = point([0.049, waist - 0.008, sign * 0.245]);
    reach(bones, ['upper_arm', 'elbow', 'hand'].map((name) => name + side),
      wrist, point([-0.71, -0.05, sign * 0.31]));
    grip(bones, side, 0.24);
  }
  group.updateMatrixWorld(true);
  group.userData.prepareContactPalm = (local, supported, rigid = false) =>
    prepareContactPalm(group, bones, rightFingers, open, local, supported, rigid, isFemale(model));
  // Reuse the original UAL rig. Cache each sagittal axis in its bone's rest frame, not an assumed bone roll.
  const names = ['thighL', 'thighR', 'kneeL', 'kneeR', 'footL', 'footR',
    'upper_armL', 'upper_armR', 'elbowL', 'elbowR', 'pelvis', 'spine01', 'chest', 'neck'];
  const upright = new Set(['pelvis', 'spine01', 'chest', 'neck']);
  const joints = new Map(names.map(name => {
    const bone = bones.get(name);
    const worldAxis = upright.has(name) ? axisY : axisZ;
    return [name, { bone, rest: bone.quaternion.clone(), axis: worldAxis.clone().applyQuaternion(worldRotation(bone).invert()) }];
  }));
  const pelvis = bones.get('pelvis'), restPelvis = pelvis.position.clone();
  const localUp = axisY.clone().applyQuaternion(worldRotation(pelvis.parent).invert());
  const localSide = axisZ.clone().applyQuaternion(worldRotation(pelvis.parent).invert());
  const leanAxis = axisZ.clone().applyQuaternion(worldRotation(bones.get('spine01')).invert());
  const turn = new THREE.Quaternion();
  group.userData.updateWalk = (distance, phase, moving, gait = 'walk') => {
    const pose = walkingPose(distance, phase, moving, gait);
    const angles = {
      thighL: pose.left, thighR: pose.right, kneeL: pose.leftKnee, kneeR: pose.rightKnee,
      footL: -pose.left - pose.leftKnee, footR: -pose.right - pose.rightKnee,
      upper_armL: pose.armLeft, upper_armR: pose.armRight,
      elbowL: pose.elbowFlex, elbowR: pose.elbowFlex,
      pelvis: pose.pelvisTwist, spine01: pose.chestTwist * .45,
      chest: pose.chestTwist * .55, neck: pose.neckTwist,
    };
    for (const [name, joint] of joints) {
      joint.bone.quaternion.copy(joint.rest).multiply(turn.setFromAxisAngle(joint.axis, angles[name]));
    }
    bones.get('spine01').quaternion.multiply(turn.setFromAxisAngle(leanAxis, pose.forwardLean));
    pelvis.position.copy(restPelvis).addScaledVector(localUp, pose.bob).addScaledVector(localSide, pose.sway);
  };
  if (carry) {
    // The browser uses the preserved GLB rig. Work in world metres for contact targets.
    const rest = [...bones.values()].map(bone => [bone, bone.quaternion.clone()]);
    const feet = ['L', 'R'].map(side => ({
      side, bone: bones.get('foot' + side), offset: position(bones.get('foot' + side)),
      rotation: worldRotation(bones.get('foot' + side)),
    }));
    const rightHand = bones.get('handR');
    const palm = point([0, .06, 0]);
    const fingerDirection = point([1, -.15, 0]).normalize();
    const across = axisZ.clone().negate();
    const holdRotation = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(
      across, fingerDirection, new THREE.Vector3().crossVectors(across, fingerDirection)));
    // Elbow pole of the carry reach and of the build-time rest pose (same values as the loop above).
    const armBend = { carry: point([-.25, -.8, .55]), rest: point([-.71, -.05, .31]) };
    let contacts;
    group.userData.updateCarry = (action, pose, actor, box, seconds) => {
      for (const [bone, quaternion] of rest) bone.quaternion.copy(quaternion);
      group.userData.updateWalk(0, 0, false);
      const stepCount = Math.ceil(action.distance / .32);
      const stride = action.distance / stepCount;
      const travel = pose.distance / stride;
      const step = Math.floor(travel);
      const swing = travel - step;
      const root = point([actor.location[0], 0, -actor.location[1]]);
      const worldScale = group.getWorldScale(new THREE.Vector3()).x;
      // Feet land a lead ahead of the pelvis but never past the walk's final mark, so the last
      // stance keeps its clearance from the falling box.
      const lead = Math.min(.45 * stride, .14);
      const footfall = (index) => index < 0 ? 0 : Math.min((index + 1) * stride + lead, stepCount * stride);
      const frontIndex = stepCount % 2;
      const closeAmount = smoothProgress(seconds, action.stop_at, action.stop_at + .38);
      // Crouch only spans grab→walk; after the stop the actor stands back up.
      const crouch = smoothProgress(seconds, action.grab_at, action.walk_at)
        * (1 - smoothProgress(seconds, action.stop_at, action.stop_at + .45));
      pelvis.position.addScaledVector(localUp, -(.12) * crouch + .012 * Math.sin(Math.PI * swing) ** 2);
      const leftArm = joints.get('upper_armL');
      leftArm.bone.quaternion.multiply(turn.setFromAxisAngle(leftArm.axis, .18 * Math.sin(Math.PI * travel)));
      group.updateWorldMatrix(true, true);

      const supports = [];
      for (const [index, { side, bone, offset, rotation }] of feet.entries()) {
        let lifting = false;
        let liftArc = 0;
        let forward;
        if (step < stepCount) {
          lifting = travel > 0 && index === (step + 1) % 2;
          forward = lifting
            ? THREE.MathUtils.lerp(footfall(step - 2), footfall(step), smoothProgress(swing, 0, 1))
            : footfall(step - 1);
          if (lifting) liftArc = .10 * Math.sin(Math.PI * swing) ** 2;
        } else if (index === frontIndex) {
          forward = footfall(stepCount - 1);
        } else {
          // Close the stance after the stop: the trailing foot swings up beside the front one, to the
          // same mark — the upright leg is near full extension and only reaches the floor under the hip.
          lifting = closeAmount > 0 && closeAmount < 1;
          forward = THREE.MathUtils.lerp(footfall(stepCount - 2), footfall(stepCount - 1), closeAmount);
          liftArc = .08 * Math.sin(Math.PI * closeAmount) ** 2;
        }
        const target = offset.clone().multiplyScalar(worldScale).add(root);
        target.x += forward;
        target.y += liftArc;
        reach(bones, ['thigh', 'knee', 'foot'].map(name => name + side), target, point([1, 0, 0]));
        setRotation(bone, rotation);
        if (!lifting) supports.push({ side, actual: position(bone).toArray(), expected: target.toArray() });
      }

      const recoveryEnd = action.release_at + .62;
      const amount = smoothProgress(seconds, action.reach_at, action.grab_at)
        * (1 - smoothProgress(seconds, action.release_at, recoveryEnd));
      const gripPoint = point(pose.center).add(point(carryHandle(box).offset));
      if (amount > 0) {
        const rotation = worldRotation(rightHand).slerp(holdRotation.clone().multiply(palmFrame('R')), amount);
        const restingWrist = position(rightHand);
        const target = gripPoint.clone().addScaledVector(fingerDirection, -.06 * worldScale);
        if (seconds < action.grab_at) {
          // Rise beside the box, not straight above the shoulder: the lateral waypoint keeps the
          // two-bone IK away from its singular cone, where the elbow used to flip.
          const liftedAt = THREE.MathUtils.lerp(action.reach_at, action.grab_at, .48);
          const gripTarget = target.clone();
          const over = restingWrist.clone().lerp(gripTarget, .55);
          over.y = Math.max(restingWrist.y, gripTarget.y) + .10;
          if (seconds < liftedAt) {
            target.lerpVectors(restingWrist, over, smoothProgress(seconds, action.reach_at, liftedAt));
          } else {
            target.lerpVectors(over, gripTarget, smoothProgress(seconds, liftedAt, action.grab_at));
          }
        } else if (seconds > action.release_at) {
          // Slow lift off the handle, then a long eased return: speed, not geometry, was flinging
          // the elbow through the bend-parallel cone.
          const retreat = action.release_at + .24;
          target.y += .12 * smoothProgress(seconds, action.release_at, retreat);
          target.lerp(restingWrist, smoothProgress(seconds, retreat, recoveryEnd));
        }
        const bend = armBend.rest.clone()
          .lerp(armBend.carry, smoothProgress(seconds, action.reach_at, action.grab_at))
          .lerp(armBend.rest, seconds > action.release_at ? smoothProgress(seconds, action.release_at, recoveryEnd) : 0);
        reach(bones, ['upper_armR', 'elbowR', 'handR'], target, bend);
        setRotation(rightHand, rotation);
        grip(bones, 'R', .55 * amount);
      }
      const holding = seconds >= action.grab_at && seconds <= action.release_at;
      contacts = { supports, hand: holding ? {
        actual: rightHand.localToWorld(palm.clone()).toArray(), expected: gripPoint.toArray(),
      } : null };
    };
    group.userData.inspectCarry = () => contacts;
  }
  return group;
}

export function buildAnimatedActor(model, color, motion) {
  return buildUniversalMannequin(color, motion, model);
}
