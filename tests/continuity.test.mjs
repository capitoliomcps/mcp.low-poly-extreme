import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { engine } from '../scripts/node-scene.mjs';
import { capture, replayEncounter } from '../scripts/capture-continuity.mjs';
const runtime = await engine();
const spec = {
  name:'sample',preset:'studio', animation:{fps:24,frames:300,
    speed_windows:[{start:0,end:1,rate:.5},{start:1,end:2,rate:0}],
    editorial_reverse:{start_frame:5,end_frame:21}},
  camera:{location:[3,-4,3],target:[1,0,0],lens:32,keyframes:[{frame:60,location:[1,-4,4],target:[2,0,0],lens:48}]},
  objects:[{id:'block',kind:'cube',location:[0,0,0],rotation_z:5,
    keyframes:[{frame:60,location:[10,3,1],rotation_z:130,pitch:30,roll:-10}]}]
};
function compare(a,b,fa,fb,ids) {
  a.draw(fa); b.draw(fb);
  for (const id of [...ids,null]) {
    const x=id?a.getSceneObject(id):a.camera, y=id?b.getSceneObject(id):b.camera;
    assert.ok(x.position.distanceTo(y.position)<1e-7, id+' position '+fa);
    assert.ok(1-Math.abs(x.quaternion.dot(y.quaternion))<1e-8, id+' rotation '+fa);
  }
  assert.ok(Math.abs(a.camera.getFocalLength()-b.camera.getFocalLength())<1e-6);
}
test('motion preserves the mounted frame sequence, freeze and camera',async()=>{
  const before=structuredClone(spec);
  const {scene,summary}=await capture(spec,6,'video','motion',runtime);
  assert.equal(summary.scene_frame,20);
  assert.equal(summary.truncated,true);
  assert.ok(summary.initial_velocity_m_s.block[0]<0);
  const a=runtime.buildScene(spec), b=runtime.buildScene(scene);
  for(let i=0;i<240;i++) compare(a,b,i<16?20-i:6+i,i+1,['block']);
  assert.deepEqual(spec,before);
});
test('pose stays fixed and scene order bypasses montage',async()=>{
  const {scene}=await capture(spec,6,'scene','pose',runtime);
  compare(runtime.buildScene(spec),runtime.buildScene(scene),6,300,['block']);
  await assert.rejects(capture(spec,300,'scene','motion',runtime),/último/);
  await assert.rejects(capture({...spec,choreography:{actors:['a','b']}},1,'scene','pose',runtime),/Duplicar/);
});
test('saved impacts survive the cut without a second simulation',async()=>{
  const file=new URL('../examples/fio-de-ariadne.json',import.meta.url);
  const src=JSON.parse(await readFile(file));
  src.impact_poses=JSON.parse(execFileSync(process.execPath,['scripts/simulate-impacts.mjs',fileURLToPath(file)]));
  assert.ok(src.impact_poses.vehicle_tracks.azul);
  const {scene}=await capture(src,30,'video','motion',runtime);
  assert.equal(scene.vehicle_impact_response,false);
  const a=runtime.buildScene(src), b=runtime.buildScene(scene);
  for(let i=0;i<68;i++) compare(a,b,30+i,1+i,['azul','coral']);
});
test('a compressed pair of hands holds the peak, releases and can be captured again',async()=>{
  const src=JSON.parse(await readFile(new URL('../examples/contato-palmas.json',import.meta.url)));
  const pose=(await capture(src,49,'video','pose',runtime)).scene;
  const motion=(await capture(src,49,'video','motion',runtime)).scene;
  const nested=(await capture(motion,9,'video','pose',runtime)).scene;
  const a=runtime.buildScene(src), b=runtime.buildScene(pose), c=runtime.buildScene(motion);
  a.draw(49); b.draw(100);
  assert.equal(a.getSoftContactState().compression,.25);
  assert.deepEqual(b.getSoftContactState(),a.getSoftContactState());
  for(let i=0;i<65;i++) {
    a.draw(49+i); c.draw(1+i);
    assert.deepEqual(c.getSoftContactState(),a.getSoftContactState());
  }
  a.draw(57);
  assert.deepEqual(runtime.buildScene(nested).getSoftContactState(),a.getSoftContactState());
});
test('walk and run keep the skeletal phase, including a cut mid-stride',async()=>{
  const src=structuredClone(spec);
  src.objects=['male','female'].map((model,i)=>({id:model,kind:'actor',actor:{model,gait:i?'walk':'run'},
    location:[0,i,0],keyframes:[{frame:100,location:[10,i,0]}]}));
  const a=runtime.buildScene((await capture(src,6,'video','motion',runtime)).scene);
  const b=runtime.buildScene(src);
  const bones=view=>{
    const result=[];
    view.scene.updateMatrixWorld(true);
    view.scene.traverse(node=>{if(node.isBone) result.push(...node.matrixWorld.elements)});
    assert.ok(result.length>1000);
    return result;
  };
  for(const i of [0,4,10,25,75]) {
    a.draw(i+1); b.draw(i<16?20-i:6+i);
    const expected=bones(b);
    assert.ok(bones(a).every((x,j)=>Math.abs(x-expected[j])<1e-7));
  }
});

