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

test('selected Pro motions and both original Body-kun rigs are available for retargeting', async () => {
  const [male, female, library, names] = await Promise.all([
    glb('body-kun-male.glb'), glb('body-kun-female.glb'), glb('universal-animation-1.glb'),
    readFile(asset('universal-motions.json'), 'utf8').then(JSON.parse),
  ]);
  assert.equal(names.length, 24);
  assert.deepEqual(library.animations.map(clip => clip.name), names);
  const source = new Set(library.nodes.map(node => node.name));
  const common = new Set(male.nodes.map(node => node.name)
    .filter(name => female.nodes.some(node => node.name === name)));
  for (const required of ['pelvis', 'spine.01', 'head', 'upper_arm.L', 'hand.L', 'thigh.L', 'foot.L']) {
    assert.ok(common.has(required), `Body-kun rig lacks ${required}`);
  }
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
