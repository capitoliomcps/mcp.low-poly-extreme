import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { capture, replayEncounter } from '../scripts/capture-continuity.mjs';
import { simulateImpacts } from '../scripts/simulate-impacts.mjs';

const runtime = await engine();
const example = JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json', import.meta.url), 'utf8'));

function crash({ speed = 35, offset = .5, fps = 24, frames = 97, windows } = {}) {
  const src = structuredClone(example), L = speed * (frames - 1) / fps / 2;
  src.animation = { fps, frames, ...(windows ? { speed_windows: windows } : {}) };
  src.objects[0].location = [-L, 0, 0];
  src.objects[0].keyframes = [{ frame: frames, location: [L, 0, 0], rotation_z: 0 }];
  src.objects[1].location = [L, offset, 0];
  src.objects[1].keyframes = [{ frame: frames, location: [-L, offset, 0], rotation_z: 180 }];
  return src;
}
const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

test('the sidecar keeps Rapier state for the tick of every whole source frame, poses unchanged', async () => {
  for (const options of [{}, { fps: 25, frames: 101 }]) {
    const src = crash(options);
    const { vehicle_tracks: tracks } = await simulateImpacts(src);
    const { fps, frames } = src.animation;
    for (const track of Object.values(tracks)) {
      assert.ok(track.poses.every(pose => pose.length === 7), 'pose arrays keep their seven numbers');
      for (let frame = Math.ceil(track.at); frame <= frames; frame++) {
        const tick = (frame - track.at) * track.hz / fps;
        if (tick < 1 || tick > track.poses.length - 2) continue;
        assert.equal(track.rapier_state[Math.floor(tick + 1e-9)]?.length, 6, JSON.stringify({ options, frame }));
      }
    }
  }
  // Source time only: the same take under a half-speed clock produces the same sidecar.
  const normal = crash();
  const slow = { ...normal, animation: { fps: 24, frames: 193, speed_windows: [{ start: 0, end: 8, rate: .5 }] } };
  assert.deepEqual(await simulateImpacts(slow), await simulateImpacts(normal));
});

test('a cut on a slowed clock restarts from the last whole source frame and shows the cut on frame 1', async () => {
  const src = crash({ windows: [{ start: 1.8, end: 2.6, rate: .37 }] });
  src.impact_poses = await simulateImpacts(src);
  const { scene, summary } = await capture(src, 62, 'video', 'vehicles', runtime);
  const lead = scene.vehicle_resume.azul.lead_ticks;
  assert.ok(lead > 0 && lead <= 240 / 24 + 1 && summary.source_frame % 1 !== 0);
  const b = runtime.buildScene({ ...scene, impact_poses: await simulateImpacts(scene) }), a = runtime.buildScene(src);
  a.draw(62);
  b.draw(1);
  for (const id of ['azul', 'coral']) assert.ok(a.getSceneObject(id).position.distanceTo(b.getSceneObject(id).position) < 1e-6, id);
});

test('a car resumed in the air follows the original tick for tick until it touches the floor again', async () => {
  const src = crash({ offset: 0 });
  src.impact_poses = await simulateImpacts(src);
  const { scene } = await capture(src, 59, 'video', 'vehicles', runtime);
  assert.equal(scene.vehicle_resume.azul.state.length, 13);
  const original = src.impact_poses.vehicle_tracks.azul, resumed = (await simulateImpacts(scene)).vehicle_tracks.azul;
  const i = Math.round((59 - original.at) * original.hz / 24);
  for (let k = 0; k < 240; k++) assert.ok(gap(original.poses[i + k], resumed.poses[k]) < 1e-6, String(k));
});

test('a fractional cut restarts on the saved tick and shows the cut on frame 1', async () => {
  const src = crash({ fps: 25, frames: 101 });
  src.impact_poses = await simulateImpacts(src);
  const { scene } = await capture(src, 52, 'video', 'vehicles', runtime);
  const lead = scene.vehicle_resume.azul.lead_ticks;
  assert.ok(Math.abs(lead - .6) < 1e-9);
  const continuation = await simulateImpacts(scene);
  assert.ok(Math.abs(continuation.vehicle_tracks.azul.at - (1 - lead * 25 / 240)) < 1e-9);
  const a = runtime.buildScene(src), b = runtime.buildScene({ ...scene, impact_poses: continuation });
  a.draw(52);
  b.draw(1);
  for (const id of ['azul', 'coral']) {
    assert.ok(a.getSceneObject(id).position.distanceTo(b.getSceneObject(id).position) < 1e-6, id);
    assert.ok(Math.abs(a.getWheelTravel(id) - b.getWheelTravel(id)) < 1e-6, id + ' wheels');
  }
});

test('a sidecar without Rapier state still resumes from the measured velocities', async () => {
  const src = crash();
  src.impact_poses = await simulateImpacts(src);
  for (const track of Object.values(src.impact_poses.vehicle_tracks)) delete track.rapier_state;
  const { scene } = await capture(src, 60, 'video', 'vehicles', runtime);
  assert.equal(scene.vehicle_resume.azul.state, undefined);
  assert.ok((await simulateImpacts(scene)).vehicle_tracks.azul.poses.length > 100);
});

