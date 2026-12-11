import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const templates = new Map();
const loading = new Map();
let provider;

export function setLibraryVehicleProvider(value) {
  provider = value;
}

function inlineBytes(id) {
  const encoded = globalThis.lowPolyLocalVehicles?.[id];
  if (!encoded) return null;
  const binary = atob(encoded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function load(id) {
  const bytes = inlineBytes(id) ?? await provider?.(id);
  if (!bytes) throw new Error('Veículo local indisponível: ' + id);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const gltf = await new GLTFLoader().parseAsync(buffer, '');
  templates.set(id, gltf.scene);
}

export async function preloadLibraryVehicles(spec) {
  const ids = new Set((spec.objects ?? [])
    .filter(object => object.kind === 'library_vehicle').map(object => object.library_asset));
  await Promise.all([...ids].map(id => {
    if (!id?.startsWith('vehicle:')) throw new Error('ID de veículo local inválido.');
    if (!loading.has(id)) loading.set(id, load(id).catch(error => {
      loading.delete(id);
      throw error;
    }));
    return loading.get(id);
  }));
}

export function buildLibraryVehicle(id) {
  const template = templates.get(id);
  if (!template) throw new Error('Veículo local não carregado: ' + id);
  const model = template.clone(true);
  const frame = new THREE.Group();
  frame.name = id;
  model.rotation.y = Math.PI / 2; // The pack's front points along +Z; scene vehicles face +X.
  frame.add(model);
  model.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(model);
  model.position.y -= bounds.min.y;
  model.traverse(node => {
    if (node.isMesh) {
      node.castShadow = true;
      node.receiveShadow = true;
    }
  });
  frame.updateMatrixWorld(true);
  const axles = [];
  model.traverse(node => {
    if (!node.isMesh || !/(?:tire|wheel)/i.test(node.name)) return;
    const radius = new THREE.Box3().setFromObject(node).getSize(new THREE.Vector3()).y / 2;
    if (radius > 0.03) axles.push({ group: node, radius, axis: 'x' });
  });
  frame.userData.axles = axles;
  return frame;
}
