import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

const asset = name => new URL(`../web/assets/${name}`, import.meta.url);

async function glb(name) {
  const bytes = await readFile(asset(name));
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  const length = bytes.readUInt32LE(12);
  assert.equal(bytes.toString('ascii', 16, 20), 'JSON');
  return JSON.parse(bytes.toString('utf8', 20, 20 + length));
}

test('every included clip binds directly to the UAL mannequin', async () => {
  const [mannequin, library, names] = await Promise.all([
    glb('universal-mannequin.glb'), glb('universal-animation-1.glb'),
    readFile(asset('universal-motions.json'), 'utf8').then(JSON.parse),
  ]);
  assert.equal(names.length, 24);
  assert.deepEqual(library.animations.map(clip => clip.name), names);
  const source = new Set(mannequin.nodes.map(node => node.name));
  assert.equal(mannequin.skins[0].joints.length, 65);
  const skinned = mannequin.nodes.filter(n => n.skin !== undefined);
  assert.equal(skinned.length, 1);
  assert.equal(mannequin.meshes[skinned[0].mesh].primitives.length, 2);
  for (const required of ['root', 'pelvis', 'Head', 'upperarm_l', 'hand_l', 'thigh_l']) {
    assert.ok(source.has(required), `Pro rig lacks ${required}`);
  }
  for (const clip of library.animations) {
    assert.ok(clip.channels.length > 0, `${clip.name} has no channels`);
    for (const channel of clip.channels) {
      assert.ok(source.has(library.nodes[channel.target.node].name), `${clip.name} targets a missing source node`);
    }
  }
});