test('an edited state or a deep overlap between resumed cars is refused', async () => {
  const src = crash();
  src.impact_poses = await simulateImpacts(src);
  const { scene } = await capture(src, 60, 'video', 'vehicles', runtime);
  const moved = structuredClone(scene);
  moved.vehicle_resume.azul.state[0] += 1;
  await assert.rejects(simulateImpacts(moved), /não confere/);
  // Both the scene pose and the saved state of coral placed on azul: consistent, but deeply overlapping.
  const stacked = structuredClone(scene);
  const [x, y, z] = stacked.vehicle_resume.azul.state;
  stacked.vehicle_resume.coral.state.splice(0, 7, ...stacked.vehicle_resume.azul.state.slice(0, 7));
  Object.assign(stacked.objects.find(o => o.id === 'coral'), structuredClone(stacked.objects.find(o => o.id === 'azul')), { id: 'coral' });
  assert.deepEqual([x, y, z], stacked.vehicle_resume.coral.state.slice(0, 3));
  await assert.rejects(simulateImpacts(stacked), /sobrepostos/);
});

test('fractional full-cast cuts retain the original 240 Hz samples through landing', async () => {
  for (const options of [{fps:25, frames:101}, {windows:[{start:1.8,end:2.6,rate:.37}]}]) {
    const src = crash(options);
    src.impact_poses = await simulateImpacts(src);
    for (const frame of [56, 62, 63]) {
      const result = await capture(src, frame, 'video', 'vehicles', runtime);
      const baked = await replayEncounter(src, result);
      assert.ok(baked, JSON.stringify({options, frame}));
      for (const [id, t] of Object.entries(baked.vehicle_tracks)) {
        const original = src.impact_poses.vehicle_tracks[id];
        const offset = Math.round((result.summary.source_frame + t.at - 1 - original.at)*240/src.animation.fps);
        const shared = original.poses.slice(offset);
        assert.ok(shared.length > 240);
        // The last interpolation sample can include a shortened end-of-take step.
        assert.deepEqual(t.poses.slice(0, shared.length - 1), shared.slice(0, -1));
        assert.ok(gap(t.poses[shared.length - 1], shared.at(-1)) < .001);
      }
    }
  }
});

test('partial replay preserves isolated cars through high-speed landing', async () => {
  for (const options of [{offset:0}, {fps:25, frames:101}, {windows:[{start:1.8,end:2.6,rate:.37}]}]) {
    const src = crash(options);
    src.impact_poses = await simulateImpacts(src);
    for (const frame of [59,62]) {
      const result = await capture(src, frame, 'video', 'vehicles', runtime, ['azul']);
      const baked = await replayEncounter(src,result,['azul']);
      assert.deepEqual(Object.keys(baked.vehicle_tracks), ['azul']);
      const t = baked.vehicle_tracks.azul, original = src.impact_poses.vehicle_tracks.azul;
      const offset = Math.round((result.summary.source_frame + t.at - 1 - original.at)*240/src.animation.fps);
      const shared = original.poses.slice(offset,-1);
      const error = Math.max(...shared.map((p,i)=>gap(p,t.poses[i])));
      assert.ok(error < 1e-5, JSON.stringify({options, frame,error}));
    }
  }
});

test('excluding the approaching third car removes its impulse and event', async () => {
  const src = structuredClone(example);
  src.objects.push({...src.objects[0],id:'verde',location:[-22,0,0],keyframes:[{frame:97,location:[-2,0,0],rotation_z:0}]});
  src.impact_poses = await simulateImpacts(src);
  const keep=['azul','coral'];
  const result=await capture(src,46,'scene','vehicles',runtime,keep);
  const baked=await replayEncounter(src,result,keep);
  assert.deepEqual(baked.vehicle_collisions ?? [],[]);
  assert.ok(!baked.vehicle_tracks.verde);
  const last = baked.vehicle_tracks.azul.poses[510];
  assert.ok(gap(last,src.impact_poses.vehicle_tracks.azul.poses.at(-1)) > 1);
  const control=structuredClone(example);
  const track=(await simulateImpacts(control)).vehicle_tracks.azul;
  assert.ok(gap(last,track.poses.at(-1)) < .01);
});

test('a removed driver cannot impart a ghost impulse immediately after frame 53', async () => {
  const src = crash();
  src.objects.push({...structuredClone(src.objects[0]), id:'verde', location:[-84,0,0],
    keyframes:[{frame:97,location:[56,0,0],rotation_z:0}]});
  src.impact_poses = await simulateImpacts(src);
  assert.ok(src.impact_poses.vehicle_collisions.some(e => e.b === 'verde' && e.at > 53 && e.at < 55));
  for (const keep of [['azul'], ['azul','coral']]) {
    const result = await capture(src,53,'video','vehicles',runtime,keep);
    const baked = await replayEncounter(src,result,keep);
    const poses = baked.vehicle_tracks.azul.poses;
    // Compare with an isolated restart to allow real wheel/floor impulses.
    const isolated = structuredClone(result.scene);
    isolated.objects = isolated.objects.filter(o => keep.includes(o.id));
    for (const id of Object.keys(isolated.vehicle_resume)) if (!keep.includes(id)) delete isolated.vehicle_resume[id];
    const control = (await simulateImpacts(isolated)).vehicle_tracks.azul.poses;
    const jump = (track,k) => Math.hypot(...[0,1,2].map(i =>
      (track[k+1][i] - 2*track[k][i] + track[k-1][i])*240));
    for (let k = 55; k <= 65; k++) {
      assert.ok(jump(poses,k) <= Math.max(.5, 3*jump(control,k)),
        JSON.stringify({keep,k,actual:jump(poses,k),control:jump(control,k)}));
    }
  }
});
