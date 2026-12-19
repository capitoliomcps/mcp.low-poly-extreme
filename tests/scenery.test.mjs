import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { measureGestures } from '../web/gesture-visibility.js';
import { createClayPreview } from '../web/depth.js';

const { buildScene, preloadRiders, THREE } = await engine();
const rig = {
  sky_color: '#0a1826', fog_color: '#101232', fog_density: .06, exposure: 1.4,
  ambient: { sky: '#6359ff', ground: '#ffafff', intensity: 1 },
  lights: [
    { id: 'spot', kind: 'spot', location: [1,2,4], target: [3,1,0], color: '#ffaabb',
      intensity: 60, distance: 12, angle: 25, penumbra: .7, cast_shadow: true },
    { id: 'rim', kind: 'directional', location: [-1,-1,4], target: [1,2,0], color: '#aaccee',
      intensity: 2, shadow_size: 16, cast_shadow: true },
    { id: 'lamp', kind: 'point', location: [1,0,0], intensity: 3, distance: 4, color: '#ffddee' },
  ],
};
const spec = {
  name: 'station', preset: 'studio', width: 320, height: 180, animation: { frames: 24, fps: 24 },
  camera: { location: [0,-5,1], target: [0,0,1], lens: 36,
    keyframes: [{ frame: 24, location: [5,0,1], target: [1,2,1], lens: 30 }] },
  objects: [{ id: 'parcel', kind: 'cube', location: [0,0,.5], scale: [1,1,1] }],
  light_rig: rig, scenery: { groups: [{ id: 'screens', instances: [[5,1,0],[0,-1,0]],
    parts: [{ kind: 'box', size: [2,.1,1.8], offset: [0,0,1], color: '#cc2233', cast_shadow: true },
      { kind: 'cylinder', size: [.1,.1,.4], offset: [0,0,2.2], color: '#ff3344', unlit: true }] }] },
};

function neutral(c) {
  assert.equal(c.r, c.g);
  assert.equal(c.g, c.b);
}
function checkClay(scene) {
  neutral(scene.background);
  neutral(scene.fog.color);
  scene.traverse(n => {
    if (n.isLight) neutral(n.color);
    if (n.isHemisphereLight) neutral(n.groundColor);
    if (n.isMesh) neutral(n.material.color);
  });
}

test('world anchors survive camera moves, clay preview, errors and seeks', () => {
  const view = buildScene(spec);
  const { scene } = view;
  const spot = scene.getObjectByName('spot');
  const rim = scene.getObjectByName('rim');
  assert.equal(scene.children.filter(n => n.isLight).length, 4);
  assert.equal(scene.getObjectByName('lamp').distance, 4);
  assert.equal(scene.fog.density, .06);
  assert.equal(view.getExposure(), 1.4);
  assert.equal(spot.angle, THREE.MathUtils.degToRad(25));
  assert.equal(rim.shadow.camera.left, -8);
  assert.equal(spot.castShadow, true);
  const pose = view.getCameraPose();
  const preview = createClayPreview(scene);
  const ground = scene.children.find(n => n.isHemisphereLight).groundColor;
  assert.throws(() => view.renderClay(() => preview.render(() => {
    checkClay(scene);
    throw Error('capture failed');
  })), /capture failed/);
  preview.dispose();
  assert.equal(scene.children.find(n => n.isHemisphereLight).groundColor, ground);
  assert.equal(spot.color.getHexString(), 'ffaabb');
  assert.equal(scene.fog.color.getHexString(), '101232');
  checkClay(buildScene({ ...spec, appearance: 'clay' }).scene);
  let projection;
  for (const frame of [1,24,8,1]) {
    view.draw(frame);
    if (frame === 24) assert.notDeepEqual(view.getCameraPose().target, pose.target);
    scene.updateMatrixWorld(true);
    spot.shadow.updateMatrices(spot);
    projection ??= spot.shadow.matrix.toArray();
    assert.deepEqual(spot.shadow.matrix.toArray(), projection);
    assert.deepEqual(spot.position.toArray(), [1,4,-2]);
    assert.deepEqual(spot.target.position.toArray(), [3,0,-1]);
  }
});

test('the second static instance occludes a near prop, behind it and generic instances stay distinct', () => {
  const view = buildScene(spec);
  const [screen, lamp] = view.scene.getObjectByName('screens').children;
  assert.equal(screen.count, 2);
  assert.ok(screen.isInstancedMesh && screen.castShadow && lamp.material.isMeshBasicMaterial);
  const matrix = new THREE.Matrix4();
  screen.getMatrixAt(1, matrix);
  assert.deepEqual(matrix.elements.slice(12,15), [0,1,1]);
  view.camera.updateMatrixWorld(true);
  view.scene.updateMatrixWorld(true);
  const measure = () => measureGestures(view, spec, [{
    object: 'parcel', anchor: 'object', event: 'test', interval: { first: 1, last: 1 }, camera: 'camera',
  }], { frame: 1, camera: 'camera', rgba: new Uint8Array(view.width*view.height*4) })[0];
  const blocked = measure();
  assert.ok(blocked.reasons.includes('environment_occlusion'));
  assert.equal(blocked.pixels.visible, 0);
  assert.ok(blocked.pixels.environment > 100);
  screen.setMatrixAt(1, matrix.setPosition(0,1,-2));
  const clear = measure();
  assert.equal(clear.pixels.visible, clear.pixels.total);
  assert.equal(clear.pixels.environment, 0);
  delete screen.userData.sceneryPart;
  assert.deepEqual(measure().reasons, ['unsupported_geometry']);
});

test('opt-in finish affects private UAL materials without changing pose or the next scene', async () => {
  const cast = ['universal_pro','universal_female'].map((model, i) => ({
    id: model, kind: 'actor', location: [i,0,0], actor: { model, color: '#ef6612' },
  }));
  const base = { ...spec, objects: cast };
  await preloadRiders(base);
  const finish = { joint_color: '#823411', smooth: true, roughness: .5, metalness: .1 };
  const view = buildScene({ ...base, objects: cast.map(o => ({ ...o, actor: { ...o.actor, finish } })) });
  const old = buildScene(base);
  function bones(v, id, smooth) {
    v.scene.updateMatrixWorld(true);
    const matrices = [];
    let joints = 0;
    v.getSceneObject(id).traverse(n => {
      if (n.isBone) matrices.push(n.matrixWorld.toArray());
      if (!n.isSkinnedMesh) return;
      assert.equal(n.material.flatShading, !smooth);
      if (n.material.name === 'M_Joints') {
        joints++;
        assert.equal(n.material.color.getHexString(), smooth ? '823411' : '7c98ac');
      } else assert.equal(n.material.color.getHexString(), 'ef6612');
    });
    assert.ok(joints && matrices.length);
    return matrices;
  }
  for (const { id } of cast) assert.deepEqual(bones(view,id,true), bones(old,id,false));
});
