import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import * as THREE from 'three';
import { applyAppearance } from '../web/appearance.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let buildScene;
let preloadRiders;
let temporary;

before(async () => {
  temporary = mkdtempSync(join(tmpdir(), 'low-poly-appearance-'));
  const bundle = buildSync({
    stdin: { contents: "export { buildScene } from './web/scene.js'; export { preloadRiders } from './web/rider.js';", resolveDir: root },
    bundle: true, loader: { '.glb': 'binary' }, write: false,
    format: 'esm', platform: 'node', target: 'node22', logLevel: 'silent',
  });
  const file = join(temporary, 'scene.mjs');
  writeFileSync(file, bundle.outputFiles[0].text);
  ({ buildScene, preloadRiders } = await import(pathToFileURL(file).href));
});
after(() => rmSync(temporary, { recursive: true, force: true }));

function materials(group) {
  const result = [];
  group.traverse(object => {
    if (object.isMesh) result.push(...(Array.isArray(object.material) ? object.material : [object.material]));
  });
  return result;
}

function neutral(color) {
  assert.ok(Math.abs(color.r - color.g) < 1e-7 && Math.abs(color.g - color.b) < 1e-7);
}

function clay(group) {
  const entries = materials(group);
  assert.ok(entries.length);
  for (const material of entries) {
    neutral(material.color);
    assert.equal(material.metalness, 0);
    assert.equal(material.emissiveIntensity, 0);
    assert.equal(material.emissive.getHex(), 0);
    assert.equal(material.roughness, 0.94);
  }
}

test('clay clones shared materials, preserves geometry and pose, and reaches skinned meshes', () => {
  const source = new THREE.MeshStandardMaterial({ color: '#ff8000', emissive: '#ff0000', emissiveIntensity: 2, metalness: 0.7, roughness: 0.2 });
  const geometry = new THREE.BoxGeometry();
  const selected = new THREE.Group();
  const mesh = new THREE.Mesh(geometry, source);
  mesh.position.set(2, 4, 3);
  mesh.rotation.z = 0.6;
  selected.add(mesh, new THREE.SkinnedMesh(geometry, [source, source]));
  const colorNeighbor = new THREE.Mesh(geometry, source);
  const before = source.color.getHex();
  applyAppearance(selected, 'clay');
  clay(selected);
  assert.equal(colorNeighbor.material, source);
  assert.equal(source.color.getHex(), before);
  assert.equal(source.metalness, 0.7);
  assert.equal(source.emissiveIntensity, 2);
  assert.equal(mesh.geometry, geometry);
  assert.deepEqual(mesh.position.toArray(), [2, 4, 3]);
  assert.equal(mesh.rotation.z, 0.6);
  const assigned = mesh.material;
  applyAppearance(selected, 'clay');
  assert.equal(mesh.material, assigned);
});

test('instanced preset colors become neutral without changing shared color attributes', () => {
  const source = new THREE.MeshStandardMaterial({ color: '#ffffff' });
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), source, 2);
  mesh.setColorAt(0, new THREE.Color('#ff0000'));
  mesh.setColorAt(1, new THREE.Color('#00ff00'));
  const originalColors = mesh.instanceColor;
  const originalArray = [...originalColors.array];
  applyAppearance(mesh, 'clay');
  assert.notEqual(mesh.instanceColor, originalColors);
  assert.deepEqual([...originalColors.array], originalArray);
  const color = new THREE.Color();
  for (let index = 0; index < mesh.count; index += 1) neutral(color.fromBufferAttribute(mesh.instanceColor, index));
  assert.notEqual(mesh.instanceColor.getX(0), mesh.instanceColor.getX(1));
  assert.equal(source.color.getHexString(), 'ffffff');
});

test('scene Clay reaches the full preset, preserves a Color exception, and leaves authored colors recoverable', () => {
  const spec = {
    preset: 'urban_street', lighting: 'golden_hour', appearance: 'clay',
    objects: [
      { id: 'carro-clay', kind: 'car', color: '#ff0000' },
      { id: 'destaque-color', kind: 'cube', color: '#0055ff', appearance: 'color' },
      { id: 'malha-clay', kind: 'mesh', appearance: 'clay', parts: [{ vertices: [[0,0,0],[1,0,0],[0,1,0]], faces: [[0,1,2]], color: '#ffaa00', emissive: '#ffff00', emissive_strength: 2, metalness: 0.8 }] },
    ],
  };
  const original = JSON.stringify(spec);
  const view = buildScene(spec);
  clay(view.scene.getObjectByName('carro-clay'));
  clay(view.scene.getObjectByName('malha-clay'));
  const exception = materials(view.scene.getObjectByName('destaque-color'))[0];
  assert.equal(exception.color.getHexString(), '0055ff');
  const environment = view.scene.children.find(object => object.userData.lowPolyEnvironment);
  clay(environment);
  environment.traverse(object => {
    if (object.instanceColor) {
      const color = new THREE.Color();
      for (let index = 0; index < object.count; index += 1) neutral(color.fromBufferAttribute(object.instanceColor, index));
    }
  });
  neutral(view.scene.background);
  neutral(view.scene.fog.color);
  view.scene.traverse(object => { if (object.isLight) neutral(object.color); });
  assert.equal(JSON.stringify(spec), original);
  const colored = buildScene({ ...spec, appearance: 'color', objects: spec.objects.map(object => ({ ...object, appearance: 'color' })) });
  const restored = materials(colored.scene.getObjectByName('malha-clay'))[0];
  assert.equal(restored.color.getHexString(), 'ffaa00');
  assert.equal(restored.emissive.getHexString(), 'ffff00');
  assert.equal(restored.metalness, 0.8);
});

test('Clay/Color covers primitive, vehicle and original UAL mannequin hierarchies', async () => {
  const entries = [
    ...['cube', 'sphere', 'cylinder', 'cone', 'tree', 'rock', 'house', 'water', 'ground', 'pillar', 'car', 'truck', 'bus', 'scaffolding'].map(kind => ({ id: kind, kind })),
    { id: 'piloto', kind: 'motorcycle', rider: { model: 'male', color: '#ffad72' } },
    { id: 'atriz', kind: 'actor', actor: { model: 'female', color: '#9155cc' } },
  ];
  await preloadRiders({ objects: entries });
  const view = buildScene({ preset: 'coastal_village', appearance: 'clay', objects: entries });
  for (const entry of entries) clay(view.scene.getObjectByName(entry.id));
  const colored = buildScene({ preset: 'coastal_village', objects: [{ ...entries.at(-1), appearance: 'color' }] });
  assert.equal(materials(colored.scene.getObjectByName('atriz'))[0].color.getHexString(), '9155cc');
});

test('legacy Color output is identical when appearance is omitted', () => {
  const spec = { preset: 'studio', lighting: 'golden_hour', objects: [{ id: 'arvore', kind: 'tree', color: '#317644' }] };
  const legacy = buildScene(spec);
  const explicit = buildScene({ ...spec, appearance: 'color' });
  assert.deepEqual(materials(legacy.scene).map(material => material.color.getHex()), materials(explicit.scene).map(material => material.color.getHex()));
  assert.equal(legacy.scene.background.getHex(), explicit.scene.background.getHex());
  assert.equal(legacy.scene.fog.color.getHex(), explicit.scene.fog.color.getHex());
});
