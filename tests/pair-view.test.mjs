import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {capture} from '../scripts/capture-continuity.mjs';
import {engine} from '../scripts/node-scene.mjs';
import {simulatePair} from '../scripts/pair-physics.mjs';
import {captureBodyState} from '../web/body-state.js';

const spec = JSON.parse(await readFile(new URL('../examples/apoio-em-dupla.json', import.meta.url)));
const runtime = await engine();
await runtime.preloadRiders(spec);
spec.body_interaction.track = await simulatePair(spec);
function snapshot(view, frame) {
  view.draw(frame);
  const state = view.getPairState();
  const hash = createHash('sha256').update(JSON.stringify(state));
  for (const id of state.actors) {
    const root = view.getSceneObject(id);
    hash.update(JSON.stringify(captureBodyState(root)));
    root.traverse(o=>{
      if (o.isSkinnedMesh) {
        hash.update(o.geometry.attributes.position.array);
        hash.update(o.geometry.attributes.normal.array);
      }
    });
  }
  return hash.digest('hex');
}

test('both rigs, palm and floor surfaces are independent of frame order', () => {
  const view = runtime.buildScene(spec);
  const frames = Array.from({length:65},(_,i)=>i+1).concat([18.25,21.5,38.75]);
  const expected = frames.map(f=>snapshot(view,f));
  assert.notEqual(expected[17],expected[32]);
  for (let i=0; i<frames.length; i++) {
    const index = (i*23)%frames.length;
    assert.equal(snapshot(view,frames[index]),expected[index], 'seek '+frames[index]);
  }
});

test('cuts before, during and after the push retain bones, surfaces and measurements',async()=>{
  const original=runtime.buildScene(spec);
  for (const cut of [8,20,37]) {
    for (const mode of ['motion','pose']) {
      const {scene}=await capture(spec,cut,'video',mode,runtime);
      const view=runtime.buildScene(scene);
      for (const offset of [0,1,3,12]) {
        assert.equal(snapshot(view,1+offset),snapshot(original,cut+(mode==='motion'?offset:0)),mode+' '+cut+'+'+offset);
      }
    }
  }
});