test('flight resumes source velocity through slow motion and reverse, then advances in real time', async () => {
  const src = structuredClone(spec);
  src.objects = [{id:'ball',kind:'sphere',location:[0,0,12]}];
  src.flight = {object_id:'ball',velocity:[3,1,0],wind:[2,-1],drag_per_meter:.02,lift_per_meter:.01};
  const {scene,summary} = await capture(src,5,'video','flight',runtime);
  assert.equal(summary.scene_frame,21);
  assert.equal(summary.source_frame,11);
  const a = runtime.buildScene(src), b = runtime.buildScene(scene);
  a.draw(21);
  b.draw(1);
  assert.deepEqual(a.getFlightState().velocity,b.getFlightState().velocity);
  assert.deepEqual(a.getFlightState().position,b.getFlightState().position);
  const reference = runtime.buildScene({...src,animation:{frames:300,fps:24}});
  for (let i=0;i<36;i++) {
    reference.draw(11+i);
    b.draw(1+i);
    const p = reference.getFlightState().position;
    assert.ok(b.getFlightState().position.every((v,j)=>Math.abs(v-p[j])<1e-8));
  }
  await assert.rejects(capture(src,300,'scene','flight',runtime),/antes do toque/);
  await assert.rejects(capture(spec,1,'scene','flight',runtime),/flight-1/);
});

test('controlled flight resumes runway, turn, braking and rest without restarting commands', async()=>{
  const src = JSON.parse(await readFile(new URL('../examples/extreme-voo-controlado.json',import.meta.url)));
  const original = runtime.buildScene(src);
  for(const [cut,phase] of [[9,'runway'],[41,'airborne'],[81,'rollout'],[110,'stopped']]){
    const {scene} = await capture(src,cut,'scene','flight',runtime);
    assert.equal(scene.flight.resume.phase,phase);
    const resumed = runtime.buildScene(scene);
    for(let f=cut; f<=121; f++){
      original.draw(f); resumed.draw(f-cut+1);
      const a=original.getFlightState(), b=resumed.getFlightState();
      assert.equal(b.phase,a.phase);
      for(const key of ['position','velocity'])
        assert.ok(a[key].every((v,i)=>Math.abs(v-b[key][i])<1e-8),phase+' '+key+' '+f);
      const id = src.flight.object_id;
      assert.ok(1-Math.abs(original.getSceneObject(id).quaternion.dot(resumed.getSceneObject(id).quaternion))<1e-8);
    }
  }
});

test('controlled flight uses the source clock for a fractional cut in reverse',async()=>{
  const src = JSON.parse(await readFile(new URL('../examples/extreme-voo-controlado.json',import.meta.url)));
  src.animation.speed_windows = [{start:0,end:4,rate:.73}];
  src.animation.editorial_reverse = {start_frame:20,end_frame:60};
  const {scene} = await capture(src,29,'video','flight',runtime);
  const original=runtime.buildScene(src), resumed=runtime.buildScene(scene);
  original.draw(51);
  resumed.draw(1);
  assert.deepEqual(original.getFlightState().position,resumed.getFlightState().position);
  assert.deepEqual(original.getFlightState().velocity,resumed.getFlightState().velocity);
  assert.equal(scene.flight.resume.command_time,50*.73/16);
  assert.equal(scene.animation.speed_windows,undefined);
});

