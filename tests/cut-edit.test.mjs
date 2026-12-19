import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { cutEditRange } from '../web/cut-edit.js';
import { directedClock, validateDirection } from '../web/directed-state.js';
import { bakeGroundPath, sampleGroundPath } from '../web/ground-path.js';
import { rhythmFrame } from '../web/object-speed-controls.js';

const fixture = JSON.parse(await readFile(new URL('fixtures/ual-stop-24.json', import.meta.url)));
function scene() {
  const spec = structuredClone(fixture);
  spec.direction = { version:'direction/1', performances:[{actor:'atriz',root:'trajectory'}],
    continuation:{animation:spec.animation, frame:67, frames:126, timeline:'video', mode:'motion'} };
  spec.animation = {frames:126,fps:24};
  return spec;
}

test('original clock accepts only finite numeric camera angles within one ten-turn range', () => {
  const spec = scene();
  for (const angle of [-3600, 3600, 0.25]) {
    spec.direction.continuation.animation.camera_orbit = angle;
    validateDirection(spec);
  }
  for (const angle of [-3601, 3601, NaN, Infinity, -Infinity, true, '90', null, []]) {
    spec.direction.continuation.animation.camera_orbit = angle;
    assert.throws(() => validateDirection(spec), /Órbita/);
  }
});

test('cut path and marker follow local frames, rhythm follows original global seconds', async () => {
  const runtime = await engine();
  const spec = scene();
  await runtime.preloadRiders(spec);
  const nodes = [{position:[0,0]}, {position:[5,0]}];
  for (const local of [false, true]) {
    if (local) spec.object_speed_windows = {atriz:[{start:2.75,end:3.25,rate:0},{start:6,end:7,rate:.5}]};
    const {first,last,at} = cutEditRange(spec, 'atriz', true);
    assert.deepEqual([first,last], [67,local ? 168 : 192]);
    const draft = bakeGroundPath(nodes,{startFrame:first,endFrame:last});
    const view = runtime.buildScene(spec);
    assert.equal(view.setGroundPath('atriz',draft),true);
    assert.equal(rhythmFrame(spec,'atriz',2.75),1);
    assert.equal(rhythmFrame(spec,'atriz',6),79);
    assert.equal(rhythmFrame(spec,'atriz',7),103);
    let firstPose;
    for (const frame of [1, 13, 60, 79, 103, 126, 1]) {
      view.draw(frame);
      const state = view.getDirectedState('atriz');
      const marker = sampleGroundPath(draft,at(frame).localFrame);
      assert.deepEqual(marker.position,state.pose.location.slice(0,2));
      assert.equal(state.sourceFrame,frame + 66);
      if (frame === 1) firstPose = state;
      if (local && frame === 13) {
        assert.equal(state.localFrame,67);
        assert.deepEqual(state.transition,firstPose.transition);
      }
      if (!local && frame === 60) assert.equal(marker.position[0],2.36);
    }
    assert.equal(cutEditRange(spec,'peca'),null);
  }
});

test('nested cut, reverse, pose and global or local freeze', () => {
  const spec = scene(), cut = spec.direction.continuation;
  cut.frames = spec.animation.frames = 66;
  cut.frame = 127;
  cut.animation.speed_windows = [{start:0,end:1,rate:.5}];
  assert.equal(cutEditRange(spec,'atriz',true).first,115);
  assert.equal(rhythmFrame(spec,'atriz',5),7);
  cut.animation.editorial_reverse = {start_frame:130,end_frame:155};
  assert.match(cutEditRange(spec,'atriz').error,/reverso/);
  cut.timeline = 'scene';
  assert.equal(cutEditRange(spec,'atriz').error,undefined);
  assert.equal(directedClock(spec,4,'atriz').authoredFrame,130);
  cut.mode = 'pose';
  assert.match(cutEditRange(spec,'atriz').error,/pose fixa/);
  cut.mode = 'motion';
  cut.animation.speed_windows = [{start:5,end:8,rate:0}];
  assert.match(cutEditRange(spec,'atriz').error,/parado/);
  cut.animation.speed_windows = [];
  spec.object_speed_windows = {atriz:[{start:5,end:191/24,rate:0}]};
  assert.match(cutEditRange(spec,'atriz',true).error,/parado/);
  assert.equal(cutEditRange(spec,'atriz').error,undefined);
});

test('camera and free object stay on screen time during an actor pause', async () => {
  const runtime = await engine();
  const spec = scene();
  spec.objects.push({ id:'peca', kind:'cube', location:[0,0,0], scale:[1,1,1] });
  spec.object_speed_windows = {atriz:[{start:2.75,end:3.25,rate:0}]};
  const route = bakeGroundPath([{position:[0,0]}, {position:[5,0]}], {animation:spec.animation});
  spec.ground_paths = {camera:route, peca:route};
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec);
  for (const q of [1,13,60,126]) {
    view.draw(q);
    const x = (q - 1) * 5 / 125;
    assert.ok(Math.abs(view.getCameraPose().location[0] - x) < 1e-9);
    assert.ok(Math.abs(view.getSceneObject('peca').position.x - x) < 1e-9);
    if (q <= 13) assert.equal(view.getDirectedState('atriz').localFrame,67);
  }
  const cut = spec.direction.continuation;
  cut.frame = 1600;
  cut.animation.frames = 1800;
  cut.animation.speed_windows = [{start:0,end:75,rate:4}];
  spec.object_speed_windows.atriz = [{start:0,end:299,rate:4}];
  assert.match(cutEditRange(spec,'atriz',true).error,/7200/);
});
