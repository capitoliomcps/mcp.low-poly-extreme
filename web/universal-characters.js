import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { walkPlayer } from './ual-transition.js';
import mannequinAsset from './assets/universal-mannequin.glb';
import femaleAsset from './assets/universal-mannequin-female.glb';
import { isFemale } from './actor-mode.js';
import { directedMotion, pilotHashes } from './ual-pilot.js';
import motionAsset from './assets/universal-animation-1.glb';

let assetProvider;
let motions;
let loading;
const bodies = new Map();
const pending = new Map();
let clipRig;
let femaleMotions;
let seatClip;
const seatHashes = {
  motions: '7c6540c2dd50bd92b07b1510e4052eda4b6c813cd073ddbed5e604c1412acabb',
  seat_exit: 'e6881d1565e268734acdb4fcd1ec54e7a21a63c39a44465476011d7098e81a4a',
};
let pilotLoading;
const pilotClips = new Map();
const bodyHashes = new Map();

export function setUniversalAssetProvider(provider) {
  assetProvider = provider;
  pilotLoading = undefined;
  pilotClips.clear();
  seatClip = undefined;
}

async function loadAsset(embedded, name) {
  const bytes = embedded.byteLength ? embedded : await assetProvider?.(name);
  if (!bytes?.byteLength) throw new Error('Universal asset unavailable: ' + name);
  if (Object.hasOwn(pilotHashes, name) || Object.hasOwn(seatHashes, name)) {
    const digest = await globalThis.crypto?.subtle?.digest('SHA-256', bytes);
    const hash = digest && Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
    if (name === 'seat_exit') {
      if (hash !== seatHashes.seat_exit) throw Error('Sitting_Exit: SHA-256 divergente na seleção local.');
    } else if (name === 'pilot') {
      if (hash !== pilotHashes.pilot) throw Error('SHA-256 do piloto não confirmado');
    } else {
      bodyHashes.set(name, hash);
    }
  }
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return new GLTFLoader().parseAsync(buffer, '');
}

export async function preloadUniversalActors(needed) {
  if (!needed.mannequin && !needed.female) return;
  if (needed.seatExit) seatClip = undefined;
  if (needed.motions && !loading) {
    loading = loadAsset(motionAsset, 'motions').then(gltf => {
      clipRig = gltf.scene;
      motions = new Map(gltf.animations.map(clip => [clip.name, clip]));
      for (const name of ['Idle_Loop', 'Walk_Loop', 'Sprint_Loop']) {
        if (!motions.has(name)) throw new Error('Universal animation missing: ' + name);
      }
    }).catch(error => { loading = undefined; throw error; });
  }
  const requests = [];
  if (needed.motions) requests.push(loading);
  for (const [name, bytes] of [['mannequin', mannequinAsset], ['female', femaleAsset]]) {
    if (!needed[name]) continue;
    if (!pending.has(name)) {
      pending.set(name, loadAsset(bytes, name).then(gltf => {
        bodies.set(name, gltf.scene);
      }).catch(error => { pending.delete(name); throw error; }));
    }
    requests.push(pending.get(name));
  }
  try {
    await Promise.all(requests);
    if (needed.pilot) await preloadPilot(needed.pilot);
    if (needed.seatExit) {
      if (bodyHashes.get('mannequin') !== pilotHashes.mannequin || bodyHashes.get('motions') !== seatHashes.motions) {
        throw Error('Sitting_Exit: corpo ou clipes UAL1 divergentes.');
      }
      const data = typeof __UAL_SEAT_EXIT__ === 'undefined' ? new Uint8Array()
        : Uint8Array.from(atob(__UAL_SEAT_EXIT__), c => c.charCodeAt(0));
      const asset = await loadAsset(data, 'seat_exit');
      seatClip = asset.animations[0];
    }
  } catch (error) {
    if (!needed.pilot) throw error;
    throw Error(needed.pilot.map(p => p.id + ' (' + p.body + ')').join(', ') + ': ' + error.message);
  }
  if (needed.female && needed.motions && !femaleMotions) {
    femaleMotions = adaptArms(clipRig, bodies.get('female'), motions);
  }
}

async function preloadPilot(requests) {
  const targets = new Set(requests.map(p => p.body));
  for (const body of targets) {
    if (bodyHashes.get(body) !== pilotHashes[body]) throw Error('SHA-256 não confirmado: ' + body);
  }
  // Only build-preview defines this constant, only for scenes using the subset.
  // Node and the MCP panel supply the package through their own lazy providers.
  pilotLoading ??= loadAsset(typeof __UAL_PILOT__ === 'undefined' ? new Uint8Array()
    : Uint8Array.from(atob(__UAL_PILOT__), c => c.charCodeAt(0)), 'pilot')
    .catch(error => { pilotLoading = undefined; throw error; });
  const gltf = await pilotLoading;
  const original = new Map(gltf.animations.map(clip => [clip.name, clip]));
  for (const body of targets) {
    if (!pilotClips.has(body)) pilotClips.set(body, body === 'female'
      ? adaptArms(gltf.scene, bodies.get(body), original) : original);
  }
}

// Kept out of both actor.motion and the general directed clip map.
export function seatClips() {
  if (!seatClip) throw Error('Sitting_Exit: dependência local não carregada.');
  return [motions.get('Sitting_Idle_Loop'), seatClip, motions.get('Idle_Loop')];
}