test('vehicle cut preserves rebound, yaw, wheel phase and damping in the next second',async()=>{
  const {simulateImpacts} = await import('../scripts/simulate-impacts.mjs');
  for (const offset of [0,1.3]) {
    const src=JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url)));
    src.objects[1].location[1]=src.objects[1].keyframes[0].location[1]=offset;
    src.impact_poses=await simulateImpacts(src);
    // Older revisions contain only the sampled poses.
    if (!offset) for (const track of Object.values(src.impact_poses.vehicle_tracks)) delete track.pivot_motion;
    src.animation.editorial_reverse={start_frame:30,end_frame:70};
    const {scene}=await capture(src,55,'video','vehicles',runtime);
    const state=scene.vehicle_resume.azul;
    if(offset) assert.ok(state.spin[2]>.4);
    else assert.ok(state.velocity[0]<-1);
    assert.ok(state.wheel_distance>5);
    scene.impact_poses=await simulateImpacts(scene);
    const a=runtime.buildScene(src), b=runtime.buildScene(scene);
    for(let i=0;i<=24;i++){
      a.draw(45+i); b.draw(1+i);
      for(const id of ['azul','coral']){
        const x=a.getSceneObject(id),y=b.getSceneObject(id);
        assert.ok(x.position.distanceTo(y.position)<(i ? .002 : 1e-7));
        assert.ok(x.quaternion.angleTo(y.quaternion)<.002);
        assert.ok(Math.abs(a.getWheelTravel(id)-b.getWheelTravel(id))<.002);
      }
    }
    const pose=await capture(scene,10,'scene','pose',runtime);
    assert.equal(pose.scene.vehicle_resume,undefined);
  }
});

test('stress: 36 cuts across speeds, lateral offsets and rebound phases',async()=>{
  const {simulateImpacts} = await import('../scripts/simulate-impacts.mjs');
  const fixture = await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url));
  for (const speed of [3,6,12,25]) for (const offset of [0,.5,1.3]) {
    const src = JSON.parse(fixture);
    src.animation.frames=121;
    src.objects[1].location[1]=src.objects[1].keyframes[0].location[1]=offset;
    for (const car of src.objects)
      car.keyframes[0].location[0]=car.location[0]-Math.sign(car.location[0])*4*speed;
    src.impact_poses=await simulateImpacts(src);
    const a=runtime.buildScene(src);
    const at=src.impact_poses.vehicle_tracks.azul.at;
    for(const delta of [1,4,16]){
      const cut=Math.ceil(at)+delta;
      const {scene}=await capture(src,cut,'scene','vehicles',runtime);
      scene.impact_poses=await simulateImpacts(scene);
      const b=runtime.buildScene(scene);
      for(let i=0;i<=24;i++){
        a.draw(cut+i); b.draw(i+1);
        for (const id of ['azul','coral']){
          const x=a.getSceneObject(id), y=b.getSceneObject(id);
          const info=JSON.stringify({id,speed,offset,delta,i});
          assert.ok(x.position.distanceTo(y.position)<.01,info);
          assert.ok(x.quaternion.angleTo(y.quaternion)<.01,info);
        }
      }
    }
  }
});

test('mixed collisions preserve a third driver and moving solid with contact history',async()=>{
  const {simulateImpacts}=await import('../scripts/simulate-impacts.mjs');
  const src=JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url)));
  src.objects.push({...src.objects[0],id:'verde',location:[-22,0,0],keyframes:[{frame:97,location:[-2,0,0],rotation_z:0}]});
  src.impact_poses=await simulateImpacts(src);
  assert.ok(src.impact_poses.vehicle_tracks.verde.at>46);
  const continued = await capture(src,46,'scene','vehicles',runtime);
  const impacts=await simulateImpacts(continued.scene);
  assert.ok(impacts.vehicle_collisions.some(e=>e.b==='verde' && Math.abs(e.at-24.9)<.2));
  const baked = await replayEncounter(src,continued);
  assert.equal(baked.vehicle_collisions[0].at,24.9);
  assert.equal(baked.vehicle_collisions.length,1);
  await capture(src,46,'scene','vehicles',runtime,['azul','coral']);
  await capture(src,85,'scene','vehicles',runtime);
  src.objects=[{...src.objects[0],location:[-12,0,0],keyframes:[{frame:97,location:[12,0,0],rotation_z:0}]},
    {id:'caixa',kind:'cube',location:[0,0,0]}];
  src.pose_events={caixa:[{at:1,location:[0,0,0],rotation_z:0}]};
  src.impact_poses=await simulateImpacts(src);
  for(const cut of [40,46]){
    const result=await capture(src,cut,'scene','vehicles',runtime);
    const live=await simulateImpacts(result.scene);
    assert.ok(live.tracks.caixa[0].poses[50][0]>live.tracks.caixa[0].poses[0][0]+.25);
    const replay=await replayEncounter(src,result);
    assert.deepEqual(replay.tracks.caixa[0].poses.slice(0,50),src.impact_poses.tracks.caixa[0].poses.slice((cut-1)*10,(cut-1)*10+50));
    assert.equal(replay.tracks.caixa[0].impact_at,undefined);
  }
  await capture(src,46,'scene','vehicles',runtime,['azul']);
});