export function resolveDirectedClip(id, model = 'universal_pro') {
  const { name, pilot } = directedMotion(id, model);
  const clips = pilot ? pilotClips.get(isFemale(model) ? 'female' : 'mannequin')
    : isFemale(model) ? femaleMotions : motions;
  const clip = clips?.get(name);
  if (!clip) throw Error(`Clipe dirigido não carregado: ${id} (${model})`);
  return clip;
}

// Sample one resource in clip seconds, including its last key even for cycles.
// Repetition, transitions and the scene clock belong to the performance layer.
export function createDirectedSampler(id, model) {
  const clip = resolveDirectedClip(id, model);
  const group = createMannequin(undefined, model);
  const mixer = new THREE.AnimationMixer(group.children[0]);
  const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1).play();
  action.paused = true;
  return seconds => {
    if (!Number.isFinite(seconds)) throw Error('Tempo inválido: ' + id);
    action.time = Math.max(0, Math.min(clip.duration, seconds));
    mixer.update(0);
    group.updateMatrixWorld(true);
    return group;
  };
}

// UAL keys even constant bone offsets. Let the UAL2 shoulders and elbows keep
// their own rest positions. Change the rotation basis on each side of a joint
// so its world-space motion relative to the bind pose matches the original.
function adaptArms(source, target, clips) {
  const basis = new Map();
  source.updateMatrixWorld(true);
  target.updateMatrixWorld(true);
  for (const side of ['l', 'r']) {
    for (const joint of ['clavicle', 'upperarm', 'lowerarm', 'hand']) {
      const name = joint + '_' + side;
      const src = source.getObjectByName(name), dst = target.getObjectByName(name);
      const from = src.getWorldQuaternion(new THREE.Quaternion()).normalize();
      const to = dst.getWorldQuaternion(new THREE.Quaternion()).normalize();
      const parent = basis.get(src.parent.name)?.right ?? new THREE.Quaternion();
      basis.set(name, { left: parent.clone().invert(), right: from.invert().multiply(to) });
    }
  }
  const q = new THREE.Quaternion();
  const result = new Map();
  for (const [name, clip] of clips) {
    const tracks = [];
    for (const track of clip.tracks) {
      const [joint, property] = track.name.split('.');
      const change = basis.get(joint);
      if (!change) {
        tracks.push(track);
      } else if (property === 'quaternion') {
        const adapted = track.clone();
        for (let i = 0; i < adapted.values.length; i += 4) {
          q.fromArray(track.values, i).premultiply(change.left).multiply(change.right)
            .normalize().toArray(adapted.values, i);
        }
        tracks.push(adapted);
      }
    }
    result.set(name, new THREE.AnimationClip(name, clip.duration, tracks));
  }
  return result;
}

// Distance of one cycle in metres, measured on the corresponding UAL1_RM clips.
// The in-place clips below leave world translation to the director's path.
const strideMetres = { Walk_Loop: 1.30, Sprint_Loop: 5.50 };

export function createMannequin(color, model = 'universal_pro') {
  const mannequin = bodies.get(isFemale(model) ? 'female' : 'mannequin');
  if (!mannequin) throw new Error('Universal mannequin is not loaded');
  const group = new THREE.Group();
  const source = clone(mannequin);
  source.rotation.y = Math.PI / 2;
  group.add(source);
  source.traverse(node => {
    if (!node.isSkinnedMesh) return;
    node.userData.massProfile = model;
    const name = node.material.name;
    node.material = new THREE.MeshStandardMaterial({
      name, color: name === 'M_Joints' ? '#7c98ac' : (color ?? '#f2ae50'),
      flatShading: true, roughness: .75, metalness: .03, side: node.material.side,
    });
    node.frustumCulled = false;
    node.castShadow = node.receiveShadow = true;
  });

  group.name = isFemale(model) ? 'UAL Female' : 'UAL Pro';
  group.updateMatrixWorld(true);
  return group;
}

export function buildUniversalMannequin(color, motion, model) {
  const clips = isFemale(model) ? femaleMotions : motions;
  if (!clips) throw new Error('Universal clips are not loaded');
  if (motion && !clips.has(motion)) throw new Error('Unknown universal animation: ' + motion);
  const group = createMannequin(color, model);
  const source = group.children[0];
  const mixer = new THREE.AnimationMixer(source);
  let action;
  let player;
  function update(distance = 0, phase = 0, moving = false, gait = 'walk', seconds = 0, transition) {
    if (transition && !motion && gait === 'walk') {
      player ??= walkPlayer(group, clips);
      return player(transition, seconds);
    }
    const selected = motion ?? (moving ? gait === 'run' ? 'Sprint_Loop' : 'Walk_Loop' : 'Idle_Loop');
    const clip = clips.get(selected);
    const loop = selected.endsWith('_Loop');
    if (action?.getClip() !== clip) {
      action?.stop();
      action = mixer.clipAction(clip).reset();
      if (!loop) action.setLoop(THREE.LoopOnce, 1);
      action.paused = true;
      action.play();
    }
    // Sample absolute time so scrubbing and out-of-order renders give identical poses.
    const stride = !motion && strideMetres[selected];
    const t = Math.max(0, stride ? (distance / stride + phase) * clip.duration : seconds);
    action.time = loop ? t % clip.duration : Math.min(t, clip.duration);
    mixer.update(0);
    group.updateMatrixWorld(true);
  }
  group.userData.updateWalk = group.userData.updateUniversal = update;
  group.userData.availableMotions = [...clips.keys()];
  update();
  return group;
}