test('vehicle replay trims the old segment on a retimed mark without shifting the solver clock',async()=>{
  const {simulateImpacts}=await import('../scripts/simulate-impacts.mjs');
  const src=JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url)));
  src.animation={fps:24,frames:97,speed_windows:[{start:.17,end:.57,rate:3.5}]};
  src.objects=[{...src.objects[0],location:[-12,0,0],keyframes:[{frame:97,location:[12,0,0],rotation_z:0}]},
    {id:'caixa',kind:'cube',location:[0,0,0]}];
  src.pose_events={caixa:[{at:1,location:[0,0,0],rotation_z:0},{at:64,location:[8,0,0],rotation_z:0}]};
  src.impact_poses=await simulateImpacts(src);
  const result=await capture(src,40,'scene','vehicles',runtime);
  assert.equal(result.summary.source_frame,63.99999999999999);
  assert.deepEqual(result.scene.pose_events.caixa.map(e=>e.at),[1]);
  assert.deepEqual(result.scene.prop_resume.caixa.velocity,[0,0,0]);
  const replay=await replayEncounter(src,result);
  assert.deepEqual(replay.tracks.caixa.map(t=>t.at),[1]);
  assert.deepEqual(replay.tracks.caixa[0].poses.slice(0,50),src.impact_poses.tracks.caixa[1].poses.slice(0,50));
});

test('sub-grid marks on both sides of the next frame keep their poses in restart and replay',async()=>{
  const {simulateImpacts}=await import('../scripts/simulate-impacts.mjs');
  const src=JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url)));
  src.animation={fps:24,frames:97};
  src.objects=[{...src.objects[0],location:[-12,0,0],keyframes:[{frame:97,location:[12,0,0],rotation_z:0}]},
    {id:'caixa',kind:'cube',location:[0,0,0]}];
  const times=[1,40+1e-14,40+1e-11,40+2e-11,41-1e-11,41,41+1e-14,41+1e-11];
  src.pose_events={caixa:times.map((at,i)=>({at,location:[i?i+7:0,0,0],rotation_z:0}))};
  src.impact_poses=await simulateImpacts(src);
  const original=structuredClone(src);
  const result=await capture(src,40,'scene','vehicles',runtime);
  const starts=result.scene.pose_events.caixa.map(e=>e.at);
  assert.equal(starts.length,times.length);
  assert.equal(starts[0],1);
  assert.equal(starts[5],2);
  assert.equal(starts[6],2.000000001);
  assert.ok(starts.every((at,i)=>!i || at>starts[i-1]));
  const reference=runtime.buildScene(src);
  for(const tracks of [await simulateImpacts(result.scene),await replayEncounter(src,result)]) {
    assert.deepEqual(tracks.tracks.caixa.map(t=>t.at),starts);
    const view=runtime.buildScene({...result.scene,impact_poses:tracks});
    for(const q of [1,2,3]) {
      const a=reference.getPosePosition('caixa',q+39).location;
      const b=view.getPosePosition('caixa',q).location;
      assert.ok(Math.hypot(...a.map((x,j)=>x-b[j])) < (q===1 ? 1e-6 : .001));
    }
  }
  assert.deepEqual(src,original);
});

test('restart and replay stop pose segments at the last displayed mark, including Q97 and Q240',async()=>{
  const {simulateImpacts}=await import('../scripts/simulate-impacts.mjs');
  for (const frames of [97,240]) {
    const src=JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url)));
    src.animation={fps:24,frames,speed_windows:[{start:2,end:4,rate:2}]};
    src.objects=[{...src.objects[0],location:[-12,0,0],keyframes:[{frame:97,location:[12,0,0],rotation_z:0}]},
      {id:'caixa',kind:'cube',location:[0,0,0]}];
    const last=frames+39;
    const marks=[1,last-1e-9,last,last+1e-9];
    src.pose_events={caixa:marks.map((at,i)=>({at,location:[i?10+i:0,0,0],rotation_z:0}))};
    src.impact_poses=await simulateImpacts(src);
    const result=await capture(src,40,'scene','vehicles',runtime);
    const expected=[1,frames-1e-9,frames,frames+1e-9];
    assert.deepEqual(result.scene.pose_events.caixa.map(e=>e.at),expected);
    for (const tracks of [await simulateImpacts(result.scene),await replayEncounter(src,result)]) {
      assert.deepEqual(tracks.tracks.caixa.map(t=>t.at),expected.slice(0,3));
      const view=runtime.buildScene({...result.scene,impact_poses:tracks});
      assert.equal(view.getPosePosition('caixa',frames).location[0],12);
    }
  }
});

test('25 fps runway cuts preserve departure and wind-driven glide on the original integration grid',async()=>{
  const src=JSON.parse(await readFile(new URL('../examples/extreme-voo-controlado.json',import.meta.url)));
  src.animation={fps:25,frames:251};
  Object.assign(src.flight,{wind:[-10,5],lift_per_meter:.12});
  const ref=runtime.buildScene(src);
  let current=src;
  for (let cut=1;cut<=3;cut++) {
    current=(await capture(current,2,'scene','flight',runtime)).scene;
    const view=runtime.buildScene(current);
    for(let i=1;i<=251-cut;i++){
      ref.draw(i+cut); view.draw(i);
      const a=ref.getFlightState(), b=view.getFlightState();
      assert.equal(a.phase,b.phase);
      assert.ok(a.position.every((x,k)=>Math.abs(x-b.position[k])<1e-8));
      assert.ok(Math.abs(a.attitude.pitch-b.attitude.pitch)<1e-8);
    }
  }
});

test('full history preserves both cars through an off-centre landing at 35 m/s', async () => {
  const {simulateImpacts} = await import('../scripts/simulate-impacts.mjs');
  const src = JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json', import.meta.url)));
  for (const [i, car] of src.objects.entries()) {
    const x = i ? 70 : -70;
    car.location = [x, i * .5, 0];
    car.keyframes[0].location = [-x, i * .5, 0];
  }
  src.impact_poses = await simulateImpacts(src);
  const result = await capture(src, 55, 'scene', 'vehicles', runtime);
  result.scene.impact_poses = await replayEncounter(src, result);
  assert.ok(result.scene.impact_poses);
  const original = runtime.buildScene(src);
  const resumed = runtime.buildScene(result.scene);
  for (let frame = 55; frame <= src.animation.frames; frame++) {
    original.draw(frame);
    resumed.draw(frame - 54);
    for (const {id} of src.objects) {
      const a = original.getSceneObject(id), b = resumed.getSceneObject(id);
      assert.ok(a.position.distanceTo(b.position) < 1e-6, id + ' position ' + frame);
      assert.ok(a.quaternion.angleTo(b.quaternion) < 1e-6, id + ' rotation ' + frame);
    }
  }
});

const walkFixture = JSON.parse(await readFile(new URL('fixtures/ual-stop-24.json', import.meta.url)));
function directedWalk(model = 'universal_female', smooth = true) {
  const src = structuredClone(walkFixture), [obj] = src.objects;
  obj.actor.model = model;
  src.direction = { version: 'direction/1', performances: [{ actor: obj.id, root: 'trajectory' }] };
  if (smooth) {
    obj.interpolation = 'smooth';
    const [a, b, c] = obj.keyframes;
    obj.keyframes = [{frame:61, location:[-.36,0,0]}, a, b, {frame:133, location:[.36,0,0]}, c];
  }
  return src;
}

function directedPose(view, frame, camera = 'camera') {
  view.draw(frame, camera);
  view.scene.updateMatrixWorld(true);
  const bones = {};
  view.getSceneObject('atriz').traverse(b => {
    if (b.isBone) bones[b.name] = b.matrixWorld.toArray();
  });
  assert.equal(Object.keys(bones).length, 65);
  return { state: view.getDirectedState('atriz'), bones };
}

for (const model of ['universal_female', 'universal_pro']) for (const smooth of [false, true]) {
  test('directed cut keeps the original steps, feet and 65 matrices: ' + model + (smooth ? ' smooth' : ' linear'), async () => {
    const src = directedWalk(model, smooth), before = structuredClone(src);
    const captured = await capture(src, 67, 'video', 'motion', runtime);
    assert.deepEqual(src, before);
    const saved = JSON.parse(JSON.stringify(captured.scene));
    assert.equal(saved.animation.frames, 126);
    assert.deepEqual(saved.objects, src.objects);
    saved.cameras = [{id:'b', name:'B', location:[4,-3,2], target:[0,0,1], lens:50}];
    const original = runtime.buildScene(src), cut = runtime.buildScene(saved);
    const pause = [];
    for (let q = 1; q <= 126; q++) {
      const actual = directedPose(cut, q);
      assert.deepEqual(actual, directedPose(original, q + 66));
      if (!actual.state.transition.weight) pause.push(q);
    }
    assert.deepEqual(pause, Array.from({length:49}, (_, i) => 7 + i));
    const data = cut.getSceneObject('atriz').children.find(child => child.userData.updateWalk).userData;
    const update = data.updateWalk;
    let calls = 0;
    data.updateWalk = (...args) => { calls++; return update(...args); };
    for (const q of [55, 7, 1, 60.25, 126, 1]) {
      assert.deepEqual(directedPose(cut, q, 'camera:b'), directedPose(original, q + 66));
      assert.deepEqual(directedPose(cut, q), directedPose(original, q + 66));
    }
    assert.equal(calls, 6);
    const nested = (await capture(saved, 61, 'scene', 'motion', runtime)).scene;
    assert.equal(nested.direction.continuation.frame, 127);
    assert.deepEqual(nested.direction.continuation.animation, src.animation);
    const again = runtime.buildScene(nested);
    for (let q = 1; q <= 66; q++) assert.deepEqual(directedPose(again, q), directedPose(original, q + 126));
    const pose = (await capture(saved, 61, 'video', 'pose', runtime)).scene;
    const still = runtime.buildScene(pose);
    for (const q of [1, 126, 36]) assert.deepEqual(directedPose(still, q), directedPose(original, 127));
    const held = runtime.buildScene((await capture(pose, 10, 'scene', 'motion', runtime)).scene);
    assert.deepEqual(directedPose(held, 117), directedPose(original, 127));
  });
}

test('directed cut preserves the original clocks and route beyond a 240-frame window', async () => {
  const src = directedWalk();
  src.animation = {fps:24, frames:420, speed_windows:[{start:0,end:1,rate:.7},{start:4,end:5,rate:0}],
    editorial_reverse:{start_frame:61,end_frame:90}};
  src.object_speed_windows = {atriz:[{start:1,end:2,rate:.5},{start:12,end:13,rate:2}]};
  src.ground_paths = {atriz:{keyframes:[{frame:1,position:[-3,0]},{frame:73,position:[0,0]},
    {frame:395,position:[9,0]}]}};
  const original = runtime.buildScene(src);
  for (const timeline of ['video','scene']) {
    const {scene, summary} = await capture(src, 67, timeline, 'motion', runtime);
    assert.equal(summary.truncated, true);
    assert.equal(scene.animation.frames, 240);
    const cut = runtime.buildScene(scene);
    for (const q of [1, 23, 24, 25, 31, 40, 54, 133, 240, 2]) {
      const authored = timeline === 'video' && q <= 24 ? 85 - q : 66 + q;
      assert.deepEqual(directedPose(cut, q), directedPose(original, authored));
      assert.deepEqual(cut.getRoutePosition('atriz', q), original.getRoutePosition('atriz', authored));
    }
    const nested = (await capture(scene, 5, 'scene', 'motion', runtime)).scene;
    assert.equal(nested.animation.frames, 236);
    const again = runtime.buildScene(nested);
    for (const q of [1, 20, 21, 236]) assert.deepEqual(directedPose(again, q), directedPose(cut, q + 4));
  }
});

test('directed cuts refuse a second writer, stale clocks and nested sources', async () => {
  const {scene} = await capture(directedWalk(), 67, 'video', 'motion', runtime);
  for (const change of [
    s => s.objects[0].captured_walk = [[0,true]],
    s => s.direction.continuation.frame++,
    s => s.direction.continuation.animation.fps++,
    s => s.direction.continuation.animation.direction = s.direction,
    s => s.direction.continuation.mode = 'unknown',
    s => s.animation.frames--,
    s => s.animation.speed_windows = [{start:0,end:1,rate:2}],
    s => s.animation.editorial_reverse = {start_frame:1,end_frame:12},
  ]) {
    const stale = structuredClone(scene);
    change(stale);
    assert.throws(() => runtime.buildScene(stale), /Continuação dirigida|Marcha UAL/);
  }
});
